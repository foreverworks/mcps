/**
 * The driving tools against the in-memory world of fakes.ts: uploads, installs, flow runs and screenshots,
 * on a pool slot (an Android emulator read through its door) and on a simulator, for a client that reaches
 * nothing but the broker.
 */
import { createHash } from "node:crypto";

import { inCall } from "@foreverworks/mcp-kit";
import { describe, expect, it } from "vitest";

import { DEFAULT_TENANT } from "../src/domain/catalog.js";
import { DEFAULT_LIMITS } from "../src/domain/drive.js";
import { as, bootAll, CATALOG, GUEST, makeWorld, PNG_BYTES, POOL, POOL_SLOTS, rawBrokerFor, settled, type World } from "./fakes.js";

const A = "session-a-0000000000";
const B = "session-b-0000000000";
const android = { kind: "device", platform: "android" } as const;
const ios = { kind: "device", platform: "ios" } as const;

const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

/** A flow archive as the fakes list it: the names inside, and the kind of each where it is not a plain file. */
const archive = (names: readonly string[], types?: readonly string[]): Buffer => Buffer.from(JSON.stringify({ names, ...(types === undefined ? {} : { types }) }));
const FLOWS = archive([".maestro/", ".maestro/login.yaml", ".maestro/config.yaml"]);
const APK = archive(["AndroidManifest.xml", "classes.dex"]);
const APP_ZIP = archive(["MyApp.app/", "MyApp.app/Info.plist", "MyApp.app/MyApp"]);

const b64 = (bytes: Buffer): string => bytes.toString("base64");


/** A broker over the pool catalog (Android slots with doors) and the Mac, as the default tenant. */
const pool = (limits: Partial<typeof DEFAULT_LIMITS> = {}) => {
  const world = makeWorld(POOL_SLOTS);
  world.drive.limits = { ...DEFAULT_LIMITS, ...limits };
  const raw = rawBrokerFor(world, POOL);
  return { world, raw, ours: as(raw, DEFAULT_TENANT), guest: as(raw, GUEST) };
};

/** An Android lease on a pool slot that has booted. */
const readyAndroid = async (session = A) => {
  const p = pool();
  const lease = (await p.ours.acquire({ want: android, session, purpose: "flows" })) as { lease: string };
  bootAll(p.world);
  await p.ours.acquire({ want: android, session, purpose: "flows" });
  return { ...p, lease: lease.lease };
};

const readyIos = async (limits: Partial<typeof DEFAULT_LIMITS> = {}) => {
  const p = pool(limits);
  const lease = (await p.ours.acquire({ want: ios, session: A, purpose: "flows" })) as { lease: string };
  return { ...p, lease: lease.lease };
};

type Ours = ReturnType<typeof as>;

/** The whole upload as a script sends it: begin, the chunks in order, commit. Answers the artifact id. */
const send = async (ours: Ours, input: { kind: "flow" | "app"; name: string; bytes: Buffer; chunk?: number; session?: string; lease?: string }): Promise<string> => {
  const session = input.session ?? A;
  const begun = (await ours.uploadBegin({ session, kind: input.kind, name: input.name, size: input.bytes.length, sha256: sha(input.bytes), ...(input.lease === undefined ? {} : { lease: input.lease }) })) as { upload: string };
  const size = input.chunk ?? input.bytes.length;
  for (let at = 0; at < input.bytes.length; at += size) await ours.uploadChunk({ session, upload: begun.upload, offset: at, data: b64(input.bytes.subarray(at, at + size)) });
  const stored = (await ours.uploadCommit({ session, upload: begun.upload })) as { artifact: string };
  return stored.artifact;
};

const refused = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (e) {
    return (e as { error?: { message?: string } }).error?.message ?? String(e);
  }
  return "";
};

describe("uploads", () => {
  it("takes a flow folder in chunks, checks its SHA-256 and answers an artifact", async () => {
    const { ours, world, lease } = await readyAndroid();
    const begun = await ours.uploadBegin({ session: A, kind: "flow", name: "flows.tar.gz", size: FLOWS.length, sha256: sha(FLOWS) });
    expect(begun).toMatchObject({ status: "open", upload: "up-1", lease, kind: "flow", next_offset: 0, chunk_bytes: 1024 * 1024 });
    const half = Math.floor(FLOWS.length / 2);
    expect(await ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(FLOWS.subarray(0, half)) })).toMatchObject({ status: "receiving", received: half, next_offset: half });
    expect(await ours.uploadChunk({ session: A, upload: "up-1", offset: half, data: b64(FLOWS.subarray(half)), sha256: sha(FLOWS.subarray(half)) })).toMatchObject({ status: "complete", remaining: 0 });
    expect(await ours.uploadCommit({ session: A, upload: "up-1" })).toMatchObject({ status: "stored", artifact: "ar-1", kind: "flow", size: FLOWS.length, sha256: sha(FLOWS), next: expect.stringMatching(/run_flow with artifact ar-1/) });
    expect(world.drive.files.has(`${lease}/ar-1.tar.gz`)).toBe(true);
    expect(world.drive.files.has(`${lease}/up-1.part`)).toBe(false);
  });

  it("asks for the offset it expects, and takes a chunk again after one that failed", async () => {
    const { ours } = await readyAndroid();
    await ours.uploadBegin({ session: A, kind: "flow", name: "flows.tgz", size: FLOWS.length, sha256: sha(FLOWS) });
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-1", offset: 10, data: b64(FLOWS.subarray(10)) }))).toMatch(/0 bytes of up-1 are received: send the chunk at offset 0/);
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(FLOWS.subarray(0, 8)), sha256: sha(FLOWS) }))).toMatch(/chunk's sha256 does not match/);
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: "not base64!" }))).toMatch(/not standard base64/);
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(Buffer.concat([FLOWS, FLOWS])) }))).toMatch(/past the \d+ bytes you declared/);
    expect(await refused(ours.uploadCommit({ session: A, upload: "up-1" }))).toMatch(/0 of \d+ bytes are received/);
    expect(await ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(FLOWS) })).toMatchObject({ status: "complete" });
  });

  it("refuses a file whose SHA-256 is not the declared one, and drops the upload", async () => {
    const { ours, world, lease } = await readyAndroid();
    await ours.uploadBegin({ session: A, kind: "flow", name: "flows.zip", size: FLOWS.length, sha256: sha(Buffer.from("something else")) });
    await ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(FLOWS) });
    expect(await refused(ours.uploadCommit({ session: A, upload: "up-1" }))).toMatch(/sha256 is [0-9a-f]{64} here but you declared/);
    expect(world.drive.files.has(`${lease}/up-1.part`)).toBe(false);
    expect(await refused(ours.uploadCommit({ session: A, upload: "up-1" }))).toMatch(/no upload up-1/);
  });

  it("names what a kind must be called on each platform", async () => {
    const a = await readyAndroid();
    expect(await refused(a.ours.uploadBegin({ session: A, kind: "app", name: "app.zip", size: 10, sha256: sha(APK) }))).toMatch(/app for android must be named \.apk/);
    expect(await refused(a.ours.uploadBegin({ session: A, kind: "flow", name: "flows.rar", size: 10, sha256: sha(APK) }))).toMatch(/\.tar, \.tar\.gz, \.tgz or \.zip/);
    expect(await refused(a.ours.uploadBegin({ session: A, kind: "flow", name: "../flows.zip", size: 10, sha256: sha(APK) }))).toMatch(/plain file name/);
    expect(await refused(a.ours.uploadBegin({ session: A, kind: "flow", name: "flows.zip", size: 10, sha256: "abc" }))).toMatch(/64 hex characters/);
    const i = await readyIos();
    expect(await refused(i.ours.uploadBegin({ session: A, kind: "app", name: "app.apk", size: 10, sha256: sha(APK) }))).toMatch(/app for ios must be named \.zip \(a zipped \.app\) or \.ipa/);
  });

  it("looks inside the archive before it keeps it: a link, a path that climbs out, no flow, no app", async () => {
    const { ours, world, lease } = await readyAndroid();
    const sendBad = (kind: "flow" | "app", name: string, bytes: Buffer) => refused(send(ours, { kind, name, bytes }));
    expect(await sendBad("flow", "f.tar", archive(["a.yaml", "link.yaml"], ["-", "l"]))).toMatch(/holds a link/);
    expect(await sendBad("flow", "f.tar", archive(["../etc/x.yaml"]))).toMatch(/climbs out/);
    expect(await sendBad("flow", "f.tar", archive(["/etc/x.yaml"]))).toMatch(/unsafe name/);
    expect(await sendBad("flow", "f.zip", archive(["readme.md"]))).toMatch(/holds no \.yaml or \.yml file/);
    expect(await sendBad("app", "a.apk", archive(["classes.dex"]))).toMatch(/no AndroidManifest\.xml/);
    expect([...world.drive.files.keys()].filter((k) => k.startsWith(`${lease}/ar-`))).toEqual([]);
    const i = await readyIos();
    expect(await refused(send(i.ours, { kind: "app", name: "a.zip", bytes: archive(["README"]) }))).toMatch(/no \.app folder/);
  });

  it("caps a file, a lease's total, the uploads open at once and the artifacts kept", async () => {
    const small = pool({ artifactMaxBytes: 100, leaseMaxBytes: 150, maxUploads: 2, maxArtifacts: 2 });
    await small.ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(small.world);
    const begin = (size: number) => small.ours.uploadBegin({ session: A, kind: "flow", name: "f.tgz", size, sha256: sha(FLOWS) });
    expect(await refused(begin(101))).toMatch(/over the 0 MiB one upload may be/);
    await begin(80);
    expect(await refused(begin(80))).toMatch(/more than 0 MiB of uploads/);
    await begin(40);
    expect(await refused(begin(1))).toMatch(/2 uploads open/);
  });

  it("drops an upload nobody touched for half an hour, and the lease's folder with it", async () => {
    const { ours, world, raw } = await readyAndroid();
    await ours.uploadBegin({ session: A, kind: "flow", name: "f.tgz", size: 10, sha256: sha(FLOWS) });
    world.clock += 31 * 60_000;
    await raw.tick();
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-1", offset: 0, data: b64(FLOWS) }))).toMatch(/no upload up-1/);
  });

  it("answers another session's, another tenant's and an unknown upload as one that does not exist", async () => {
    const { ours, guest } = await readyAndroid();
    await ours.uploadBegin({ session: A, kind: "flow", name: "f.tgz", size: FLOWS.length, sha256: sha(FLOWS) });
    for (const who of [{ api: ours, session: B }, { api: guest, session: A }]) {
      expect(await refused(who.api.uploadChunk({ session: who.session, upload: "up-1", offset: 0, data: b64(FLOWS) }))).toMatch(/no upload up-1 on your leases/);
    }
    expect(await refused(ours.uploadChunk({ session: A, upload: "up-9", offset: 0, data: b64(FLOWS) }))).toMatch(/no upload up-9 on your leases/);
  });

  it("needs a lease on an Android or iOS phone, and a name when the session holds both", async () => {
    const p = pool();
    expect(await refused(p.ours.uploadBegin({ session: A, kind: "flow", name: "f.tgz", size: 10, sha256: sha(FLOWS) }))).toMatch(/holds no Android or iOS lease: acquire one first/);
    await p.ours.acquire({ want: android, session: A, purpose: "x" });
    await p.ours.acquire({ want: ios, session: A, purpose: "x" });
    expect(await refused(p.ours.uploadBegin({ session: A, kind: "flow", name: "f.tgz", size: 10, sha256: sha(FLOWS) }))).toMatch(/holds ls-\d+ \(android\) and ls-\d+ \(ios\): name one with lease or want/);
    expect(await p.ours.uploadBegin({ session: A, want: "ios", kind: "flow", name: "f.tgz", size: 10, sha256: sha(FLOWS) })).toMatchObject({ status: "open" });
    expect(await refused(p.ours.uploadBegin({ session: B, lease: "ls-1", kind: "flow", name: "f.tgz", size: 10, sha256: sha(FLOWS) }))).toMatch(/belongs to another session/);
  });
});

describe("install_app", () => {
  it("streams an .apk to the slot through its door, and refuses an artifact that is not an app", async () => {
    const { ours, world, lease } = await readyAndroid();
    const apk = await send(ours, { kind: "app", name: "app-debug.apk", bytes: APK });
    const flows = await send(ours, { kind: "flow", name: "flows.tar", bytes: FLOWS });
    expect(await ours.installApp({ session: A, artifact: apk, grantPermissions: true })).toMatchObject({ status: "installed", lease, platform: "android", artifact: apk, result: "Success" });
    expect(world.drive.installs).toEqual([`door 16000 /files/${lease}/${apk}.apk ${APK.length} -g`]);
    expect(await refused(ours.installApp({ session: A, artifact: flows, grantPermissions: false }))).toMatch(/is a flow folder/);
    expect(await refused(ours.installApp({ session: A, artifact: "ar-9", grantPermissions: false }))).toMatch(/no artifact ar-9 on lease/);
  });

  it("says what the package manager said when it refuses", async () => {
    const { ours, world } = await readyAndroid();
    const apk = await send(ours, { kind: "app", name: "app.apk", bytes: APK });
    world.drive.installResult = "fail";
    expect(await refused(ours.installApp({ session: A, artifact: apk, grantPermissions: false }))).toMatch(/INSTALL_FAILED_OLDER_SDK/);
  });

  it("goes through the adb server for a device that has no door", async () => {
    const world = makeWorld();
    const ours = as(rawBrokerFor(world, CATALOG), DEFAULT_TENANT);
    await ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(world);
    await ours.acquire({ want: android, session: A, purpose: "flows" });
    const apk = await send(ours, { kind: "app", name: "app.apk", bytes: APK });
    await ours.installApp({ session: A, artifact: apk, grantPermissions: false });
    expect(world.drive.installs[0]).toMatch(/^adb 5037\/emulator-5554 /);
  });

  it("refuses while the device boots, while a person has it, and for a lease that is not the caller's", async () => {
    const p = pool();
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    const apk = await send(p.ours, { kind: "app", name: "app.apk", bytes: APK });
    expect(await refused(p.ours.installApp({ session: A, artifact: apk, grantPermissions: false }))).toMatch(/still booting/);
    bootAll(p.world);
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    await p.ours.pause({ session: A, note: "the owner signs in" });
    expect(await refused(p.ours.installApp({ session: A, artifact: apk, grantPermissions: false }))).toMatch(/paused for a person \(the owner signs in\)/);
    await p.ours.resume({ session: A });
    expect(await p.ours.installApp({ session: A, artifact: apk, grantPermissions: false })).toMatchObject({ status: "installed" });
    expect(await refused(p.ours.installApp({ session: B, artifact: apk, grantPermissions: false }))).toMatch(/holds no Android or iOS lease/);
    expect(await refused(p.guest.installApp({ session: A, lease: "ls-1", artifact: apk, grantPermissions: false }))).toMatch(/no lease ls-1/);
  });

  it("refuses a guest's slot, whose adb the broker cannot reach, and a lease on another platform's artifact", async () => {
    const world = makeWorld(POOL_SLOTS);
    const raw = rawBrokerFor(world, POOL);
    const guest = as(raw, GUEST);
    await guest.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(world);
    await guest.acquire({ want: android, session: A, purpose: "flows" });
    const apk = await send(guest, { kind: "app", name: "app.apk", bytes: APK });
    expect(await refused(guest.installApp({ session: A, artifact: apk, grantPermissions: false }))).toMatch(/cannot reach acmephone/);
  });

  it("copies the zipped .app to the Mac, boots the simulator and installs it, and says the bundle id", async () => {
    const { ours, world, lease } = await readyIos();
    const app = await send(ours, { kind: "app", name: "MyApp.zip", bytes: APP_ZIP });
    const udid = "11111111-2222-4333-8444-555555555555";
    expect(await ours.installApp({ session: A, artifact: app, grantPermissions: false })).toMatchObject({ status: "installed", platform: "ios", bundle_id: "com.example.app" });
    expect(world.drive.copies).toEqual([`to runner@mac-1.example.com:.devices-broker/${lease}/${app}.zip <- /files/${lease}/${app}.zip`]);
    expect(world.drive.remote[0]).toBe(`mkdir -p .devices-broker/${lease} && { (xcrun simctl boot ${udid} 2>/dev/null || true); xcrun simctl bootstatus ${udid} -b >/dev/null; }`);
    expect(world.drive.remote[1]).toContain(`xcrun simctl install ${udid} "$APP"`);
    expect(world.drive.remote[1]).toContain(`unzip -q -o ${app}.zip -d app`);
  });

  it("says what simctl said when the install fails, and when the archive holds no app", async () => {
    const { ours, world } = await readyIos();
    const app = await send(ours, { kind: "app", name: "MyApp.zip", bytes: APP_ZIP });
    world.drive.macFails = { when: "simctl install", code: 3, output: "no .app in the archive" };
    expect(await refused(ours.installApp({ session: A, artifact: app, grantPermissions: false }))).toMatch(/simctl install failed \(exit 3\): no \.app in the archive/);
  });
});

describe("run_flow on an Android slot", () => {
  const run = async (p: Awaited<ReturnType<typeof readyAndroid>>, extra: Record<string, unknown> = {}) => {
    const flows = await send(p.ours, { kind: "flow", name: "flows.tar.gz", bytes: FLOWS });
    return p.ours.runFlow({ session: A, artifact: flows, path: ".maestro/login.yaml", env: {}, timeoutSeconds: 120, ...extra });
  };

  it("runs Maestro against the slot's door in the unpacked folder, and answers passed with the log, the log file and the final screen", async () => {
    const p = await readyAndroid();
    const answer = await run(p, { env: { USER_NAME: "ana", PASSWORD: "it's a secret" } });
    expect(answer).toMatchObject({ status: "passed", passed: true, platform: "android", artifact: "ar-1", path: ".maestro/login.yaml", run: 1, exit_code: 0, log_file: `/outbox/${p.lease}-run-1-rand.log`, screenshot_file: `/outbox/${p.lease}-run-1-rand-final.png` });
    expect((answer as { log_tail: string }).log_tail).toMatch(/Tap on "Sign in"\.\.\. COMPLETED/);
    const [maestro] = p.world.drive.maestro;
    expect(maestro?.argv).toEqual(["maestro", "--host", "127.0.0.1", "--port", "16000", "--platform", "android", "--driver-host-port", "40001", "test", "--test-output-dir", `/files/${p.lease}/run-1/out/test`, "--debug-output", `/files/${p.lease}/run-1/out/debug`, "-e", "USER_NAME=ana", "-e", "PASSWORD=it's a secret", ".maestro/login.yaml"]);
    expect(maestro?.cwd).toBe(`/files/${p.lease}/run-1`);
    expect(maestro?.files).toContain(".maestro/login.yaml");
    expect(maestro?.env).toMatchObject({ MAESTRO_CLI_NO_ANALYTICS: "true", MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: "true" });
    // Not the broker's whole environment: its settings are not a flow's to read.
    expect(maestro?.inherit).toContain("PATH");
    expect(maestro?.inherit).not.toContain("DEVICES_CATALOG_FILE");
    expect(p.world.drive.outbox.get(`${p.lease}-run-1-rand-final.png`)).toEqual(PNG_BYTES);
    expect(p.world.drive.outbox.get(`${p.lease}-run-1-rand.log`)?.toString()).toMatch(/Launch app/);
    // The unpacked folder is gone once the run ends.
    expect(p.world.drive.processes).toContain(`remove ${p.lease}/run-1`);
  });

  it("fails a run Maestro exited 0 for after printing a FAILED step, as the wrappers judge it, and still takes the screen", async () => {
    const p = await readyAndroid();
    p.world.drive.maestroResult = { code: 0, output: 'Tap on "Pay"... COMPLETED\n\u001b[31mAssert that "Paid" is visible... FAILED\u001b[0m\n' };
    expect(await run(p)).toMatchObject({ status: "failed", passed: false, exit_code: 0, reasons: ["Maestro exited 0 but printed a FAILED step"], screenshot_file: expect.stringMatching(/final\.png$/) });
  });

  it("fails a non-zero exit, and a run that found no flow", async () => {
    const p = await readyAndroid();
    p.world.drive.maestroResult = { code: 1, output: "Flow path does not exist: x.yaml\n" };
    expect(await run(p)).toMatchObject({ passed: false, reasons: ["Maestro exited 1", "Maestro ran no flow (a missing flow path, or a folder with no flow)"] });
    p.world.drive.maestroResult = { code: 0, output: "No flows found\n" };
    expect(await run(p)).toMatchObject({ passed: false, reasons: [expect.stringMatching(/ran no flow/)] });
  });

  it("shows only the end of a long log, and the whole of it in the outbox", async () => {
    const p = await readyAndroid();
    p.world.drive.maestroResult = { code: 0, output: `${"step... COMPLETED\n".repeat(2000)}last step... COMPLETED\n` };
    const answer = (await run(p)) as { log_tail: string; passed: boolean };
    expect(answer.passed).toBe(true);
    expect(answer.log_tail.length).toBeLessThan(8_400);
    expect(answer.log_tail).toMatch(/^\.\.\. \(earlier output cut\)/);
    expect(answer.log_tail).toMatch(/last step\.\.\. COMPLETED\n$/);
    expect(p.world.drive.outbox.get(`${p.lease}-run-1-rand.log`)?.length).toBeGreaterThan(30_000);
  });

  it("keeps working when the screen cannot be taken, and says so", async () => {
    const p = await readyAndroid();
    p.world.drive.screenFails = true;
    expect(await run(p)).toMatchObject({ status: "passed", screenshot_note: expect.stringMatching(/^no screenshot: .*did not answer with a PNG/) });
  });

  it("refuses a path that is not in the archive, naming what is, and a path or env that is not allowed", async () => {
    const p = await readyAndroid();
    const flows = await send(p.ours, { kind: "flow", name: "flows.tar.gz", bytes: FLOWS });
    const call = (extra: Record<string, unknown>) => p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60, ...extra });
    expect(await refused(call({ path: "missing.yaml" }))).toMatch(/missing\.yaml is not in ar-1; the archive starts with \.maestro\//);
    expect(await refused(call({ path: "../x.yaml" }))).toMatch(/may not start with \/ or climb out/);
    expect(await refused(call({ path: "/etc/passwd" }))).toMatch(/relative path inside the flow folder/);
    expect(await refused(call({ path: "a;b" }))).toMatch(/relative path/);
    expect(await refused(call({ env: { "bad-name": "x" } }))).toMatch(/env name "bad-name"/);
    expect(await refused(call({ timeoutSeconds: 5 }))).toMatch(/timeout_seconds is 10 to 700/);
    expect(await refused(call({ timeoutSeconds: 701 }))).toMatch(/timeout_seconds is 10 to 700/);
    expect(p.world.drive.maestro).toEqual([]);
  });

  it("runs the whole folder when no path is given", async () => {
    const p = await readyAndroid();
    await run(p, { path: "." });
    expect(p.world.drive.maestro[0]?.argv.at(-1)).toBe(".");
  });

  it("refuses an app, another platform's flows, and a second run on the lease while one is running", async () => {
    const p = await readyAndroid();
    const apk = await send(p.ours, { kind: "app", name: "a.apk", bytes: APK });
    expect(await refused(p.ours.runFlow({ session: A, artifact: apk, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/is an app; run_flow takes a flow folder/);
    const flows = await send(p.ours, { kind: "flow", name: "flows.tar", bytes: FLOWS });
    let release: () => void = () => undefined;
    p.world.drive.maestroGate = new Promise<void>((r) => (release = r));
    const first = p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 });
    await settled();
    expect(await refused(p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/already running on ls-1/);
    release();
    expect(await first).toMatchObject({ status: "passed" });
  });

  it("cancels the run when its lease is released, and says so", async () => {
    const p = await readyAndroid();
    const flows = await send(p.ours, { kind: "flow", name: "flows.tar", bytes: FLOWS });
    p.world.drive.maestroGate = new Promise<void>(() => undefined);
    const running = p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 600 });
    await settled();
    await p.ours.release({ session: A, state: "clean" });
    expect(await running).toMatchObject({ status: "failed", passed: false, reasons: [expect.stringMatching(/^cancelled/)], screenshot_note: "no screenshot: the run was cancelled" });
    expect(await refused(p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/holds no Android or iOS lease/);
  });

  it("cancels the run when the caller cancels the call", async () => {
    const p = await readyAndroid();
    const flows = await send(p.ours, { kind: "flow", name: "flows.tar", bytes: FLOWS });
    p.world.drive.maestroGate = new Promise<void>(() => undefined);
    const controller = new AbortController();
    const running = inCall({ signal: controller.signal }, () => p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 600 }));
    await settled();
    controller.abort();
    expect(await running).toMatchObject({ passed: false, reasons: [expect.stringMatching(/^cancelled/)] });
  });

  it("runs at most as many flows at once as the broker is set to", async () => {
    const one = pool({ flowMaxConcurrent: 1 });
    await one.ours.acquire({ want: android, session: A, purpose: "a" });
    await one.ours.acquire({ want: android, session: B, purpose: "b" });
    bootAll(one.world);
    await one.ours.acquire({ want: android, session: A, purpose: "a" });
    await one.ours.acquire({ want: android, session: B, purpose: "b" });
    const a = await send(one.ours, { kind: "flow", name: "f.tar", bytes: FLOWS, session: A });
    const b = await send(one.ours, { kind: "flow", name: "f.tar", bytes: FLOWS, session: B });
    one.world.drive.maestroGate = new Promise<void>(() => undefined);
    void one.ours.runFlow({ session: A, artifact: a, path: ".", env: {}, timeoutSeconds: 60 });
    await settled();
    expect(await refused(one.ours.runFlow({ session: B, artifact: b, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/runs 1 flows at once/);
    await one.ours.release({ session: A, state: "clean" });
  });

  it("refuses a device behind a shared adb server, which Maestro cannot be pointed at, but still screenshots it", async () => {
    const world = makeWorld();
    const ours = as(rawBrokerFor(world, CATALOG), DEFAULT_TENANT);
    await ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(world);
    await ours.acquire({ want: android, session: A, purpose: "flows" });
    const flows = await send(ours, { kind: "flow", name: "f.tar", bytes: FLOWS });
    expect(await refused(ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/shared adb server, and Maestro needs the device's adbd itself/);
    expect(await ours.screenshot({ session: A })).toMatchObject({ status: "taken" });
  });
});

describe("run_flow on an iOS simulator", () => {
  const udid = "11111111-2222-4333-8444-555555555555";

  it("unpacks the flows in a folder of the lease on the Mac, runs Maestro there against the simulator, and brings back the final screen", async () => {
    const { ours, world, lease } = await readyIos();
    const flows = await send(ours, { kind: "flow", name: "flows.tgz", bytes: FLOWS });
    const answer = await ours.runFlow({ session: A, artifact: flows, path: ".maestro/login.yaml", env: { LOGIN: "o'neil" }, timeoutSeconds: 300 });
    expect(answer).toMatchObject({ status: "passed", platform: "ios", run: 1, screenshot_file: `/outbox/${lease}-run-1-rand-final.png` });
    const into = `.devices-broker/${lease}/run-1`;
    expect(world.drive.copies[0]).toBe(`to runner@mac-1.example.com:.devices-broker/${lease}/${flows}.tgz <- /files/${lease}/${flows}.tgz`);
    expect(world.drive.remote).toContain(`tar -xf .devices-broker/${lease}/${flows}.tgz -C ${into} --no-same-owner && chmod -R u+rwX ${into} && { test -e ${into}/'.maestro/login.yaml' || exit 44; }`);
    expect(world.drive.remote).toContain(`cd ${into} && MAESTRO_CLI_NO_ANALYTICS=true MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true maestro --device ${udid} test -e 'LOGIN=o'\\''neil' "$PWD"/'.maestro/login.yaml'`);
    expect(world.drive.copies.some((c) => c.startsWith("from "))).toBe(true);
    await settled();
    expect(world.drive.remote).toContain(`chmod -R u+rwX ${into} 2>/dev/null || true; rm -rf ${into}`);
  });

  it("judges an iOS run that completed no step as failed, since its driver may not have started", async () => {
    const { ours, world } = await readyIos();
    const flows = await send(ours, { kind: "flow", name: "flows.zip", bytes: FLOWS });
    world.drive.macMaestro = { code: 0, output: "iOS driver not ready in time\n" };
    expect(await ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 })).toMatchObject({ passed: false, reasons: [expect.stringMatching(/completed no step/)] });
    expect(world.drive.remote.some((c) => c.includes("unzip -q -o"))).toBe(true);
  });

  it("refuses a path the archive does not hold, from the Mac's own answer", async () => {
    const { ours } = await readyIos();
    const flows = await send(ours, { kind: "flow", name: "flows.tgz", bytes: FLOWS });
    expect(await refused(ours.runFlow({ session: A, artifact: flows, path: "missing.yaml", env: {}, timeoutSeconds: 60 }))).toMatch(/missing\.yaml is not in ar-1/);
  });

  it("stops Maestro on the Mac and cleans its folder when the lease ends mid-run", async () => {
    const { ours, world, lease } = await readyIos();
    const flows = await send(ours, { kind: "flow", name: "flows.tgz", bytes: FLOWS });
    world.drive.macMaestroGate = new Promise<void>(() => undefined);
    const running = ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 600 });
    await settled();
    await ours.release({ session: A, state: "clean" });
    expect(await running).toMatchObject({ passed: false, reasons: [expect.stringMatching(/^cancelled/)] });
    await settled();
    expect(world.drive.remote).toContain(`pkill -f '[.]devices-broker/${lease}/run-1([/ ]|$)' || true`);
    expect(world.drive.remote.some((c) => c === `pkill -f '[.]devices-broker/${lease}([/ ]|$)' || true; chmod -R u+rwX .devices-broker/${lease} 2>/dev/null || true; rm -rf .devices-broker/${lease}`)).toBe(true);
  });
});

describe("what an archive may unpack to, and how it is unpacked", () => {
  it("refuses at commit an archive that unpacks to more than the broker lets a lease unpack, however small it is packed", async () => {
    const p = pool({ unpackedMaxBytes: 1000 });
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(p.world);
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    const bomb = Buffer.from(JSON.stringify({ names: ["a.yaml", "zeros"], sizes: [10, 4_294_967_296] }));
    expect(await refused(send(p.ours, { kind: "flow", name: "bomb.tgz", bytes: bomb }))).toMatch(/unpacks to 4097 MiB, over the 0 MiB a lease may unpack \(DEVICES_UNPACKED_MAX_MB\)/);
    const zip = Buffer.from(JSON.stringify({ names: ["a.yaml", "zeros"], sizes: [10, 4_294_967_296] }));
    expect(await refused(send(p.ours, { kind: "flow", name: "bomb.zip", bytes: zip }))).toMatch(/unpacks to/);
    expect([...p.world.drive.files.keys()].filter((k) => k.includes("/ar-"))).toEqual([]);
    expect(await send(p.ours, { kind: "flow", name: "ok.tgz", bytes: Buffer.from(JSON.stringify({ names: ["a.yaml"], sizes: [900] })) })).toMatch(/^ar-/);
  });

  it("unpacks on the broker without the archive's owner and modes, and makes the tree writable after", async () => {
    const p = await readyAndroid();
    const flows = await send(p.ours, { kind: "flow", name: "flows.tgz", bytes: FLOWS });
    await p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 });
    expect(p.world.drive.processes).toContain(`tar -xf /files/${p.lease}/${flows}.tgz -C /files/${p.lease}/run-1 --no-same-owner --no-same-permissions`);
    expect(p.world.drive.processes).toContain(`chmod -R u+rwX /files/${p.lease}/run-1`);
    const zipped = await send(p.ours, { kind: "flow", name: "flows.zip", bytes: FLOWS });
    await p.ours.runFlow({ session: A, artifact: zipped, path: ".", env: {}, timeoutSeconds: 60 });
    expect(p.world.drive.processes).toContain(`unzip -q -o /files/${p.lease}/${zipped}.zip -d /files/${p.lease}/run-2`);
  });

  it("on the Mac, an unpack that fails is a format error, not a path that is missing, and a missing path is told apart", async () => {
    const { ours, world } = await readyIos();
    const zipped = await send(ours, { kind: "flow", name: "flows.zip", bytes: FLOWS });
    world.drive.macFails = { when: "unzip -q -o", code: 3, output: "End-of-central-directory signature not found" };
    expect(await refused(ours.runFlow({ session: A, artifact: zipped, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/could not unpack ar-1 on the Mac \(exit 3, a damaged or unfamiliar zip format\): End-of-central-directory/);
    world.drive.macFails = undefined;
    expect(await refused(ours.runFlow({ session: A, artifact: zipped, path: "missing.yaml", env: {}, timeoutSeconds: 60 }))).toMatch(/missing\.yaml is not in ar-1/);
    expect(world.drive.remote.some((c) => c.includes("unzip -q -o") && c.includes("|| test $? -le 1"))).toBe(true);
  });

  it("refuses to run an archive on the Mac that is over the unpack cap, checked again where it is unpacked", async () => {
    const p = await readyIos({ unpackedMaxBytes: 1_000_000 });
    const big = await send(p.ours, { kind: "flow", name: "f.tgz", bytes: Buffer.from(JSON.stringify({ names: ["a.yaml"], sizes: [900_000] })) });
    p.world.drive.limits = { ...p.world.drive.limits, unpackedMaxBytes: 1000 };
    expect(await refused(p.ours.runFlow({ session: A, artifact: big, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/unpacks to/);
    expect(p.world.drive.copies).toEqual([]);
  });
});

describe("a call stays inside the time the server gives it", () => {
  it("cuts the run to what is left of the call after setup and the final screen, and says so", async () => {
    const p = pool({ callBudgetMs: 100_000 });
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(p.world);
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    const flows = await send(p.ours, { kind: "flow", name: "f.tgz", bytes: FLOWS });
    const answer = await p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 90 });
    expect(answer).toMatchObject({ status: "passed", timeout_note: expect.stringMatching(/timeout_seconds 90 was cut to 30 s: .* the 100 s a call may last/) });
  });

  it("refuses a run when the call has no time left for it, instead of starting one the server would end", async () => {
    const p = pool({ callBudgetMs: 75_000 });
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(p.world);
    await p.ours.acquire({ want: android, session: A, purpose: "flows" });
    const flows = await send(p.ours, { kind: "flow", name: "f.tgz", bytes: FLOWS });
    expect(await refused(p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/no time left to run the flow/);
    expect(p.world.drive.maestro).toEqual([]);
  });

  it("gives the copy to the Mac and the setup the call's time, not a bound of their own", async () => {
    const p = await readyIos({ callBudgetMs: 300_000 });
    const flows = await send(p.ours, { kind: "flow", name: "f.tgz", bytes: FLOWS });
    expect(await p.ours.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 600 })).toMatchObject({ timeout_note: expect.stringMatching(/cut to/) });
  });
});

describe("who may run a flow", () => {
  it("refuses a guest tenant: a flow runs in the broker's own account", async () => {
    const world = makeWorld(POOL_SLOTS);
    const guest = as(rawBrokerFor(world, POOL), GUEST);
    await guest.acquire({ want: android, session: A, purpose: "flows" });
    bootAll(world);
    await guest.acquire({ want: android, session: A, purpose: "flows" });
    const flows = await send(guest, { kind: "flow", name: "f.tgz", bytes: FLOWS });
    expect(await refused(guest.runFlow({ session: A, artifact: flows, path: ".", env: {}, timeoutSeconds: 60 }))).toMatch(/not offered to guests: a flow runs in the broker's own account/);
    expect(world.drive.maestro).toEqual([]);
  });
});

describe("screenshot", () => {
  it("takes the screen through the slot's door and links the PNG from the outbox", async () => {
    const { ours, world, lease } = await readyAndroid();
    expect(await ours.screenshot({ session: A })).toMatchObject({ status: "taken", lease, platform: "android", file: `/outbox/${lease}-screenshot-1-rand.png`, size: PNG_BYTES.length, sha256: sha(PNG_BYTES) });
    expect(world.drive.outbox.get(`${lease}-screenshot-1-rand.png`)).toEqual(PNG_BYTES);
  });

  it("takes an iOS simulator's through simctl on the Mac and copies it back", async () => {
    const { ours, world, lease } = await readyIos();
    expect(await ours.screenshot({ session: A })).toMatchObject({ status: "taken", platform: "ios" });
    expect(world.drive.remote[0]).toContain(`xcrun simctl io 11111111-2222-4333-8444-555555555555 screenshot --type=png .devices-broker/${lease}/shot-s1.png`);
    expect(world.drive.copies[0]).toBe(`from runner@mac-1.example.com:.devices-broker/${lease}/shot-s1.png -> /files/${lease}/shot-s1.png`);
  });

  it("says a failed capture as a host failure", async () => {
    const { ours, world } = await readyAndroid();
    world.drive.screenFails = true;
    expect(await refused(ours.screenshot({ session: A }))).toMatch(/did not answer with a PNG/);
  });
});

describe("when a lease ends", () => {
  const files = (world: World, lease: string): string[] => [...world.drive.files.keys()].filter((k) => k.startsWith(`${lease}/`));

  it("deletes what it uploaded on release, here and on the Mac", async () => {
    const { ours, world, lease } = await readyIos();
    const app = await send(ours, { kind: "app", name: "MyApp.zip", bytes: APP_ZIP });
    await ours.installApp({ session: A, artifact: app, grantPermissions: false });
    expect(files(world, lease).length).toBeGreaterThan(0);
    await ours.release({ session: A, state: "clean" });
    await settled();
    expect(files(world, lease)).toEqual([]);
    expect(world.drive.remote.at(-1)).toBe(`pkill -f '[.]devices-broker/${lease}([/ ]|$)' || true; chmod -R u+rwX .devices-broker/${lease} 2>/dev/null || true; rm -rf .devices-broker/${lease}`);
    expect(await refused(ours.installApp({ session: A, lease, artifact: app, grantPermissions: false }))).toMatch(/no lease/);
  });

  it("logs a cleanup that fails instead of swallowing it, and the sweep tries again", async () => {
    const { ours, world, raw, lease } = await readyAndroid();
    await send(ours, { kind: "flow", name: "f.tar", bytes: FLOWS });
    world.drive.removeFails = "EACCES: permission denied";
    await ours.release({ session: A, state: "clean" });
    await settled();
    expect(world.drive.logs.some((l) => l.includes(`deleting the files of ${lease}`) && l.includes("EACCES"))).toBe(true);
    world.drive.logs.length = 0;
    await raw.tick();
    expect(world.drive.logs.some((l) => l.includes(`sweeping the files of ${lease}`))).toBe(true);
    world.drive.removeFails = undefined;
    await raw.tick();
    expect(files(world, lease)).toEqual([]);
  });

  it("deletes it when the lease runs out unreleased", async () => {
    const { ours, world, raw, lease } = await readyAndroid();
    await send(ours, { kind: "flow", name: "f.tar", bytes: FLOWS });
    await ours.uploadBegin({ session: A, kind: "flow", name: "g.tar", size: 5, sha256: sha(FLOWS) });
    world.clock += 21 * 60_000;
    await raw.tick();
    await settled();
    expect(files(world, lease)).toEqual([]);
  });

  it("deletes what a restart left on disk for a lease nobody holds, and keeps a live lease's", async () => {
    const { ours, world, raw, lease } = await readyAndroid();
    await send(ours, { kind: "flow", name: "f.tar", bytes: FLOWS });
    world.drive.files.set("ls-77/ar-9.tgz", FLOWS);
    await raw.tick();
    expect(files(world, "ls-77")).toEqual([]);
    expect(files(world, lease)).toHaveLength(1);
  });

  it("cleans each Mac's folder of dead leases once an hour, keeping the live ones", async () => {
    const { world, raw, ours } = await readyIos();
    await raw.tick();
    const sweep = world.drive.remote.filter((c) => c.startsWith("cd .devices-broker"));
    expect(sweep).toHaveLength(1);
    expect(sweep[0]).toContain("grep -vxE 'ls-1'");
    await raw.tick();
    expect(world.drive.remote.filter((c) => c.startsWith("cd .devices-broker"))).toHaveLength(1);
    world.clock += 61 * 60_000;
    await ours.acquire({ want: ios, session: A, purpose: "flows" });
    await raw.tick();
    expect(world.drive.remote.filter((c) => c.startsWith("cd .devices-broker"))).toHaveLength(2);
  });
});
