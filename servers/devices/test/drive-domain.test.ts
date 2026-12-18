import { describe, expect, it } from "vitest";

import { DEFAULT_LIMITS, androidAccess, androidMaestroArgs, archiveProblem, envProblem, flowPathProblem, formatOf, holdsApp, holdsFlow, judge, limitsFrom, killPattern, listingNames, plain, tailOf, tarListing, unpackedProblem, zipListing } from "../src/domain/drive.js";
import { DEFAULT_TENANT, type Device } from "../src/domain/catalog.js";

const device = (extra: Partial<Device>): Device => ({ id: "d", platform: "android", host: "h", profile: "p", mode: "spawn", maestro: true, tenant: DEFAULT_TENANT, ...extra });

describe("what an upload is called", () => {
  it("reads how a flow folder or an app is packed from its extension, per platform", () => {
    expect(formatOf("flow", "android", "flows.tar.gz")).toEqual({ format: "tar", ext: "tar.gz" });
    expect(formatOf("flow", "ios", "Flows.TGZ")).toEqual({ format: "tar", ext: "tgz" });
    expect(formatOf("flow", "ios", "flows.zip")).toEqual({ format: "zip", ext: "zip" });
    expect(formatOf("flow", "ios", "flows.rar")).toBeUndefined();
    expect(formatOf("app", "android", "a.apk")).toEqual({ format: "apk", ext: "apk" });
    expect(formatOf("app", "android", "a.zip")).toBeUndefined();
    expect(formatOf("app", "ios", "a.ipa")).toEqual({ format: "zip", ext: "ipa" });
    expect(formatOf("app", "ios", "a.apk")).toBeUndefined();
  });

  it("accepts a relative path inside the folder and refuses the rest", () => {
    for (const ok of [".", ".maestro/login.yaml", "flows/a b.yaml"]) expect(flowPathProblem(ok)).toBeUndefined();
    for (const bad of ["/etc", "../x", "a/../../x", "a;b", "$(x)", "a\nb", "-flag", ""]) expect(flowPathProblem(bad)).toBeDefined();
  });

  it("accepts env names a shell takes and values of a sane size", () => {
    expect(envProblem({ A_1: "x", _b: "y".repeat(2000) })).toBeUndefined();
    expect(envProblem({ "1a": "x" })).toMatch(/env name "1a"/);
    expect(envProblem({ a: "x\0" })).toMatch(/NUL/);
    expect(envProblem(Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`K${i}`, "v"])))).toMatch(/at most 40/);
  });
});

describe("what an archive may hold", () => {
  const ok = ["a/", "a/b.yaml"];
  it("takes files and folders, and refuses links, devices, absolute paths, .. and a listing it cannot line up", () => {
    expect(archiveProblem(ok, ["d", "-"])).toBeUndefined();
    expect(archiveProblem([], [])).toMatch(/empty/);
    expect(archiveProblem(["a", "b"], ["-", "l"])).toMatch(/holds a link/);
    expect(archiveProblem(["a", "b"], ["-", "h"])).toMatch(/holds a link/);
    expect(archiveProblem(["a", "b"], ["-", "c"])).toMatch(/neither a file nor a folder/);
    expect(archiveProblem(["/a"], ["-"])).toMatch(/unsafe name/);
    expect(archiveProblem(["a/../../b"], ["-"])).toMatch(/climbs out/);
    expect(archiveProblem(["a\u0007"], ["-"])).toMatch(/unsafe name/);
    expect(archiveProblem(["a", "b\nc"], ["-"])).toMatch(/newline/);
  });

  it("reads names, kinds and sizes from a tar listing, and drops a row it cannot read so the counts disagree", () => {
    expect(listingNames("a/\na/b.yaml\n")).toEqual(["a/", "a/b.yaml"]);
    const verbose = "drwxr-xr-x 0/0 0 2026-12-18 10:00 a/\n-rw-r--r-- 1000/1000 3141 2026-12-18 10:00:05 a/b.yaml\nlrwxrwxrwx 0/0 0 2026-12-18 10:00 l -> a\n";
    expect(tarListing("a/\na/b.yaml\nl\n", verbose)).toEqual({ names: ["a/", "a/b.yaml", "l"], types: ["d", "-", "l"], sizes: [0, 3141, 0] });
    const odd = tarListing("a\nb\n", "-rw-r--r-- 0/0 1,2 2026-12-18 10:00 a\n");
    expect([odd.names.length, odd.types.length]).toEqual([2, 0]);
  });

  it("reads a zip's entries from unzip -Z, a Windows zip's FAT permissions included, and refuses what its own count contradicts", () => {
    const unix = "Archive:  x.zip\ndrwxr-xr-x  3.0 unx        0 bx stor 26-Dec-18 10:00 a/\n-rw-r--r--  3.0 unx     4096 tx defN 26-Dec-18 10:00 a/b c.yaml\n2 files, 4096 bytes uncompressed, 80 bytes compressed:  98%\n";
    expect(zipListing(unix)).toEqual({ names: ["a/", "a/b c.yaml"], types: ["d", "-"], sizes: [0, 4096] });
    const windows = "Archive:  w.zip\ndrwx---     2.0 fat        0 bx stor 26-Dec-18 10:00 .maestro/\n-rw-a--     2.0 fat      120 tx defN 26-Dec-18 10:00 .maestro/login.yaml\n2 files, 120 bytes uncompressed, 90 bytes compressed:  25%\n";
    expect(zipListing(windows)).toEqual({ names: [".maestro/", ".maestro/login.yaml"], types: ["d", "-"], sizes: [0, 120] });
    expect(zipListing("-rw-r--r--  3.0 unx 4 tx defN 26-Dec-18 10:00 a\n-rw-r--r--  3.0 unx 4 tx defN 26-Dec-18 10:00 b\nc\n1 file, 8 bytes uncompressed, 8 bytes compressed:  0%\n")).toBeUndefined();
    expect(zipListing("Archive:  x.zip\n")).toBeUndefined();
  });

  it("refuses an archive that unpacks to more than the cap, however small it is packed", () => {
    expect(unpackedProblem([100, 200], 300)).toBeUndefined();
    expect(unpackedProblem([100, 201], 300)).toMatch(/over the 0 MiB a lease may unpack/);
    expect(unpackedProblem([4 * 1024 ** 3], 2048 * 1024 ** 2)).toMatch(/unpacks to 4096 MiB, over the 2048 MiB/);
  });

  it("treats a backslash as a separator in an entry's name, as a Windows zip may use it", () => {
    expect(archiveProblem(["a\\..\\..\\x"], ["-"])).toMatch(/climbs out/);
    expect(archiveProblem(["\\x"], ["-"])).toMatch(/unsafe name/);
    expect(archiveProblem(["C:\\x"], ["-"])).toMatch(/unsafe name/);
    expect(archiveProblem([".maestro\\login.yaml"], ["-"])).toBeUndefined();
  });

  it("knows a flow folder from an iOS app bundle", () => {
    expect(holdsFlow(["a/", "a/b.yml"])).toBe(true);
    expect(holdsFlow(["a/readme.md"])).toBe(false);
    expect(holdsApp(["My.app/", "My.app/Info.plist"])).toBe(true);
    expect(holdsApp(["Payload/My.app/Info.plist"])).toBe(true);
    expect(holdsApp(["x/My.app/Info.plist"])).toBe(false);
  });
});

describe("a Maestro run's verdict", () => {
  const base = { platform: "android", exitCode: 0, log: "Tap... COMPLETED\n", timedOut: false, cancelled: false, timeoutSeconds: 60 } as const;

  it("passes a run that exited 0 and printed no failure", () => {
    expect(judge(base)).toEqual({ passed: true, reasons: [] });
  });

  it("fails on the exit code, on a FAILED step even at exit 0, on no flow, on a timeout and on a cancel", () => {
    expect(judge({ ...base, exitCode: 1 }).reasons).toEqual(["Maestro exited 1"]);
    expect(judge({ ...base, log: "Assert... FAILED\n" }).reasons).toEqual(["Maestro exited 0 but printed a FAILED step"]);
    expect(judge({ ...base, exitCode: 1, log: "Assert... FAILED\n" }).reasons).toEqual(["Maestro exited 1", "a step printed FAILED"]);
    expect(judge({ ...base, log: "Flow path does not exist: a\n" }).passed).toBe(false);
    expect(judge({ ...base, log: "There were no flows found\n" }).passed).toBe(false);
    expect(judge({ ...base, exitCode: 124, timedOut: true }).reasons).toEqual(["timed out after 60 s"]);
    expect(judge({ ...base, exitCode: 130, cancelled: true }).reasons).toEqual(["cancelled: the lease ended or the call was cancelled"]);
  });

  it("asks an iOS run for a completed step too, since its driver can fail to start with an exit 0", () => {
    expect(judge({ ...base, platform: "ios", log: "iOS driver not ready in time\n" }).reasons).toEqual([expect.stringMatching(/completed no step/)]);
    expect(judge({ ...base, platform: "ios", log: "Flow login [Passed]\n" }).passed).toBe(true);
    expect(judge({ ...base, platform: "android", log: "no steps at all\n" }).passed).toBe(true);
  });

  it("reads the log without the terminal's colours", () => {
    expect(plain("\u001b[1;31mTap\u001b[0m... FAILED\r\n")).toBe("Tap... FAILED\n");
    expect(judge({ ...base, log: "\u001b[31mTap... FAILED\u001b[0m\n" }).passed).toBe(false);
  });

  it("keeps the end of a long log from the start of a line, and says it cut", () => {
    const log = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const tail = tailOf(log, 500);
    expect(tail.startsWith("... (earlier output cut)\nline ")).toBe(true);
    expect(tail.endsWith("line 999")).toBe(true);
    expect(tailOf("short", 500)).toBe("short");
  });
});

describe("how Maestro is pointed at an Android device", () => {
  it("dials the adbd directly on a port of its own, with each env entry as -e", () => {
    expect(androidMaestroArgs({ host: "127.0.0.1", port: 16000, driverPort: 40001, env: { A: "1" }, target: "f.yaml", outputDir: "/run/out" })).toEqual([
      "--host", "127.0.0.1", "--port", "16000", "--platform", "android", "--driver-host-port", "40001", "test",
      "--test-output-dir", "/run/out/test", "--debug-output", "/run/out/debug", "-e", "A=1", "f.yaml",
    ]);
  });

  it("reaches a slot by its door, a network device by its address, and an emulator on a shared server only through the server", () => {
    expect(androidAccess(device({ probe: { kind: "door", port: 16000 }, adb: { port: 16100, serial: "192.0.2.5:5555" } }))).toEqual({ reach: { kind: "door", host: "127.0.0.1", port: 16000 }, direct: { host: "127.0.0.1", port: 16000 } });
    expect(androidAccess(device({ adb: { port: 5037, serial: "192.0.2.5:5555" } }))).toEqual({ reach: { kind: "server", port: 5037, serial: "192.0.2.5:5555" }, direct: { host: "192.0.2.5", port: 5555 } });
    expect(androidAccess(device({ adb: { port: 5037, serial: "emulator-5554" } }))).toEqual({ reach: { kind: "server", port: 5037, serial: "emulator-5554" } });
    expect(androidAccess(device({ probe: { kind: "unit" }, adb: { port: 1, serial: "127.0.0.1:1" } }))).toBeUndefined();
    // A slot read by its unit whose adbd answers the broker's network: dialled there, for every drive tool.
    expect(androidAccess(device({ probe: { kind: "unit" }, adb: { port: 15038, serial: "192.0.2.9:15581" }, adbd: { host: "192.0.2.9", port: 15581 } }))).toEqual({
      reach: { kind: "door", host: "192.0.2.9", port: 15581 },
      direct: { host: "192.0.2.9", port: 15581 },
    });
  });
});

describe("finding what runs in a folder on the Mac", () => {
  const found = (folder: string, commandLine: string): boolean => new RegExp(killPattern(folder)).test(commandLine);

  it("finds a run of the folder itself and of a flow in it, and never another folder whose name starts the same", () => {
    const run = ".devices-broker/ls-1/run-2";
    expect(found(run, "java -cp x maestro.cli.AppKt --device U test /Users/me/.devices-broker/ls-1/run-2")).toBe(true);
    expect(found(run, "java maestro test -e A=1 /Users/me/.devices-broker/ls-1/run-2/.maestro/login.yaml")).toBe(true);
    expect(found(run, "maestro --device U test /Users/me/.devices-broker/ls-1/run-2 --format junit")).toBe(true);
    expect(found(run, "maestro test /Users/me/.devices-broker/ls-1/run-21/a.yaml")).toBe(false);
    expect(found(run, "maestro test /Users/me/.devices-broker/ls-10/run-2/a.yaml")).toBe(false);
    expect(found(".devices-broker/ls-1", "maestro test /Users/me/.devices-broker/ls-1/run-2")).toBe(true);
    expect(found(".devices-broker/ls-1", "maestro test /Users/me/.devices-broker/ls-10/run-2")).toBe(false);
  });

  it("does not match the remote shell's own command line, which holds the pattern", () => {
    const pattern = killPattern(".devices-broker/ls-1/run-2");
    expect(new RegExp(pattern).test(`zsh -c pkill -f '${pattern}' || true`)).toBe(false);
  });
});

describe("the limits", () => {
  it("are the defaults with nothing set, and read from the environment in the units the README names", () => {
    expect(limitsFrom({})).toEqual(DEFAULT_LIMITS);
    expect(limitsFrom({ DEVICES_UPLOAD_MAX_MB: "64", DEVICES_LEASE_UPLOAD_MAX_MB: "128", DEVICES_CHUNK_MAX_KB: "256", DEVICES_FLOW_MAX_SECONDS: "300", DEVICES_FLOW_MAX_RUNS: "2" })).toMatchObject({
      artifactMaxBytes: 64 * 1024 * 1024,
      leaseMaxBytes: 128 * 1024 * 1024,
      chunkMaxBytes: 256 * 1024,
      flowMaxSeconds: 300,
      flowMaxConcurrent: 2,
    });
  });

  it("read the unpack cap, and take the call's time from the server's own limit", () => {
    expect(limitsFrom({ DEVICES_UNPACKED_MAX_MB: "512" }).unpackedMaxBytes).toBe(512 * 1024 * 1024);
    expect(limitsFrom({}).callBudgetMs).toBe(870_000);
    expect(limitsFrom({ MCP_HTTP_TIMEOUT_MS: "1800000", DEVICES_FLOW_MAX_SECONDS: "1500" })).toMatchObject({ callBudgetMs: 1_770_000, flowMaxSeconds: 1500 });
  });

  it("refuse a flow cap that a call cannot hold with its unpacking and its final screen, naming both settings", () => {
    expect(() => limitsFrom({ DEVICES_FLOW_MAX_SECONDS: "800" })).toThrow(/DEVICES_FLOW_MAX_SECONDS 800 s plus 120 s .* 870 s \(MCP_HTTP_TIMEOUT_MS less 30 s\)/);
    expect(() => limitsFrom({ MCP_HTTP_TIMEOUT_MS: "300000" })).toThrow(/DEVICES_FLOW_MAX_SECONDS 700/);
    expect(limitsFrom({ MCP_HTTP_TIMEOUT_MS: "300000", DEVICES_FLOW_MAX_SECONDS: "100" }).flowMaxSeconds).toBe(100);
    expect(() => limitsFrom({ MCP_HTTP_TIMEOUT_MS: "soon" })).toThrow(/MCP_HTTP_TIMEOUT_MS "soon"/);
  });

  it("refuse a value that is not a whole number in its range, naming the variable", () => {
    expect(() => limitsFrom({ DEVICES_UPLOAD_MAX_MB: "lots" })).toThrow(/DEVICES_UPLOAD_MAX_MB "lots"/);
    expect(() => limitsFrom({ DEVICES_CHUNK_MAX_KB: "4096" })).toThrow(/DEVICES_CHUNK_MAX_KB/);
    expect(() => limitsFrom({ DEVICES_FLOW_MAX_SECONDS: "5" })).toThrow(/DEVICES_FLOW_MAX_SECONDS/);
  });
});
