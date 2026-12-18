/**
 * Driving a leased phone through the broker, for a client that reaches nothing but the broker: what it may
 * send (a flow folder, an app), how a Maestro run is built and judged, and where the broker reaches the
 * device. Pure: nothing here touches a file, a socket or a clock.
 */
import { isNetworkSerial, type Device } from "./catalog.js";

/** The platforms the broker drives: an Android emulator through its adb door, an iOS simulator on its Mac. */
export type DrivenPlatform = "android" | "ios";

export const DRIVEN: readonly DrivenPlatform[] = ["android", "ios"];

export const isDriven = (platform: string): platform is DrivenPlatform => (DRIVEN as readonly string[]).includes(platform);

/** What an upload is: a flow folder (sent as one archive) or an app to install. */
export type ArtifactKind = "flow" | "app";

export const KINDS: readonly ArtifactKind[] = ["flow", "app"];

/** How the bytes of an upload are packed: a tar (plain or gzipped), a zip, or an Android package. */
export type Format = "tar" | "zip" | "apk";

/** The limits a deployment sets (README, Configuration); every number is the most one lease may use. */
export type DriveLimits = {
  /** The largest single upload. */
  readonly artifactMaxBytes: number;
  /** Everything one lease holds at once, in-flight uploads counted at their declared size. */
  readonly leaseMaxBytes: number;
  /** The most bytes one chunk carries (before base64). */
  readonly chunkMaxBytes: number;
  /** Artifacts one lease may hold. */
  readonly maxArtifacts: number;
  /** Uploads one lease may have open at once. */
  readonly maxUploads: number;
  /** An upload not touched for this long is dropped. */
  readonly uploadIdleMs: number;
  /** The longest a flow may run, whatever the caller asks. */
  readonly flowMaxSeconds: number;
  /** Flows the broker runs at once (each is a JVM). */
  readonly flowMaxConcurrent: number;
};

const MIB = 1024 * 1024;

export const DEFAULT_LIMITS: DriveLimits = {
  artifactMaxBytes: 512 * MIB,
  leaseMaxBytes: 1024 * MIB,
  chunkMaxBytes: MIB,
  maxArtifacts: 8,
  maxUploads: 2,
  uploadIdleMs: 30 * 60_000,
  flowMaxSeconds: 780,
  flowMaxConcurrent: 4,
};

/** The most a result carries of a log, in bytes: its end, which is where a failure is. */
export const LOG_TAIL_BYTES = 8_000;

/** A file name an upload may have: no path, no leading dot, no surprises for a remote shell. */
export const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const ARTIFACT_ID = /^ar-[1-9][0-9]{0,9}$/;
export const UPLOAD_ID = /^up-[1-9][0-9]{0,9}$/;

/** A path inside a flow folder: relative, with no `..`; `.` means the whole folder. */
export const FLOW_PATH = /^[A-Za-z0-9._][A-Za-z0-9._ /-]{0,199}$/;

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const ENV_MAX = 40;
export const ENV_VALUE_MAX = 2000;

/** The extension an upload's name must end in for its kind and platform, with how it is packed. */
export const formatOf = (kind: ArtifactKind, platform: DrivenPlatform, name: string): { readonly format: Format; readonly ext: string } | undefined => {
  const lower = name.toLowerCase();
  if (kind === "flow") {
    if (lower.endsWith(".tar.gz")) return { format: "tar", ext: "tar.gz" };
    if (lower.endsWith(".tgz")) return { format: "tar", ext: "tgz" };
    if (lower.endsWith(".tar")) return { format: "tar", ext: "tar" };
    if (lower.endsWith(".zip")) return { format: "zip", ext: "zip" };
    return undefined;
  }
  if (platform === "android") return lower.endsWith(".apk") ? { format: "apk", ext: "apk" } : undefined;
  if (lower.endsWith(".zip")) return { format: "zip", ext: "zip" };
  if (lower.endsWith(".ipa")) return { format: "zip", ext: "ipa" };
  return undefined;
};

/** What a name must end in, for the message that refuses one. */
export const expectedNames = (kind: ArtifactKind, platform: DrivenPlatform): string =>
  kind === "flow" ? ".tar, .tar.gz, .tgz or .zip (the flow folder, packed)" : platform === "android" ? ".apk" : ".zip (a zipped .app) or .ipa";

/** Why a flow path is refused, or undefined when it is fine. */
export const flowPathProblem = (path: string): string | undefined => {
  if (!FLOW_PATH.test(path)) return "path must be a relative path inside the flow folder (letters, digits, . _ - space and /), or . for the whole folder";
  if (path.startsWith("/") || path.split("/").some((s) => s === "..")) return "path may not start with / or climb out of the folder with ..";
  return undefined;
};

/** Why an env entry is refused, or undefined when it is fine. */
export const envProblem = (env: Readonly<Record<string, string>>): string | undefined => {
  const entries = Object.entries(env);
  if (entries.length > ENV_MAX) return `at most ${ENV_MAX} env entries`;
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name)) return `env name ${JSON.stringify(name)} is not [A-Za-z_][A-Za-z0-9_]{0,63}`;
    if (value.length > ENV_VALUE_MAX || value.includes("\0")) return `env ${name} must be at most ${ENV_VALUE_MAX} characters, with no NUL`;
  }
  return undefined;
};

// ---- archives --------------------------------------------------------------------------------

/** The most entries an archive may hold: a flow folder is a few files, an app bundle a few thousand. */
export const ARCHIVE_MAX_ENTRIES = 20_000;

/**
 * Why an archive is not taken, from its listing: one name per entry (`names`) and, in the same order, the
 * kind of each (`types`: the first character of a long listing, `-` file, `d` directory, `l` and `h` links,
 * anything else a device or a pipe). A path that is absolute or climbs out, a link of any kind, and a
 * count that does not agree (a name with a newline) are refused; nothing is extracted before this has passed.
 */
export const archiveProblem = (names: readonly string[], types: readonly string[]): string | undefined => {
  if (names.length === 0) return "the archive is empty";
  if (names.length > ARCHIVE_MAX_ENTRIES) return `the archive has more than ${ARCHIVE_MAX_ENTRIES} entries`;
  if (names.length !== types.length) return "the archive lists names the broker cannot read safely (a newline in a name?)";
  for (const [i, name] of names.entries()) {
    // eslint-disable-next-line no-control-regex
    if (name === "" || name.startsWith("/") || /[\u0000-\u001f]/.test(name)) return `the archive holds an entry with an unsafe name: ${JSON.stringify(name.slice(0, 80))}`;
    if (name.split("/").some((s) => s === "..")) return `the archive holds an entry that climbs out of its folder: ${JSON.stringify(name.slice(0, 80))}`;
    const type = types[i] ?? "";
    if (type === "l" || type === "h") return `the archive holds a link (${JSON.stringify(name.slice(0, 80))}); pack the files themselves`;
    if (type !== "-" && type !== "d") return `the archive holds an entry that is neither a file nor a folder: ${JSON.stringify(name.slice(0, 80))}`;
  }
  return undefined;
};

/** The first character of each entry of a long listing: tar's `tar -tvf`, or zipinfo's `unzip -Z`. */
export const listingTypes = (listing: string): readonly string[] =>
  listing
    .split("\n")
    .filter((line) => /^[-dlhbcps?][-rwxsStT]{9}/.test(line))
    .map((line) => line.charAt(0));

/** The names of a listing, one per line, with no blank line at the end. */
export const listingNames = (listing: string): readonly string[] => {
  const lines = listing.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/** Whether a flow archive holds a Maestro flow at all: a YAML file somewhere in it. */
export const holdsFlow = (names: readonly string[]): boolean => names.some((n) => /\.ya?ml$/i.test(n));

/** Whether an iOS app archive holds an app bundle: `X.app/` at its top, or inside `Payload/`. */
export const holdsApp = (names: readonly string[]): boolean => names.some((n) => /^(?:Payload\/)?[^/]+\.app(?:\/|$)/.test(n));

// ---- Maestro ---------------------------------------------------------------------------------

/** What Maestro prints once a step has failed: `... FAILED`. */
const FAILED_STEP = /\.\.\. FAILED/;

/** Maestro exits 0 after these, having run nothing. */
const RAN_NOTHING = /Flow path does not exist|no flows? (found|to run|were found)/i;

/** A step or a flow that went through, which iOS's judgement also asks for. */
const COMPLETED = /\.\.\. COMPLETED|\[Passed\]/;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** A log as people read it: terminal colour and cursor codes dropped, line ends unified. */
export const plain = (log: string): string => log.replace(ANSI, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");

export type Verdict = { readonly passed: boolean; readonly reasons: readonly string[] };

/**
 * A run's verdict, as the fleet's wrappers judge it, not by Maestro's exit code alone: Maestro 2.x has exited
 * 0 for a flow it printed as FAILED, and exits 0 after "Flow path does not exist". So the run passes only
 * when it was not cut short, exited 0, printed no `... FAILED` step and did run a flow; on iOS, whose
 * driver can also fail to start with an exit 0, it must also have printed a completed step.
 */
export const judge = (input: { readonly platform: DrivenPlatform; readonly exitCode: number; readonly log: string; readonly timedOut: boolean; readonly cancelled: boolean; readonly timeoutSeconds: number }): Verdict => {
  const reasons: string[] = [];
  const log = plain(input.log);
  if (input.cancelled) reasons.push("cancelled: the lease ended or the call was cancelled");
  if (input.timedOut) reasons.push(`timed out after ${input.timeoutSeconds} s`);
  if (!input.timedOut && !input.cancelled && input.exitCode !== 0) reasons.push(`Maestro exited ${input.exitCode}`);
  if (FAILED_STEP.test(log)) reasons.push(input.exitCode === 0 ? "Maestro exited 0 but printed a FAILED step" : "a step printed FAILED");
  if (RAN_NOTHING.test(log)) reasons.push("Maestro ran no flow (a missing flow path, or a folder with no flow)");
  else if (input.platform === "ios" && !COMPLETED.test(log) && reasons.length === 0) reasons.push("Maestro completed no step (its driver may not have started: see the log)");
  return { passed: reasons.length === 0, reasons };
};

/** The last `bytes` of a log, from the start of a line where that can be done, with a note when it cut. */
export const tailOf = (log: string, bytes: number): string => {
  if (Buffer.byteLength(log) <= bytes) return log;
  const cut = Buffer.from(log).subarray(-bytes).toString("utf8").replace(/^\uFFFD+/, "");
  const nl = cut.indexOf("\n");
  return `... (earlier output cut)\n${nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut}`;
};

/** Maestro's flags for `-e NAME=value`, each a separate argument. */
export const envArgs = (env: Readonly<Record<string, string>>): readonly string[] => Object.entries(env).flatMap(([name, value]) => ["-e", `${name}=${value}`]);

/**
 * The arguments of an Android run: Maestro dials the device's adbd directly (its `--host` and `--port`), on a driver
 * port of its own, and writes its reports, screenshots and debug log under `outputDir` (the run's folder, deleted
 * after it) instead of `~/.maestro/tests`, which would grow with every run.
 */
export const androidMaestroArgs = (input: {
  readonly host: string;
  readonly port: number;
  readonly driverPort: number;
  readonly env: Readonly<Record<string, string>>;
  readonly target: string;
  readonly outputDir: string;
}): readonly string[] => [
  "--host",
  input.host,
  "--port",
  String(input.port),
  "--platform",
  "android",
  "--driver-host-port",
  String(input.driverPort),
  "test",
  "--test-output-dir",
  `${input.outputDir}/test`,
  "--debug-output",
  `${input.outputDir}/debug`,
  ...envArgs(input.env),
  input.target,
];

/**
 * What of the broker's own environment a Maestro run on the broker keeps (a flow is a tenant's, and the broker's
 * environment holds its settings): where to find programs and a home, the locale and Java's own switches.
 */
export const MAESTRO_INHERITS: readonly string[] = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "JAVA_HOME", "JAVA_TOOL_OPTIONS", "JAVA_OPTS", "MAESTRO_OPTS"];

/** The environment the broker gives Maestro: analytics and its notice off, so a run never reaches the vendor. */
export const MAESTRO_ENV: Readonly<Record<string, string>> = { MAESTRO_CLI_NO_ANALYTICS: "true", MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: "true" };

// ---- where the broker reaches an Android device ----------------------------------------------

/**
 * How the broker reaches an Android device's adb: through its door (the slot's adbd on the broker's own
 * loopback), or through the adb server at the device's `adb.port`. A guest's slot, read by its unit, is
 * not reachable at all.
 */
export type Reach = { readonly kind: "door"; readonly port: number } | { readonly kind: "server"; readonly port: number; readonly serial: string };

export type AndroidAccess = {
  readonly reach: Reach;
  /** Where Maestro can dial the device's adbd directly, when the broker can name it: a door, or a network serial. */
  readonly direct?: { readonly host: string; readonly port: number };
};

/** `192.0.2.7:5555` as a host and a port. */
const hostPort = (serial: string): { readonly host: string; readonly port: number } | undefined => {
  if (!isNetworkSerial(serial)) return undefined;
  const at = serial.lastIndexOf(":");
  return { host: serial.slice(0, at), port: Number(serial.slice(at + 1)) };
};

export const androidAccess = (device: Device): AndroidAccess | undefined => {
  const probe = device.probe;
  if (probe?.kind === "door") return { reach: { kind: "door", port: probe.port }, direct: { host: "127.0.0.1", port: probe.port } };
  if (probe?.kind === "unit" || device.adb === undefined) return undefined;
  const direct = hostPort(device.adb.serial);
  return { reach: { kind: "server", port: device.adb.port, serial: device.adb.serial }, ...(direct === undefined ? {} : { direct }) };
};

/** Single-quotes a value for a remote shell. */
export const quoted = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** The folder on an iOS host that holds one lease's files, relative to the ssh account's home. */
export const REMOTE_ROOT = ".devices-broker";

export const LEASE_ID = /^ls-[1-9][0-9]{0,9}$/;

// ---- configuration ---------------------------------------------------------------------------

const wholeNumber = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number => {
  const text = env[name]?.trim();
  if (text === undefined || text === "") return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} "${text}" is not a whole number from ${min} to ${max}`);
  return n;
};

/**
 * The limits from the environment (the README's Configuration table). A value that is not a whole number
 * in its range stops the broker from starting, as a time zone that does not exist does elsewhere: a limit
 * quietly replaced by a default is how a cap ends up wrong.
 */
export const limitsFrom = (env: NodeJS.ProcessEnv): DriveLimits => ({
  artifactMaxBytes: wholeNumber(env, "DEVICES_UPLOAD_MAX_MB", DEFAULT_LIMITS.artifactMaxBytes / MIB, 1, 8192) * MIB,
  leaseMaxBytes: wholeNumber(env, "DEVICES_LEASE_UPLOAD_MAX_MB", DEFAULT_LIMITS.leaseMaxBytes / MIB, 1, 16384) * MIB,
  // A request body is capped at 4 MiB by default (MCP_HTTP_MAX_BODY) and base64 adds a third.
  chunkMaxBytes: wholeNumber(env, "DEVICES_CHUNK_MAX_KB", DEFAULT_LIMITS.chunkMaxBytes / 1024, 16, 2048) * 1024,
  maxArtifacts: DEFAULT_LIMITS.maxArtifacts,
  maxUploads: DEFAULT_LIMITS.maxUploads,
  uploadIdleMs: DEFAULT_LIMITS.uploadIdleMs,
  flowMaxSeconds: wholeNumber(env, "DEVICES_FLOW_MAX_SECONDS", DEFAULT_LIMITS.flowMaxSeconds, 10, 7200),
  flowMaxConcurrent: wholeNumber(env, "DEVICES_FLOW_MAX_RUNS", DEFAULT_LIMITS.flowMaxConcurrent, 1, 64),
});
