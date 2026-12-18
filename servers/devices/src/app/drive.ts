/**
 * Driving a leased phone through the broker: uploads of a flow folder or an app, an install, a Maestro run
 * and a screenshot, all bound to a lease the caller holds. Nothing here reaches a device but through the
 * ports: the adb the broker speaks itself, ssh to the iOS host, and Maestro as a program on the broker's machine.
 */
import { callSignal, decodeBase64Strict, parseSha256, reportProgress, sha256Of } from "@foreverworks/mcp-kit";

import { hostOf, type Device, type Host, type Tenant } from "../domain/catalog.js";
import {
  ARTIFACT_ID,
  ARTIFACT_NAME,
  androidMaestroArgs,
  archiveProblem,
  envProblem,
  expectedNames,
  flowPathProblem,
  formatOf,
  holdsApp,
  holdsFlow,
  judge,
  listingNames,
  listingTypes,
  LOG_TAIL_BYTES,
  MAESTRO_ENV,
  MAESTRO_INHERITS,
  plain,
  quoted,
  REMOTE_ROOT,
  tailOf,
  type AndroidAccess,
  type ArtifactKind,
  type DrivenPlatform,
  type Format,
} from "../domain/drive.js";
import { fail, hostError, inputError } from "../domain/errors.js";
import type { Lease } from "../domain/state.js";
import type { Deps, Finished } from "./ports.js";

export type Caller = { readonly tenant: Tenant; readonly session: string };

/** Which of a caller's leases a driving tool means: one by id, else the one on that platform, else the only one it holds. */
export type Pick = { readonly lease?: string | undefined; readonly want?: DrivenPlatform | undefined };

/** A lease the caller holds on a phone the broker drives, with its device and host. */
export type Held = { readonly lease: Lease; readonly device: Device; readonly host: Host; readonly platform: DrivenPlatform };

/** A held phone that can be driven now, and how the broker reaches it. */
export type Ready = Held & ({ readonly platform: "android"; readonly access: AndroidAccess } | { readonly platform: "ios"; readonly ssh: string; readonly udid: string });

/** What the broker's lease rules give this module: the caller's lease, with its idle clock restarted. */
export type DriveAccess = {
  readonly holding: (caller: Caller, pick: Pick) => Promise<Held>;
  readonly driving: (caller: Caller, pick: Pick) => Promise<Ready>;
};

type Upload = {
  readonly id: string;
  readonly lease: string;
  readonly kind: ArtifactKind;
  readonly platform: DrivenPlatform;
  readonly name: string;
  readonly format: Format;
  readonly ext: string;
  readonly size: number;
  readonly sha256: string;
  readonly file: string;
  received: number;
  touchedAt: number;
  /** Chunks of one upload are applied one at a time, in the order they arrive. */
  queue: Promise<unknown>;
};

type Artifact = {
  readonly id: string;
  readonly lease: string;
  readonly kind: ArtifactKind;
  readonly platform: DrivenPlatform;
  readonly name: string;
  readonly format: Format;
  readonly size: number;
  readonly sha256: string;
  readonly file: string;
  /** The first entries of a flow archive, for the message that says a path is not in it. */
  readonly sample: readonly string[];
};

const MIB = 1024 * 1024;
const UDID = /^[0-9A-F-]{36}$/i;
const SETUP_MS = 4 * 60_000;
const COPY_MS = 10 * 60_000;
const SHOT_MS = 60_000;
const LIST_MS = 60_000;
const REMOTE_SWEEP_MS = 60 * 60_000;

const lastLines = (text: string, n = 3): string => text.trim().split("\n").slice(-n).join(" | ").slice(0, 400);

export const makeDrive = (deps: Deps, access: DriveAccess) => {
  const { catalog } = deps;
  const { limits, files } = deps.drive;
  const uploads = new Map<string, Upload>();
  const artifacts = new Map<string, Artifact>();
  const running = new Map<string, AbortController>();
  /** Leases with an operation that has files on disk or on the iOS host and no upload or artifact to show for it yet. */
  const working = new Set<string>();
  /** Leases that put something in the iOS host's folder, so releasing them cleans it. */
  const remoteLeases = new Set<string>();
  const remoteSwept = new Map<string, number>();
  let runs = 0;
  let shots = 0;

  const remoteDir = (lease: string): string => `${REMOTE_ROOT}/${lease}`;

  /**
   * What `pkill -f` is given to find what runs in one of the broker's folders on the Mac. The bracket keeps the
   * pattern from matching the remote shell's own command line, which holds it, and pkill would end that shell.
   */
  const killPattern = (folder: string): string => quoted(`${folder.replace(/^\./, "[.]")}/`);

  /** The artifact a call names, if it is on this lease. Another lease's is answered as one that does not exist. */
  const artifactOn = (lease: string, id: string): Artifact => {
    const a = artifacts.get(id);
    return a !== undefined && a.lease === lease ? a : fail(inputError(`no artifact ${id} on lease ${lease}: upload it first (upload_begin, upload_chunk, upload_commit); an artifact goes with its lease`));
  };

  const usedBytes = (lease: string): number =>
    [...artifacts.values()].filter((a) => a.lease === lease).reduce((n, a) => n + a.size, 0) + [...uploads.values()].filter((u) => u.lease === lease).reduce((n, u) => n + u.size, 0);

  const dropUpload = async (u: Upload): Promise<void> => {
    uploads.delete(u.id);
    await files.remove(u.lease, u.file).catch(() => undefined);
  };

  /** Uploads nobody has touched for a while: a session that stopped halfway. */
  const dropIdle = async (): Promise<void> => {
    const now = deps.now();
    for (const u of [...uploads.values()]) if (now - u.touchedAt > limits.uploadIdleMs) await dropUpload(u);
  };

  // ---- uploads ---------------------------------------------------------------------------------

  const uploadBegin = async (input: Caller & Pick & { readonly kind: ArtifactKind; readonly name: string; readonly size: number; readonly sha256: string }) => {
    const held = await access.holding(input, input);
    const { lease, platform } = held;
    if (!ARTIFACT_NAME.test(input.name)) return fail(inputError("name must be a plain file name: letters, digits, . _ - (no path, 100 characters at most), as the file is called on your side"));
    const packed = formatOf(input.kind, platform, input.name);
    if (packed === undefined) return fail(inputError(`a ${input.kind} for ${platform} must be named ${expectedNames(input.kind, platform)}; ${lease.id} is on ${platform}`));
    const sha256 = parseSha256(input.sha256);
    if (sha256 === undefined) return fail(inputError("sha256 must be the 64 hex characters of the file's SHA-256 (sha256sum prints it)"));
    if (!Number.isInteger(input.size) || input.size < 1) return fail(inputError("size must be the file's length in bytes"));
    if (input.size > limits.artifactMaxBytes) return fail(inputError(`${input.size} bytes is over the ${Math.floor(limits.artifactMaxBytes / MIB)} MiB one upload may be (DEVICES_UPLOAD_MAX_MB)`));
    await dropIdle();
    if ([...uploads.values()].filter((u) => u.lease === lease.id).length >= limits.maxUploads) return fail(inputError(`${lease.id} has ${limits.maxUploads} uploads open: commit them, or let one lapse (${Math.round(limits.uploadIdleMs / 60_000)} min untouched)`));
    if ([...artifacts.values()].filter((a) => a.lease === lease.id).length >= limits.maxArtifacts) return fail(inputError(`${lease.id} holds ${limits.maxArtifacts} artifacts already, the most one lease may`));
    if (usedBytes(lease.id) + input.size > limits.leaseMaxBytes) return fail(inputError(`this lease would hold more than ${Math.floor(limits.leaseMaxBytes / MIB)} MiB of uploads (DEVICES_LEASE_UPLOAD_MAX_MB)`));
    const id = deps.drive.nextId("up");
    const upload: Upload = { id, lease: lease.id, kind: input.kind, platform, name: input.name, format: packed.format, ext: packed.ext, size: input.size, sha256, file: `${id}.part`, received: 0, touchedAt: deps.now(), queue: Promise.resolve() };
    uploads.set(id, upload);
    await files.folder(lease.id);
    return {
      status: "open" as const,
      upload: id,
      lease: lease.id,
      kind: input.kind,
      name: input.name,
      size: input.size,
      chunk_bytes: limits.chunkMaxBytes,
      next_offset: 0,
      next: `send the file with upload_chunk: ${Math.ceil(input.size / limits.chunkMaxBytes)} chunk(s) of at most ${limits.chunkMaxBytes} bytes each, offset 0 first, then upload_commit`,
    };
  };

  /** An upload of a lease the caller holds. Anyone else's is answered as one that does not exist. */
  const uploadOf = async (caller: Caller, id: string): Promise<{ readonly upload: Upload; readonly held: Held }> => {
    const upload = uploads.get(id);
    const missing = () => fail(inputError(`no upload ${id} on your leases: it was committed, dropped (untouched for ${Math.round(limits.uploadIdleMs / 60_000)} min), or its lease ended; upload_begin again`));
    if (upload === undefined) return missing();
    const held = await access.holding(caller, { lease: upload.lease }).catch(() => missing());
    return { upload, held };
  };

  const uploadChunk = async (input: Caller & { readonly upload: string; readonly offset: number; readonly data: string; readonly sha256?: string }) => {
    const { upload: u } = await uploadOf(input, input.upload);
    const run = async () => {
      if (!uploads.has(u.id)) return fail(inputError(`upload ${u.id} ended while this chunk waited`));
      const bytes = decodeBase64Strict(input.data);
      if (bytes === undefined) return fail(inputError("data is not standard base64 (with its padding, no URL-safe alphabet); encode the chunk's bytes, never retype them"));
      if (bytes.length === 0 || bytes.length > limits.chunkMaxBytes) return fail(inputError(`a chunk is 1 to ${limits.chunkMaxBytes} bytes; this one is ${bytes.length}`));
      if (input.offset !== u.received) return fail(inputError(`offset ${input.offset}, but ${u.received} bytes of ${u.id} are received: send the chunk at offset ${u.received}`));
      if (u.received + bytes.length > u.size) return fail(inputError(`this chunk goes past the ${u.size} bytes you declared`));
      if (input.sha256 !== undefined && parseSha256(input.sha256) !== sha256Of(bytes)) return fail(inputError("the chunk's sha256 does not match its bytes: send it again"));
      await files.write(u.lease, u.file, input.offset, bytes);
      u.received += bytes.length;
      u.touchedAt = deps.now();
      return {
        status: u.received === u.size ? ("complete" as const) : ("receiving" as const),
        upload: u.id,
        received: u.received,
        remaining: u.size - u.received,
        next_offset: u.received,
        next: u.received === u.size ? "call upload_commit" : `send the next chunk at offset ${u.received}`,
      };
    };
    const turn = u.queue.then(run, run);
    u.queue = turn.catch(() => undefined);
    return turn;
  };

  /** The archive's own listing, refused unless it is safe to extract: names and kinds, before anything is written. */
  const checkPacked = async (path: string, kind: ArtifactKind, platform: DrivenPlatform, format: Format): Promise<readonly string[]> => {
    const ask = async (argv: readonly string[]): Promise<string> => {
      const r = await deps.drive.process(argv, { timeoutMs: LIST_MS });
      return r.code === 0 ? r.output : fail(inputError(`the file is not a readable ${format === "tar" ? "tar archive" : "zip"}: ${lastLines(r.output)}`));
    };
    if (format === "apk") {
      const names = listingNames(await ask(["unzip", "-Z1", path]));
      return names.includes("AndroidManifest.xml") ? names : fail(inputError("the file is not an Android package: it has no AndroidManifest.xml"));
    }
    const names = format === "tar" ? listingNames(await ask(["tar", "-tf", path])) : listingNames(await ask(["unzip", "-Z1", path]));
    const types = listingTypes(format === "tar" ? await ask(["tar", "-tvf", path]) : await ask(["unzip", "-Z", path]));
    const problem = archiveProblem(names, types);
    if (problem !== undefined) return fail(inputError(problem));
    if (kind === "flow" && !holdsFlow(names)) return fail(inputError("the archive holds no .yaml or .yml file: pack the folder that holds the flows"));
    if (kind === "app" && platform === "ios" && !holdsApp(names)) return fail(inputError("the archive holds no .app folder, at its top or inside Payload/: zip the .app itself"));
    return names;
  };

  const uploadCommit = async (input: Caller & { readonly upload: string }) => {
    const { upload: u } = await uploadOf(input, input.upload);
    const run = async () => {
      if (!uploads.has(u.id)) return fail(inputError(`upload ${u.id} ended while this call waited`));
      if (u.received !== u.size) return fail(inputError(`${u.received} of ${u.size} bytes are received: send the rest from offset ${u.received}, then commit`));
      const seen = await files.digest(u.lease, u.file);
      if (seen.sha256 !== u.sha256 || seen.size !== u.size) {
        await dropUpload(u);
        return fail(inputError(`the file's sha256 is ${seen.sha256} here but you declared ${u.sha256}: a chunk was damaged or sent twice; the upload is dropped, begin it again`));
      }
      const id = deps.drive.nextId("ar");
      const file = `${id}.${u.ext}`;
      await files.rename(u.lease, u.file, file);
      try {
        const names = await checkPacked(files.pathOf(u.lease, file), u.kind, u.platform, u.format);
        artifacts.set(id, { id, lease: u.lease, kind: u.kind, platform: u.platform, name: u.name, format: u.format, size: u.size, sha256: u.sha256, file, sample: names.slice(0, 12) });
      } catch (e) {
        await files.remove(u.lease, file).catch(() => undefined);
        uploads.delete(u.id);
        throw e;
      }
      uploads.delete(u.id);
      return {
        status: "stored" as const,
        artifact: id,
        lease: u.lease,
        kind: u.kind,
        name: u.name,
        size: u.size,
        sha256: u.sha256,
        next: u.kind === "flow" ? `run_flow with artifact ${id}` : `install_app with artifact ${id}`,
      };
    };
    const turn = u.queue.then(run, run);
    u.queue = turn.catch(() => undefined);
    return turn;
  };

  // ---- the device ------------------------------------------------------------------------------

  /** A simulator's UDID is checked again where it becomes part of a remote command line. */
  const udidOk = (udid: string): string => (UDID.test(udid) ? udid : fail(hostError("simulator", `not a UDID: ${udid}`)));

  const bootCommand = (udid: string): string => `{ (xcrun simctl boot ${udid} 2>/dev/null || true); xcrun simctl bootstatus ${udid} -b >/dev/null; }`;

  const installApp = async (input: Caller & Pick & { readonly artifact: string; readonly grantPermissions: boolean }) => {
    const target = await access.driving(input, input);
    if (!ARTIFACT_ID.test(input.artifact)) return fail(inputError("artifact is an id from upload_commit (ar-<number>)"));
    const art = artifactOn(target.lease.id, input.artifact);
    if (art.kind !== "app") return fail(inputError(`${art.id} is a flow folder; install_app takes an app (upload it with kind app)`));
    if (art.platform !== target.platform) return fail(inputError(`${art.id} is an ${art.platform} app, and ${target.lease.id} is on ${target.platform}`));
    const local = files.pathOf(art.lease, art.file);
    if (target.platform === "android") {
      const said = await deps.drive.android.install(target.access.reach, local, art.size, { grantPermissions: input.grantPermissions, timeoutMs: COPY_MS });
      return { status: "installed" as const, lease: art.lease, platform: "android" as const, artifact: art.id, result: said };
    }
    const udid = udidOk(target.udid);
    const dir = remoteDir(art.lease);
    remoteLeases.add(art.lease);
    const setup = await deps.drive.mac.run(target.ssh, `mkdir -p ${dir} && ${bootCommand(udid)}`, { timeoutMs: SETUP_MS });
    if (setup.code !== 0) return fail(hostError(target.ssh, `the simulator did not boot (exit ${setup.code}): ${lastLines(setup.output)}`));
    await deps.drive.mac.copyTo(target.ssh, local, `${dir}/${art.file}`, COPY_MS);
    const script =
      `set -e; cd ${dir}; rm -rf app; mkdir app; unzip -q -o ${art.file} -d app; ` +
      `APP=$(ls -d app/*.app app/Payload/*.app 2>/dev/null | head -1); test -n "$APP" || { echo "no .app in the archive"; exit 3; }; ` +
      `xcrun simctl install ${udid} "$APP"; plutil -extract CFBundleIdentifier raw -o - "$APP/Info.plist" 2>/dev/null || true; rm -rf app ${art.file}`;
    const r = await deps.drive.mac.run(target.ssh, script, { timeoutMs: SETUP_MS });
    if (r.code !== 0) return fail(hostError(target.ssh, `simctl install failed (exit ${r.code}): ${lastLines(r.output)}`));
    const bundle = r.output.trim().split("\n").at(-1)?.trim() ?? "";
    return { status: "installed" as const, lease: art.lease, platform: "ios" as const, artifact: art.id, ...(/^[A-Za-z0-9.-]+$/.test(bundle) ? { bundle_id: bundle } : {}) };
  };

  /** One PNG of the screen, taken as the platform takes it; the bytes. */
  const capture = async (target: Ready, token: string): Promise<Buffer> => {
    if (target.platform === "android") return deps.drive.android.screencap(target.access.reach, SHOT_MS);
    const udid = udidOk(target.udid);
    const dir = remoteDir(target.lease.id);
    const remote = `${dir}/shot-${token}.png`;
    remoteLeases.add(target.lease.id);
    const r = await deps.drive.mac.run(target.ssh, `mkdir -p ${dir} && ${bootCommand(udid)} && rm -f ${remote} && xcrun simctl io ${udid} screenshot --type=png ${remote} 2>/dev/null`, { timeoutMs: SETUP_MS });
    if (r.code !== 0) return fail(hostError(target.ssh, `simctl could not take a screenshot (exit ${r.code}): ${lastLines(r.output)}`));
    const local = `shot-${token}.png`;
    await files.folder(target.lease.id);
    try {
      await deps.drive.mac.copyFrom(target.ssh, remote, files.pathOf(target.lease.id, local), COPY_MS);
      return await files.read(target.lease.id, local);
    } finally {
      await files.remove(target.lease.id, local).catch(() => undefined);
      void deps.drive.mac.run(target.ssh, `rm -f ${remote}`, { timeoutMs: 30_000 }).catch(() => undefined);
    }
  };

  const screenshot = async (input: Caller & Pick) => {
    const target = await access.driving(input, input);
    const token = `s${++shots}`;
    working.add(target.lease.id);
    try {
      const png = await capture(target, token);
      const saved = await deps.drive.outbox.save(`${target.lease.id}-screenshot-${shots}.png`, png);
      return { status: "taken" as const, lease: target.lease.id, platform: target.platform, file: saved.path, sha256: saved.sha256, size: saved.size, next: "the PNG is linked in this result; fetch it from the server's outbox" };
    } finally {
      working.delete(target.lease.id);
    }
  };

  // ---- running a flow --------------------------------------------------------------------------

  const extractCommand = (art: Artifact, from: string, into: string): readonly string[] =>
    art.format === "tar" ? ["tar", "-xf", from, "-C", into, "--no-same-owner"] : ["unzip", "-q", "-o", from, "-d", into];

  const notInArchive = (art: Artifact, path: string): never =>
    fail(inputError(`${path} is not in ${art.id}${art.sample.length === 0 ? "" : `; the archive starts with ${art.sample.slice(0, 8).join(", ")}`}`));

  type Run = { readonly done: Finished; readonly png?: Buffer; readonly shotNote?: string; readonly seconds: number };

  const inScreenshot = async (taking: () => Promise<Buffer>, cancelled: boolean): Promise<{ readonly png?: Buffer; readonly shotNote?: string }> => {
    if (cancelled) return { shotNote: "no screenshot: the run was cancelled" };
    try {
      return { png: await taking() };
    } catch (e) {
      return { shotNote: `no screenshot: ${String((e as { error?: { message?: string } }).error?.message ?? (e as Error).message ?? e)}` };
    }
  };

  const runAndroid = async (target: Extract<Ready, { platform: "android" }>, art: Artifact, input: { readonly path: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSeconds: number }, run: number, signal: AbortSignal): Promise<Run> => {
    const direct = target.access.direct;
    if (direct === undefined) {
      return fail(inputError(`${target.device.id} is reached through a shared adb server, and Maestro needs the device's adbd itself (a door, or an <IPv4>:<port> serial the broker can dial); install_app and screenshot work on it, run_flow does not`));
    }
    const lease = target.lease.id;
    const dirName = `run-${run}`;
    const dir = await files.folder(lease, dirName);
    try {
      const unpacked = await deps.drive.process(extractCommand(art, files.pathOf(lease, art.file), dir), { timeoutMs: LIST_MS });
      if (unpacked.code !== 0) return fail(hostError("flow archive", `could not unpack ${art.id}: ${lastLines(unpacked.output)}`));
      if (!(await files.exists(lease, `${dirName}/${input.path}`))) return notInArchive(art, input.path);
      const started = deps.now();
      const done = await deps.drive.process(
        [deps.drive.maestro, ...androidMaestroArgs({ host: direct.host, port: direct.port, driverPort: await deps.drive.freePort(), env: input.env, target: input.path, outputDir: `${dir}/out` })],
        { timeoutMs: input.timeoutSeconds * 1000, signal, cwd: dir, env: MAESTRO_ENV, inherit: MAESTRO_INHERITS },
      );
      const seconds = Math.round((deps.now() - started) / 1000);
      return { done, seconds, ...(await inScreenshot(() => deps.drive.android.screencap(target.access.reach, SHOT_MS), done.cancelled)) };
    } finally {
      await files.remove(lease, dirName).catch(() => undefined);
    }
  };

  const runIos = async (target: Extract<Ready, { platform: "ios" }>, art: Artifact, input: { readonly path: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSeconds: number }, run: number, signal: AbortSignal): Promise<Run> => {
    const udid = udidOk(target.udid);
    const lease = target.lease.id;
    const dir = remoteDir(lease);
    const into = `${dir}/run-${run}`;
    remoteLeases.add(lease);
    const first = await deps.drive.mac.run(target.ssh, `mkdir -p ${into} && ${bootCommand(udid)}`, { timeoutMs: SETUP_MS, signal });
    if (first.code !== 0) return fail(hostError(target.ssh, `the simulator did not boot (exit ${first.code}): ${lastLines(first.output)}`));
    try {
      await deps.drive.mac.copyTo(target.ssh, files.pathOf(lease, art.file), `${dir}/${art.file}`, COPY_MS);
      const unpack = art.format === "tar" ? `tar -xf ${dir}/${art.file} -C ${into} --no-same-owner` : `unzip -q -o ${dir}/${art.file} -d ${into}`;
      const exists = await deps.drive.mac.run(target.ssh, `${unpack} && { test -e ${into}/${quoted(input.path)} || exit 3; }`, { timeoutMs: SETUP_MS, signal });
      if (exists.code === 3) return notInArchive(art, input.path);
      if (exists.code !== 0) return fail(hostError(target.ssh, `could not unpack ${art.id} on the Mac (exit ${exists.code}): ${lastLines(exists.output)}`));
      const flags = Object.entries(input.env).map(([k, v]) => ` -e ${quoted(`${k}=${v}`)}`).join("");
      const at = input.path === "." ? `"$PWD"` : `"$PWD"/${quoted(input.path)}`;
      const started = deps.now();
      const done = await deps.drive.mac.run(
        target.ssh,
        // Maestro's own switches off, as on the broker: MAESTRO_CLI_NO_ANALYTICS is read from the environment of the process.
        `cd ${into} && MAESTRO_CLI_NO_ANALYTICS=true MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true maestro --device ${udid} test${flags} ${at}`,
        { timeoutMs: input.timeoutSeconds * 1000, signal },
      );
      const seconds = Math.round((deps.now() - started) / 1000);
      // A run that was cut short leaves Maestro running on the Mac: its path is on the command line, so it is found by it.
      if (done.cancelled || done.timedOut) await deps.drive.mac.run(target.ssh, `pkill -f ${killPattern(into)} || true`, { timeoutMs: 30_000 }).catch(() => undefined);
      return { done, seconds, ...(await inScreenshot(() => capture(target, `r${run}`), done.cancelled)) };
    } finally {
      void deps.drive.mac.run(target.ssh, `rm -rf ${into}`, { timeoutMs: 60_000 }).catch(() => undefined);
    }
  };

  const runFlow = async (input: Caller & Pick & { readonly artifact: string; readonly path: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSeconds: number }) => {
    const problem = flowPathProblem(input.path) ?? envProblem(input.env);
    if (problem !== undefined) return fail(inputError(problem));
    if (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 10 || input.timeoutSeconds > limits.flowMaxSeconds) {
      return fail(inputError(`timeout_seconds is 10 to ${limits.flowMaxSeconds} (this broker's DEVICES_FLOW_MAX_SECONDS, which stays under the server's call limit)`));
    }
    const target = await access.driving(input, input);
    if (!ARTIFACT_ID.test(input.artifact)) return fail(inputError("artifact is an id from upload_commit (ar-<number>)"));
    const art = artifactOn(target.lease.id, input.artifact);
    if (art.kind !== "flow") return fail(inputError(`${art.id} is an app; run_flow takes a flow folder (upload it with kind flow)`));
    if (art.platform !== target.platform) return fail(inputError(`${art.id} was uploaded for ${art.platform}, and ${target.lease.id} is on ${target.platform}`));
    if (running.has(art.lease)) return fail(inputError(`a flow is already running on ${art.lease}: wait for it to end (releasing the lease cancels it)`));
    if (running.size >= limits.flowMaxConcurrent) return fail(inputError(`this broker runs ${limits.flowMaxConcurrent} flows at once and all of them are running: try again in a minute`));
    const controller = new AbortController();
    running.set(art.lease, controller);
    const call = callSignal();
    const onCall = () => controller.abort();
    call?.addEventListener("abort", onCall, { once: true });
    const run = ++runs;
    const began = deps.now();
    const beat = setInterval(() => {
      const waited = Math.round((deps.now() - began) / 1000);
      reportProgress(Math.min(waited, input.timeoutSeconds), input.timeoutSeconds, `flow ${input.path} running on ${art.lease}: ${waited} s`);
    }, 5_000);
    beat.unref();
    const body = { path: input.path, env: input.env, timeoutSeconds: input.timeoutSeconds };
    let result: Run;
    try {
      result = target.platform === "android" ? await runAndroid(target, art, body, run, controller.signal) : await runIos(target, art, body, run, controller.signal);
    } finally {
      clearInterval(beat);
      call?.removeEventListener("abort", onCall);
      running.delete(art.lease);
    }
    // The run was the holder's activity: its idle clock starts from now (the lease may have ended meanwhile).
    await access.holding(input, { lease: art.lease }).catch(() => undefined);

    const log = plain(result.done.output);
    const verdict = judge({ platform: target.platform, exitCode: result.done.code, log, timedOut: result.done.timedOut, cancelled: result.done.cancelled, timeoutSeconds: input.timeoutSeconds });
    const logFile = await deps.drive.outbox.save(`${art.lease}-run-${run}.log`, Buffer.from(`${result.done.truncated ? "(the start of the log was dropped)\n" : ""}${log}`));
    const shot = result.png === undefined ? undefined : await deps.drive.outbox.save(`${art.lease}-run-${run}-final.png`, result.png);
    return {
      status: verdict.passed ? ("passed" as const) : ("failed" as const),
      passed: verdict.passed,
      ...(verdict.passed ? {} : { reasons: verdict.reasons }),
      lease: art.lease,
      platform: target.platform,
      artifact: art.id,
      path: input.path,
      run,
      exit_code: result.done.code,
      seconds: result.seconds,
      log_tail: tailOf(log, LOG_TAIL_BYTES),
      log_file: logFile.path,
      ...(shot === undefined ? { screenshot_note: result.shotNote ?? "no screenshot" } : { screenshot_file: shot.path }),
      next: verdict.passed ? "release the lease when you are done" : "read log_tail, and screenshot_file for what the screen showed; run_flow again after a fix (upload the changed folder first)",
    };
  };

  // ---- when a lease ends -----------------------------------------------------------------------

  /** A lease has ended: what runs on it is cancelled, and everything it uploaded, here and on the iOS host, is deleted. */
  const ended = async (lease: Lease): Promise<void> => {
    running.get(lease.id)?.abort();
    for (const u of [...uploads.values()]) if (u.lease === lease.id) uploads.delete(u.id);
    for (const a of [...artifacts.values()]) if (a.lease === lease.id) artifacts.delete(a.id);
    await files.remove(lease.id).catch(() => undefined);
    if (remoteLeases.delete(lease.id)) {
      const device = lease.kind === "device" ? catalog.devices.find((d) => d.id === lease.resource) : undefined;
      const ssh = device === undefined ? undefined : hostOf(catalog, device.host)?.ssh;
      if (ssh !== undefined) await deps.drive.mac.run(ssh, `pkill -f ${killPattern(remoteDir(lease.id))} || true; rm -rf ${remoteDir(lease.id)}`, { timeoutMs: 60_000 }).catch(() => undefined);
    }
  };

  /**
   * The clock's part: uploads nobody touched are dropped, folders no live lease or upload owns are deleted
   * (what a restart leaves behind), and once an hour each iOS host's folder is cleaned of leases that are gone.
   */
  const sweep = async (live: ReadonlySet<string>): Promise<void> => {
    await dropIdle();
    const known = new Set<string>([...uploads.values(), ...artifacts.values()].map((x) => x.lease));
    for (const l of running.keys()) known.add(l);
    for (const l of working) known.add(l);
    for (const lease of await files.leases()) if (!known.has(lease)) await files.remove(lease).catch(() => undefined);
    const now = deps.now();
    const macs = catalog.hosts.filter((h) => h.ssh !== undefined && catalog.devices.some((d) => d.host === h.id && d.platform === "ios"));
    for (const host of macs) {
      if (host.ssh === undefined || now - (remoteSwept.get(host.id) ?? Number.NEGATIVE_INFINITY) < REMOTE_SWEEP_MS) continue;
      remoteSwept.set(host.id, now);
      const keep = [...live].filter((l) => /^ls-[1-9][0-9]{0,9}$/.test(l));
      const except = keep.length === 0 ? "" : ` | grep -vxE ${quoted(keep.join("|"))}`;
      await deps.drive.mac.run(host.ssh, `cd ${REMOTE_ROOT} 2>/dev/null && ls -1 | grep -E '^ls-[0-9]+$'${except} | while read d; do rm -rf "$d"; done; true`, { timeoutMs: 60_000 }).catch(() => undefined);
    }
  };

  return { uploadBegin, uploadChunk, uploadCommit, installApp, runFlow, screenshot, ended, sweep };
};

export type Drive = ReturnType<typeof makeDrive>;
