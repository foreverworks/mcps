/**
 * Driving a leased phone through the broker: uploads of a flow folder or an app, an install, a Maestro run
 * and a screenshot, all bound to a lease the caller holds. Nothing here reaches a device but through the
 * ports: the adb the broker speaks itself, ssh to the iOS host, and Maestro as a program on the broker's machine.
 */
import { callSignal, decodeBase64Strict, parseSha256, reportProgress, sha256Of } from "@foreverworks/mcp-kit";

import { DEFAULT_TENANT, hostOf, type Device, type Host, type Tenant } from "../domain/catalog.js";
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
  tarListing,
  unpackedProblem,
  zipListing,
  judge,
  killPattern,
  listingNames,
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
  /** What it holds once unpacked, in bytes (an app for Android is installed as it is: its own size). */
  readonly unpacked: number;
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
  const { files } = deps.drive;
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

  /** What a failed cleanup says, for the log: it is never the caller's to fix, but it must not pass unseen (a folder that cannot be deleted is found by the sweep again and again). */
  const quiet = (what: string) => (e: unknown) => deps.log(`devices: ${what}: ${String((e as { error?: { message?: string } }).error?.message ?? (e as Error).message ?? e)}`);

  /** Deleting a folder on the Mac whatever modes an archive gave its files: made writable first, as `rm` needs. */
  const wipe = (path: string): string => `chmod -R u+rwX ${path} 2>/dev/null || true; rm -rf ${path}`;

  /** The time a call has left of what the server lets it last, from when it began. */
  const budget = (began: number) => ({
    left: () => began + deps.drive.limits.callBudgetMs - deps.now(),
    /** A step's own time, cut to what the call has left less `reserve`, and never nothing. */
    step: (want: number, reserve = 0) => Math.max(1_000, Math.min(want, began + deps.drive.limits.callBudgetMs - deps.now() - reserve)),
  });
  type Budget = ReturnType<typeof budget>;

  /** The artifact a call names, if it is on this lease. Another lease's is answered as one that does not exist. */
  const artifactOn = (lease: string, id: string): Artifact => {
    const a = artifacts.get(id);
    return a !== undefined && a.lease === lease ? a : fail(inputError(`no artifact ${id} on lease ${lease}: upload it first (upload_begin, upload_chunk, upload_commit); an artifact goes with its lease`));
  };

  const usedBytes = (lease: string): number =>
    [...artifacts.values()].filter((a) => a.lease === lease).reduce((n, a) => n + a.size, 0) + [...uploads.values()].filter((u) => u.lease === lease).reduce((n, u) => n + u.size, 0);

  const dropUpload = async (u: Upload): Promise<void> => {
    uploads.delete(u.id);
    await files.remove(u.lease, u.file).catch(quiet(`deleting ${u.file} of ${u.lease}`));
  };

  /** Uploads nobody has touched for a while: a session that stopped halfway. */
  const dropIdle = async (): Promise<void> => {
    const now = deps.now();
    for (const u of [...uploads.values()]) if (now - u.touchedAt > deps.drive.limits.uploadIdleMs) await dropUpload(u);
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
    if (input.size > deps.drive.limits.artifactMaxBytes) return fail(inputError(`${input.size} bytes is over the ${Math.floor(deps.drive.limits.artifactMaxBytes / MIB)} MiB one upload may be (DEVICES_UPLOAD_MAX_MB)`));
    await dropIdle();
    if ([...uploads.values()].filter((u) => u.lease === lease.id).length >= deps.drive.limits.maxUploads) return fail(inputError(`${lease.id} has ${deps.drive.limits.maxUploads} uploads open: commit them, or let one lapse (${Math.round(deps.drive.limits.uploadIdleMs / 60_000)} min untouched)`));
    if ([...artifacts.values()].filter((a) => a.lease === lease.id).length >= deps.drive.limits.maxArtifacts) return fail(inputError(`${lease.id} holds ${deps.drive.limits.maxArtifacts} artifacts already, the most one lease may`));
    if (usedBytes(lease.id) + input.size > deps.drive.limits.leaseMaxBytes) return fail(inputError(`this lease would hold more than ${Math.floor(deps.drive.limits.leaseMaxBytes / MIB)} MiB of uploads (DEVICES_LEASE_UPLOAD_MAX_MB)`));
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
      chunk_bytes: deps.drive.limits.chunkMaxBytes,
      next_offset: 0,
      next: `send the file with upload_chunk: ${Math.ceil(input.size / deps.drive.limits.chunkMaxBytes)} chunk(s) of at most ${deps.drive.limits.chunkMaxBytes} bytes each, offset 0 first, then upload_commit`,
    };
  };

  /** An upload of a lease the caller holds. Anyone else's is answered as one that does not exist. */
  const uploadOf = async (caller: Caller, id: string): Promise<{ readonly upload: Upload; readonly held: Held }> => {
    const upload = uploads.get(id);
    const missing = () => fail(inputError(`no upload ${id} on your leases: it was committed, dropped (untouched for ${Math.round(deps.drive.limits.uploadIdleMs / 60_000)} min), or its lease ended; upload_begin again`));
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
      if (bytes.length === 0 || bytes.length > deps.drive.limits.chunkMaxBytes) return fail(inputError(`a chunk is 1 to ${deps.drive.limits.chunkMaxBytes} bytes; this one is ${bytes.length}`));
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

  /**
   * The archive's own listing, refused unless it is safe to extract: names, kinds and what it unpacks to, before anything is
   * written. The sizes are the archive's own and the same wherever it is unpacked, so the Mac gets no archive this has not passed.
   */
  const checkPacked = async (path: string, kind: ArtifactKind, platform: DrivenPlatform, format: Format): Promise<{ readonly names: readonly string[]; readonly unpacked: number }> => {
    const ask = async (argv: readonly string[]): Promise<string> => {
      const r = await deps.drive.process(argv, { timeoutMs: LIST_MS });
      return r.code === 0 ? r.output : fail(inputError(`the file is not a readable ${format === "tar" ? "tar archive" : "zip"}: ${lastLines(r.output)}`));
    };
    if (format === "apk") {
      const names = listingNames(await ask(["unzip", "-Z1", path]));
      return names.includes("AndroidManifest.xml") ? { names, unpacked: 0 } : fail(inputError("the file is not an Android package: it has no AndroidManifest.xml"));
    }
    const listing = format === "tar" ? tarListing(await ask(["tar", "-tf", path]), await ask(["tar", "--numeric-owner", "-tvf", path])) : zipListing(await ask(["unzip", "-Z", path]));
    if (listing === undefined) return fail(inputError("the zip's listing cannot be read safely (a newline in a name, or an entry the broker's unzip prints in a form it does not know)"));
    const problem = archiveProblem(listing.names, listing.types) ?? unpackedProblem(listing.sizes, deps.drive.limits.unpackedMaxBytes);
    if (problem !== undefined) return fail(inputError(problem));
    if (kind === "flow" && !holdsFlow(listing.names)) return fail(inputError("the archive holds no .yaml or .yml file: pack the folder that holds the flows"));
    if (kind === "app" && platform === "ios" && !holdsApp(listing.names)) return fail(inputError("the archive holds no .app folder, at its top or inside Payload/: zip the .app itself"));
    return { names: listing.names, unpacked: listing.sizes.reduce((n, x) => n + x, 0) };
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
        const checked = await checkPacked(files.pathOf(u.lease, file), u.kind, u.platform, u.format);
        artifacts.set(id, { id, lease: u.lease, kind: u.kind, platform: u.platform, name: u.name, format: u.format, size: u.size, sha256: u.sha256, file, unpacked: checked.unpacked, sample: checked.names.slice(0, 12) });
      } catch (e) {
        await files.remove(u.lease, file).catch(quiet(`deleting ${file} of ${u.lease}`));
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
    const tooBig = unpackedProblem([art.unpacked], deps.drive.limits.unpackedMaxBytes);
    if (tooBig !== undefined) return fail(inputError(tooBig));
    const udid = udidOk(target.udid);
    const dir = remoteDir(art.lease);
    remoteLeases.add(art.lease);
    const setup = await deps.drive.mac.run(target.ssh, `mkdir -p ${dir} && ${bootCommand(udid)}`, { timeoutMs: SETUP_MS });
    if (setup.code !== 0) return fail(hostError(target.ssh, `the simulator did not boot (exit ${setup.code}): ${lastLines(setup.output)}`));
    await deps.drive.mac.copyTo(target.ssh, local, `${dir}/${art.file}`, COPY_MS);
    const script =
      `set -e; cd ${dir}; ${wipe("app")}; mkdir app; unzip -q -o ${art.file} -d app || test $? -le 1; chmod -R u+rwX app; ` +
      `APP=$(ls -d app/*.app app/Payload/*.app 2>/dev/null | head -1); test -n "$APP" || { echo "no .app in the archive"; exit 44; }; ` +
      `xcrun simctl install ${udid} "$APP"; plutil -extract CFBundleIdentifier raw -o - "$APP/Info.plist" 2>/dev/null || true; ${wipe("app")}; rm -f ${art.file}`;
    const r = await deps.drive.mac.run(target.ssh, script, { timeoutMs: SETUP_MS });
    if (r.code !== 0) return fail(hostError(target.ssh, `simctl install failed (exit ${r.code}): ${lastLines(r.output)}`));
    const bundle = r.output.trim().split("\n").at(-1)?.trim() ?? "";
    return { status: "installed" as const, lease: art.lease, platform: "ios" as const, artifact: art.id, ...(/^[A-Za-z0-9.-]+$/.test(bundle) ? { bundle_id: bundle } : {}) };
  };

  /** One PNG of the screen, taken as the platform takes it; the bytes. */
  const capture = async (target: Ready, token: string, within: Budget = budget(deps.now())): Promise<Buffer> => {
    if (target.platform === "android") return deps.drive.android.screencap(target.access.reach, within.step(SHOT_MS));
    const udid = udidOk(target.udid);
    const dir = remoteDir(target.lease.id);
    const remote = `${dir}/shot-${token}.png`;
    remoteLeases.add(target.lease.id);
    const r = await deps.drive.mac.run(target.ssh, `mkdir -p ${dir} && ${bootCommand(udid)} && rm -f ${remote} && xcrun simctl io ${udid} screenshot --type=png ${remote} 2>/dev/null`, { timeoutMs: within.step(SETUP_MS) });
    if (r.code !== 0) return fail(hostError(target.ssh, `simctl could not take a screenshot (exit ${r.code}): ${lastLines(r.output)}`));
    const local = `shot-${token}.png`;
    await files.folder(target.lease.id);
    try {
      await deps.drive.mac.copyFrom(target.ssh, remote, files.pathOf(target.lease.id, local), within.step(COPY_MS));
      return await files.read(target.lease.id, local);
    } finally {
      await files.remove(target.lease.id, local).catch(quiet(`deleting ${local} of ${target.lease.id}`));
      void deps.drive.mac.run(target.ssh, `rm -f ${remote}`, { timeoutMs: 30_000 }).catch(quiet(`deleting ${remote} on the Mac`));
    }
  };

  const screenshot = async (input: Caller & Pick) => {
    const target = await access.driving(input, input);
    const token = `s${++shots}`;
    working.add(target.lease.id);
    try {
      const png = await capture(target, token);
      const saved = await deps.drive.outbox.save(`${target.lease.id}-screenshot-${shots}-${deps.drive.random()}.png`, png);
      return { status: "taken" as const, lease: target.lease.id, platform: target.platform, file: saved.path, sha256: saved.sha256, size: saved.size, next: "the PNG is linked in this result; fetch it from the server's outbox" };
    } finally {
      working.delete(target.lease.id);
    }
  };

  // ---- running a flow --------------------------------------------------------------------------

  /** Unpacking on the broker: the archive's owner and modes are not kept (a folder of mode 000 would never be deleted); `chmod` follows, since tar sets a folder's mode last. */
  const extractCommand = (art: Artifact, from: string, into: string): readonly string[] =>
    art.format === "tar" ? ["tar", "-xf", from, "-C", into, "--no-same-owner", "--no-same-permissions"] : ["unzip", "-q", "-o", from, "-d", into];

  const notInArchive = (art: Artifact, path: string): never =>
    fail(inputError(`${path} is not in ${art.id}${art.sample.length === 0 ? "" : `; the archive starts with ${art.sample.slice(0, 8).join(", ")}`}`));

  type Run = { readonly done: Finished; readonly png?: Buffer; readonly shotNote?: string; readonly seconds: number; readonly timeoutSeconds: number; readonly clamped?: string };

  const inScreenshot = async (taking: () => Promise<Buffer>, cancelled: boolean): Promise<{ readonly png?: Buffer; readonly shotNote?: string }> => {
    if (cancelled) return { shotNote: "no screenshot: the run was cancelled" };
    try {
      return { png: await taking() };
    } catch (e) {
      return { shotNote: `no screenshot: ${String((e as { error?: { message?: string } }).error?.message ?? (e as Error).message ?? e)}` };
    }
  };

  /** What a run keeps for the screen it takes when it ends, and for the cleanup after it. */
  const CAPTURE_RESERVE_MS = SHOT_MS + 10_000;

  /**
   * How long Maestro may run: what was asked, cut to what the call has left once unpacking is done and the final screen
   * has its time. Cut to nothing is a refusal that says so, never a call the server ends halfway.
   */
  const runWindow = (asked: number, call: Budget): { readonly seconds: number; readonly clamped?: string } => {
    const room = Math.floor((call.left() - CAPTURE_RESERVE_MS) / 1000);
    if (room < 10) return fail(inputError(`this call has no time left to run the flow: unpacking used all but ${Math.max(0, Math.round(call.left() / 1000))} s of the ${Math.round(deps.drive.limits.callBudgetMs / 1000)} s a call may last (MCP_HTTP_TIMEOUT_MS less a margin); try again`));
    return room >= asked ? { seconds: asked } : { seconds: room, clamped: `timeout_seconds ${asked} was cut to ${room} s: setup and the final screenshot take the rest of the ${Math.round(deps.drive.limits.callBudgetMs / 1000)} s a call may last` };
  };

  type FlowInput = { readonly path: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSeconds: number };

  const runAndroid = async (target: Extract<Ready, { platform: "android" }>, art: Artifact, input: FlowInput, run: number, signal: AbortSignal, call: Budget): Promise<Run> => {
    const direct = target.access.direct;
    if (direct === undefined) {
      return fail(inputError(`${target.device.id} is reached through a shared adb server, and Maestro needs the device's adbd itself (a door, or an <IPv4>:<port> serial the broker can dial); install_app and screenshot work on it, run_flow does not`));
    }
    const lease = target.lease.id;
    const dirName = `run-${run}`;
    const dir = await files.folder(lease, dirName);
    try {
      const unpacked = await deps.drive.process(extractCommand(art, files.pathOf(lease, art.file), dir), { timeoutMs: call.step(LIST_MS), signal });
      // unzip exits 1 for a warning (a Windows zip's backslashes) and still unpacks.
      if (unpacked.code !== 0 && !(art.format === "zip" && unpacked.code === 1)) return fail(hostError("flow archive", `could not unpack ${art.id}: ${lastLines(unpacked.output)}`));
      const mode = await deps.drive.process(["chmod", "-R", "u+rwX", dir], { timeoutMs: 30_000 });
      if (mode.code !== 0) quiet(`making ${dirName} of ${lease} writable`)(lastLines(mode.output));
      if (!(await files.exists(lease, `${dirName}/${input.path}`))) return notInArchive(art, input.path);
      const window = runWindow(input.timeoutSeconds, call);
      const started = deps.now();
      const done = await deps.drive.process(
        [deps.drive.maestro, ...androidMaestroArgs({ host: direct.host, port: direct.port, driverPort: await deps.drive.freePort(), env: input.env, target: input.path, outputDir: `${dir}/out` })],
        { timeoutMs: window.seconds * 1000, signal, cwd: dir, env: MAESTRO_ENV, inherit: MAESTRO_INHERITS },
      );
      const seconds = Math.round((deps.now() - started) / 1000);
      return { done, seconds, timeoutSeconds: window.seconds, ...(window.clamped === undefined ? {} : { clamped: window.clamped }), ...(await inScreenshot(() => capture(target, `r${run}`, call), done.cancelled)) };
    } finally {
      await files.remove(lease, dirName).catch(quiet(`deleting ${dirName} of ${lease}`));
    }
  };

  const runIos = async (target: Extract<Ready, { platform: "ios" }>, art: Artifact, input: FlowInput, run: number, signal: AbortSignal, call: Budget): Promise<Run> => {
    const tooBig = unpackedProblem([art.unpacked], deps.drive.limits.unpackedMaxBytes);
    if (tooBig !== undefined) return fail(inputError(tooBig));
    const udid = udidOk(target.udid);
    const lease = target.lease.id;
    const dir = remoteDir(lease);
    const into = `${dir}/run-${run}`;
    remoteLeases.add(lease);
    const first = await deps.drive.mac.run(target.ssh, `mkdir -p ${into} && ${bootCommand(udid)}`, { timeoutMs: call.step(SETUP_MS, 2 * CAPTURE_RESERVE_MS), signal });
    if (first.code !== 0) return fail(hostError(target.ssh, `the simulator did not boot (exit ${first.code}): ${lastLines(first.output)}`));
    try {
      // The copy counts against the call's time like everything else: Maestro gets what is left.
      await deps.drive.mac.copyTo(target.ssh, files.pathOf(lease, art.file), `${dir}/${art.file}`, call.step(COPY_MS, 2 * CAPTURE_RESERVE_MS));
      // Owner and modes are not kept (a folder of mode 000 would never be deleted). unzip's exit 1 is a warning; 44 is ours, "not in the archive".
      const unpack =
        art.format === "tar"
          ? `tar -xf ${dir}/${art.file} -C ${into} --no-same-owner`
          : `{ unzip -q -o ${dir}/${art.file} -d ${into} || test $? -le 1; }`;
      const exists = await deps.drive.mac.run(target.ssh, `${unpack} && chmod -R u+rwX ${into} && { test -e ${into}/${quoted(input.path)} || exit 44; }`, { timeoutMs: call.step(SETUP_MS, 2 * CAPTURE_RESERVE_MS), signal });
      if (exists.code === 44) return notInArchive(art, input.path);
      if (exists.code !== 0) return fail(hostError(target.ssh, `could not unpack ${art.id} on the Mac (exit ${exists.code}${exists.code === 3 ? ", a damaged or unfamiliar zip format" : ""}): ${lastLines(exists.output)}`));
      const window = runWindow(input.timeoutSeconds, call);
      const flags = Object.entries(input.env).map(([k, v]) => ` -e ${quoted(`${k}=${v}`)}`).join("");
      const at = input.path === "." ? `"$PWD"` : `"$PWD"/${quoted(input.path)}`;
      const started = deps.now();
      const done = await deps.drive.mac.run(
        target.ssh,
        // Maestro's own switches off, as on the broker: MAESTRO_CLI_NO_ANALYTICS is read from the environment of the process.
        `cd ${into} && MAESTRO_CLI_NO_ANALYTICS=true MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true maestro --device ${udid} test${flags} ${at}`,
        { timeoutMs: window.seconds * 1000, signal },
      );
      const seconds = Math.round((deps.now() - started) / 1000);
      // A run that was cut short leaves Maestro running on the Mac: its folder is on the command line, so it is found by it.
      if (done.cancelled || done.timedOut) await deps.drive.mac.run(target.ssh, `pkill -f ${quoted(killPattern(into))} || true`, { timeoutMs: 30_000 }).catch(quiet(`stopping Maestro in ${into} on the Mac`));
      return { done, seconds, timeoutSeconds: window.seconds, ...(window.clamped === undefined ? {} : { clamped: window.clamped }), ...(await inScreenshot(() => capture(target, `r${run}`, call), done.cancelled)) };
    } finally {
      void deps.drive.mac.run(target.ssh, wipe(into), { timeoutMs: 60_000 }).catch(quiet(`deleting ${into} on the Mac`));
    }
  };

  const runFlow = async (input: Caller & Pick & { readonly artifact: string; readonly path: string; readonly env: Readonly<Record<string, string>>; readonly timeoutSeconds: number }) => {
    // A flow runs as the broker's own account, on its machine or the Mac: only the deployment's own tenant may send one.
    if (input.tenant !== DEFAULT_TENANT) return fail(inputError("run_flow is not offered to guests: a flow runs in the broker's own account, so only the deployment's own agents may send one. install_app and screenshot are"));
    const problem = flowPathProblem(input.path) ?? envProblem(input.env);
    if (problem !== undefined) return fail(inputError(problem));
    if (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 10 || input.timeoutSeconds > deps.drive.limits.flowMaxSeconds) {
      return fail(inputError(`timeout_seconds is 10 to ${deps.drive.limits.flowMaxSeconds} (this broker's DEVICES_FLOW_MAX_SECONDS, which stays under the server's call limit)`));
    }
    const began = deps.now();
    const target = await access.driving(input, input);
    if (!ARTIFACT_ID.test(input.artifact)) return fail(inputError("artifact is an id from upload_commit (ar-<number>)"));
    const art = artifactOn(target.lease.id, input.artifact);
    if (art.kind !== "flow") return fail(inputError(`${art.id} is an app; run_flow takes a flow folder (upload it with kind flow)`));
    if (art.platform !== target.platform) return fail(inputError(`${art.id} was uploaded for ${art.platform}, and ${target.lease.id} is on ${target.platform}`));
    if (running.has(art.lease)) return fail(inputError(`a flow is already running on ${art.lease}: wait for it to end (releasing the lease cancels it)`));
    if (running.size >= deps.drive.limits.flowMaxConcurrent) return fail(inputError(`this broker runs ${deps.drive.limits.flowMaxConcurrent} flows at once and all of them are running: try again in a minute`));
    const controller = new AbortController();
    running.set(art.lease, controller);
    const callAbort = callSignal();
    const onCall = () => controller.abort();
    callAbort?.addEventListener("abort", onCall, { once: true });
    const run = ++runs;
    const beat = setInterval(() => {
      const waited = Math.round((deps.now() - began) / 1000);
      reportProgress(Math.min(waited, input.timeoutSeconds), input.timeoutSeconds, `flow ${input.path} running on ${art.lease}: ${waited} s`);
    }, 5_000);
    beat.unref();
    const body = { path: input.path, env: input.env, timeoutSeconds: input.timeoutSeconds };
    let result: Run;
    try {
      const call = budget(began);
      result = target.platform === "android" ? await runAndroid(target, art, body, run, controller.signal, call) : await runIos(target, art, body, run, controller.signal, call);
    } finally {
      clearInterval(beat);
      callAbort?.removeEventListener("abort", onCall);
      running.delete(art.lease);
    }
    // The run was the holder's activity: its idle clock starts from now (the lease may have ended meanwhile).
    await access.holding(input, { lease: art.lease }).catch(() => undefined);

    // The outbox is read by link: a name nobody can guess keeps one caller from fetching another's.
    const name = deps.drive.random();
    const log = plain(result.done.output);
    const verdict = judge({ platform: target.platform, exitCode: result.done.code, log, timedOut: result.done.timedOut, cancelled: result.done.cancelled, timeoutSeconds: result.timeoutSeconds });
    const logFile = await deps.drive.outbox.save(`${art.lease}-run-${run}-${name}.log`, Buffer.from(`${result.done.truncated ? "(the start of the log was dropped)\n" : ""}${log}`));
    const shot = result.png === undefined ? undefined : await deps.drive.outbox.save(`${art.lease}-run-${run}-${name}-final.png`, result.png);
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
      ...(result.clamped === undefined ? {} : { timeout_note: result.clamped }),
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
    await files.remove(lease.id).catch(quiet(`deleting the files of ${lease.id}`));
    if (remoteLeases.delete(lease.id)) {
      const device = lease.kind === "device" ? catalog.devices.find((d) => d.id === lease.resource) : undefined;
      const ssh = device === undefined ? undefined : hostOf(catalog, device.host)?.ssh;
      if (ssh !== undefined) await deps.drive.mac.run(ssh, `pkill -f ${quoted(killPattern(remoteDir(lease.id)))} || true; ${wipe(remoteDir(lease.id))}`, { timeoutMs: 60_000 }).catch(quiet(`deleting ${remoteDir(lease.id)} on the Mac`));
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
    for (const lease of await files.leases()) if (!known.has(lease)) await files.remove(lease).catch(quiet(`sweeping the files of ${lease}`));
    const now = deps.now();
    const macs = catalog.hosts.filter((h) => h.ssh !== undefined && catalog.devices.some((d) => d.host === h.id && d.platform === "ios"));
    for (const host of macs) {
      if (host.ssh === undefined || now - (remoteSwept.get(host.id) ?? Number.NEGATIVE_INFINITY) < REMOTE_SWEEP_MS) continue;
      remoteSwept.set(host.id, now);
      const keep = [...live].filter((l) => /^ls-[1-9][0-9]{0,9}$/.test(l));
      const except = keep.length === 0 ? "" : ` | grep -vxE ${quoted(keep.join("|"))}`;
      await deps.drive.mac.run(host.ssh, `cd ${REMOTE_ROOT} 2>/dev/null && ls -1 | grep -E '^ls-[0-9]+$'${except} | while read d; do chmod -R u+rwX "$d" 2>/dev/null || true; rm -rf "$d"; done; true`, { timeoutMs: 60_000 }).catch(quiet(`sweeping ${REMOTE_ROOT} on ${host.id}`));
    }
  };

  return { uploadBegin, uploadChunk, uploadCommit, installApp, runFlow, screenshot, ended, sweep };
};

export type Drive = ReturnType<typeof makeDrive>;
