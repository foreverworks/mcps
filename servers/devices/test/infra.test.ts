import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { makeAdb, parseDevices, parsePackages } from "../src/infra/adb.js";
import { loadCatalog, parseCatalog } from "../src/infra/catalog.js";
import { doorShell, makeDoor, message, readMessages } from "../src/infra/door.js";
import { makeLocal } from "../src/infra/local.js";
import { makeHosts, newestIosRuntime, newestRuntime, parseAndroidProbe, parseEmulatorResults, parseEmulatorStates, parseMacProbe, parsePairs, userApps, watchesOf } from "../src/infra/hosts.js";
import type { Host } from "../src/domain/catalog.js";

describe("probe parsers", () => {
  it("reads an Android host's memory and load", () => {
    expect(parseAndroidProbe("43210000\n@@devices@@\n1.15\n")).toEqual({ memAvailableMiB: 42197, load: 1.15 });
  });

  it("reads each emulator's unit state from the control command's status, and ignores anything else", () => {
    const probe = parseAndroidProbe("43210000\n@@devices@@\n0.5\n@@devices@@\npool1 active\npool2 activating\npool3 inactive\n");
    expect(probe.emulators).toEqual({ pool1: "active", pool2: "activating", pool3: "inactive" });
    expect(parseEmulatorStates("pool1 active\nrm -rf / now\nBad active\n\npool4 failed")).toEqual({ pool1: "active", pool4: "failed" });
  });

  it("reads a failed unit's systemd Result from a third column, and accepts a control command's two columns", () => {
    const status = "bato1 failed timeout\nwin1 failed\npool1 active\npool2 failed oom-kill\nrm -rf /\npool3 failed Bad\n";
    expect(parseEmulatorStates(status)).toEqual({ bato1: "failed", win1: "failed", pool1: "active", pool2: "failed" });
    expect(parseEmulatorResults(status)).toEqual({ bato1: "timeout", pool2: "oom-kill" });
    expect(parseAndroidProbe(`43210000\n@@devices@@\n0.5\n@@devices@@\n${status}`)).toEqual({
      memAvailableMiB: 42197,
      load: 0.5,
      emulators: { bato1: "failed", win1: "failed", pool1: "active", pool2: "failed" },
      results: { bato1: "timeout", pool2: "oom-kill" },
    });
    // Two columns only: states, and no result.
    expect(parseAndroidProbe("43210000\n@@devices@@\n0.5\n@@devices@@\npool1 active\npool4 failed\n")).toEqual({ memAvailableMiB: 42197, load: 0.5, emulators: { pool1: "active", pool4: "failed" }, results: {} });
  });

  it("reads the Mac's power, load, CI and simulators", () => {
    const sims = JSON.stringify({
      devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
          { name: "dev-iphone", udid: "11111111-2222-4333-8444-555555555555", state: "Booted", isAvailable: true },
          { name: "ci-iphone", udid: "66666666-7777-4888-9999-AAAAAAAAAAAA", state: "Shutdown" },
        ],
      },
    });
    const p = parseMacProbe(`Now drawing from 'AC Power'\n@@devices@@\n{ 2.31 2.10 1.98 }\n@@devices@@\nidle\n@@devices@@\nnone\n@@devices@@\n${sims}`);
    expect(p).toMatchObject({ onAc: true, ciBusy: false, load: 2.31, desktop: false });
    expect(p.simulators.map((s) => s.state)).toEqual(["Booted", "Shutdown"]);
    expect(parseMacProbe(`Now drawing from 'Battery Power'\n@@devices@@\n{ 1 1 1 }\n@@devices@@\nbusy\n@@devices@@\ndesktop\n@@devices@@\n{}`)).toMatchObject({ onAc: false, ciBusy: true, desktop: true });
  });

  it("picks the newest available iOS runtime", () => {
    const json = JSON.stringify({
      runtimes: [
        { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-26-5", version: "26.5", platform: "iOS", isAvailable: true },
        { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", version: "27.0", platform: "iOS", isAvailable: true },
        { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-1", version: "27.1", platform: "iOS", isAvailable: false },
        { identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-12-0", version: "12.0", platform: "watchOS", isAvailable: true },
      ],
    });
    expect(newestIosRuntime(json)).toBe("com.apple.CoreSimulator.SimRuntime.iOS-27-0");
  });

  it("picks the newest available watchOS runtime, and reads which watch is paired with which phone", () => {
    const runtimes = JSON.stringify({
      runtimes: [
        { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", version: "27.0", platform: "iOS", isAvailable: true },
        { identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-26-4", version: "26.4", platform: "watchOS", isAvailable: true },
        { identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", version: "27.0", platform: "watchOS", isAvailable: true },
      ],
    });
    expect(newestRuntime(runtimes, "watchOS")).toBe("com.apple.CoreSimulator.SimRuntime.watchOS-27-0");
    // simctl list pairs --json, in the shape a Mac answers it.
    const pairs = parsePairs(
      JSON.stringify({
        pairs: {
          "22222222-0000-4000-8000-000000000000": {
            watch: { name: "Apple Watch Series 12 (46mm)", udid: "22222222-0000-4000-8000-000000000002", state: "Shutdown" },
            phone: { name: "iPhone 17 Pro", udid: "22222222-0000-4000-8000-000000000001", state: "Shutdown" },
            state: "(active, disconnected)",
          },
          broken: { state: "(unpaired)" },
        },
      }),
    );
    expect(pairs).toEqual([{ watch: "22222222-0000-4000-8000-000000000002", phone: "22222222-0000-4000-8000-000000000001" }]);
    expect(watchesOf(pairs, "22222222-0000-4000-8000-000000000001")).toEqual(["22222222-0000-4000-8000-000000000002"]);
    expect(watchesOf(pairs, "22222222-0000-4000-8000-000000000002")).toEqual([]);
    expect(parsePairs("{}")).toEqual([]);
  });

  it("finds the user-installed apps in simctl listapps' plist", () => {
    const plist = `{
    "com.apple.Bridge" =     {
        ApplicationType = System;
        Bundle = "file:///Library/Bridge.app/";
    };
    "com.example.app" =     {
        ApplicationType = User;
        Bundle = "file:///Users/runner/App.app/";
        GroupContainers =         {
        };
    };
    "dev.mobile.maestro-driver-iosUITests.xctrunner" =     {
        ApplicationType = User;
    };
}`;
    expect(userApps(plist)).toEqual(["com.example.app", "dev.mobile.maestro-driver-iosUITests.xctrunner"]);
  });

  it("reads adb's device list and package list", () => {
    expect(parseDevices("emulator-5554\tdevice\nemulator-5556\toffline\n")).toEqual([
      { serial: "emulator-5554", state: "device" },
      { serial: "emulator-5556", state: "offline" },
    ]);
    expect(parsePackages("package:com.example.app\r\npackage:dev.mobile.maestro\nnoise\n")).toEqual(["com.example.app", "dev.mobile.maestro"]);
  });
});

describe("simulators on a Mac, over ssh", () => {
  const mac: Host = { id: "mac-1", label: "mac-1", platform: "ios", ssh: "runner@mac-1.example.com", requiresAc: true, spawnMax: 1, costMiB: 0, reserveMiB: 0, builders: 1, isolates: false };
  const PHONE = "11111111-0000-4000-8000-000000000001";
  const WATCH = "11111111-0000-4000-8000-000000000002";
  const OTHER = "11111111-0000-4000-8000-000000000003";
  const spec = { name: "spare-watch-1", type: "iPhone 17 Pro", watch: { name: "spare-watch-1-watch", type: "Apple Watch Series 12 (46mm)" } };
  const devices = (...sims: { name: string; udid: string }[]) => JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": sims.map((x) => ({ ...x, state: "Shutdown" })) } });
  const pairs = (...ps: { watch: string; phone: string }[]) => JSON.stringify({ pairs: Object.fromEntries(ps.map((p, i) => [`pair-${i}`, { watch: { udid: p.watch }, phone: { udid: p.phone } }])) });
  const runtimes = JSON.stringify({
    runtimes: [
      { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", version: "27.0", platform: "iOS", isAvailable: true },
      { identifier: "com.apple.CoreSimulator.SimRuntime.watchOS-27-0", version: "27.0", platform: "watchOS", isAvailable: true },
    ],
  });

  /** A Mac that answers each command by the first rule whose text it contains, and remembers what it was asked. */
  const scripted = (rules: readonly (readonly [string, string])[]) => {
    const asked: string[] = [];
    const ssh = async (_target: string, command: string): Promise<string> => {
      asked.push(command);
      return rules.find(([part]) => command.includes(part))?.[1] ?? "";
    };
    return { asked, hosts: makeHosts(ssh) };
  };

  it("creates a phone and its watch on the newest runtimes and pairs them", async () => {
    const { asked, hosts } = scripted([
      ["list devices", devices()],
      ["list runtimes", runtimes],
      ["create 'spare-watch-1' ", `${PHONE}\n`],
      ["create 'spare-watch-1-watch'", `${WATCH}\n`],
      ["list pairs", pairs()],
    ]);
    expect(await hosts.createSimulator(mac, spec)).toEqual({ udid: PHONE, watchUdid: WATCH });
    expect(asked.filter((c) => c.includes("create") || c.includes(" pair "))).toEqual([
      "xcrun simctl create 'spare-watch-1' 'iPhone 17 Pro' 'com.apple.CoreSimulator.SimRuntime.iOS-27-0'",
      "xcrun simctl create 'spare-watch-1-watch' 'Apple Watch Series 12 (46mm)' 'com.apple.CoreSimulator.SimRuntime.watchOS-27-0'",
      `xcrun simctl pair ${WATCH} ${PHONE}`,
    ]);
  });

  it("reuses a pair that exists, and refuses to take a watch paired with another phone", async () => {
    const whole = scripted([
      ["list devices", devices({ name: "spare-watch-1", udid: PHONE }, { name: "spare-watch-1-watch", udid: WATCH })],
      ["list pairs", pairs({ watch: WATCH, phone: PHONE })],
    ]);
    expect(await whole.hosts.createSimulator(mac, spec)).toEqual({ udid: PHONE, watchUdid: WATCH });
    expect(whole.asked.some((c) => c.includes("create") || c.includes("runtimes") || c.includes(" pair "))).toBe(false);

    const taken = scripted([
      ["list devices", devices({ name: "spare-watch-1", udid: PHONE }, { name: "spare-watch-1-watch", udid: WATCH })],
      ["list pairs", pairs({ watch: WATCH, phone: OTHER })],
    ]);
    await expect(taken.hosts.createSimulator(mac, spec)).rejects.toMatchObject({ error: { message: expect.stringMatching(new RegExp(`paired with another phone \\(${OTHER}\\)`)) } });
    expect(taken.asked.some((c) => c.includes(" pair "))).toBe(false);
  });

  it("creates a phone with no watch with one create, no pairs asked", async () => {
    const { asked, hosts } = scripted([
      ["list devices", devices()],
      ["list runtimes", runtimes],
      ["create", `${PHONE}\n`],
    ]);
    expect(await hosts.createSimulator(mac, { name: "spare-ipad-1", type: "iPad Pro 13-inch (M5)" })).toEqual({ udid: PHONE });
    expect(asked.some((c) => c.includes("pairs"))).toBe(false);
  });

  it("shuts down, resets and deletes the watch paired with a phone, found by the phone's UDID", async () => {
    const plist = `{ "com.example.app" = { ApplicationType = User; }; }`;
    const { asked, hosts } = scripted([
      [`listapps ${PHONE}`, `${plist}\n@@devices@@\n${pairs({ watch: WATCH, phone: PHONE })}`],
      [`listapps ${WATCH}`, plist],
      ["list pairs", pairs({ watch: WATCH, phone: PHONE }, { watch: OTHER, phone: "11111111-0000-4000-8000-000000000009" })],
    ]);
    await hosts.shutdownSimulator(mac, PHONE);
    expect(asked.splice(0)).toEqual([`xcrun simctl shutdown ${PHONE} >/dev/null 2>&1; xcrun simctl list pairs --json 2>/dev/null || echo '{}'`, `xcrun simctl shutdown ${WATCH} >/dev/null 2>&1; true`]);
    await hosts.resetSimulator(mac, PHONE);
    const reset = asked.splice(0).at(-1) ?? "";
    expect(reset).toContain(`xcrun simctl uninstall ${PHONE} 'com.example.app'`);
    expect(reset).toContain(`xcrun simctl uninstall ${WATCH} 'com.example.app'`);
    // The phone's privacy reset must succeed; the watch's is best effort.
    expect(reset).toMatch(new RegExp(`privacy ${PHONE} reset all; `));
    expect(reset).toMatch(new RegExp(`privacy ${WATCH} reset all >/dev/null 2>&1 \\|\\| true$`));
    await hosts.deleteSimulator(mac, PHONE);
    expect(asked.at(-1)).toBe(`xcrun simctl shutdown ${PHONE} >/dev/null 2>&1; xcrun simctl shutdown ${WATCH} >/dev/null 2>&1; xcrun simctl delete ${PHONE} ${WATCH}`);
  });

  it("acts on a phone with no watch in one call", async () => {
    const { asked, hosts } = scripted([["list pairs", pairs()]]);
    await hosts.shutdownSimulator(mac, PHONE);
    expect(asked).toHaveLength(1);
  });
});

describe("a host with no ssh target: its control command runs on the broker's machine", () => {
  const cloud: Host = { id: "cloud-1", label: "cloud-1", platform: "android", requiresAc: false, spawnMax: 2, costMiB: 0, reserveMiB: 0, builders: 0, control: "/usr/local/bin/cloud-ctl", isolates: false };
  const viaSsh: Host = { ...cloud, id: "emu-1", ssh: "builder@emu-1.example.com", control: "/usr/local/bin/emulator-ctl" };

  /** Every command either way, the answer to each from a table keyed by its last word (the control command's call). */
  const wired = (answers: Readonly<Record<string, string>>) => {
    const sshed: string[] = [];
    const ran: { argv: readonly string[]; timeoutMs: number | undefined }[] = [];
    const ssh = async (target: string, command: string): Promise<string> => {
      sshed.push(`${target} ${command}`);
      return answers[command.split(" ")[1] ?? ""] ?? "";
    };
    const local = async (argv: readonly [string, ...string[]], timeoutMs?: number): Promise<string> => {
      ran.push({ argv, timeoutMs });
      return answers[argv[1] ?? ""] ?? "";
    };
    return { sshed, ran, hosts: makeHosts(ssh, local) };
  };

  it("probes with `<control> probe`, which prints what the ssh probe prints, and reads it as the ssh probe's", async () => {
    const { sshed, ran, hosts } = wired({ probe: "43210000\n@@devices@@\n0.5\n@@devices@@\ncloud1 active\ncloud2 failed timeout\n" });
    expect(await hosts.probeAndroid(cloud)).toEqual({ memAvailableMiB: 42197, load: 0.5, emulators: { cloud1: "active", cloud2: "failed" }, results: { cloud2: "timeout" } });
    expect(ran).toEqual([{ argv: ["/usr/local/bin/cloud-ctl", "probe"], timeoutMs: 20_000 }]);
    expect(sshed).toEqual([]);
  });

  it("starts, stops and reads status as an argv on the local runner, with the deadlines the ssh calls have", async () => {
    const { sshed, ran, hosts } = wired({ status: "cloud1 active\ncloud2 inactive\n" });
    await hosts.startEmulator(cloud, "cloud1");
    await hosts.stopEmulator(cloud, "cloud1");
    expect(await hosts.emulatorStates(cloud)).toEqual({ cloud1: "active", cloud2: "inactive" });
    expect(ran).toEqual([
      { argv: ["/usr/local/bin/cloud-ctl", "start", "cloud1"], timeoutMs: 90_000 },
      { argv: ["/usr/local/bin/cloud-ctl", "stop", "cloud1"], timeoutMs: 240_000 },
      { argv: ["/usr/local/bin/cloud-ctl", "status"], timeoutMs: 20_000 },
    ]);
    expect(sshed).toEqual([]);
    // An instance name is checked before anything runs, as it is over ssh.
    await expect(hosts.startEmulator(cloud, "cloud1; reboot")).rejects.toMatchObject({ error: { message: expect.stringMatching(/not an emulator instance/) } });
    expect(ran).toHaveLength(3);
  });

  it("passes a server's key to its start as one argument: as is to the local runner, quoted for a remote shell", async () => {
    const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    const { sshed, ran, hosts } = wired({});
    await hosts.startEmulator(cloud, "srv1", `${key} someone@example`);
    await hosts.startEmulator(viaSsh, "srv1", key);
    expect(ran).toEqual([{ argv: ["/usr/local/bin/cloud-ctl", "start", "srv1", key], timeoutMs: 90_000 }]);
    expect(sshed).toEqual([`builder@emu-1.example.com /usr/local/bin/emulator-ctl start srv1 '${key}'`]);
    // Anything that is not a public key is refused before it reaches either.
    await expect(hosts.startEmulator(viaSsh, "srv1", "ssh-ed25519 AAAA'; reboot; '")).rejects.toMatchObject({ error: { message: expect.stringMatching(/not an ssh public key/) } });
    expect(sshed).toHaveLength(1);
  });

  it("goes on over ssh for a host that has a target, with the same command lines", async () => {
    const { sshed, ran, hosts } = wired({ status: "phone1 active\n" });
    await hosts.startEmulator(viaSsh, "phone1");
    await hosts.stopEmulator(viaSsh, "phone1");
    await hosts.emulatorStates(viaSsh);
    await hosts.probeAndroid(viaSsh).catch(() => undefined);
    expect(sshed).toEqual([
      "builder@emu-1.example.com /usr/local/bin/emulator-ctl start phone1",
      "builder@emu-1.example.com /usr/local/bin/emulator-ctl stop phone1",
      "builder@emu-1.example.com /usr/local/bin/emulator-ctl status",
      "builder@emu-1.example.com awk '/^MemAvailable:/{print $2}' /proc/meminfo; echo @@devices@@; cut -d' ' -f1 /proc/loadavg; echo @@devices@@; /usr/local/bin/emulator-ctl status",
    ]);
    expect(ran).toEqual([]);
  });

  it("refuses a host that has neither an ssh target nor a control command, naming the host", async () => {
    const { hosts } = wired({});
    const { control: _no, ...bare } = cloud;
    await expect(hosts.probeAndroid(bare)).rejects.toMatchObject({ error: { kind: "host", host: "cloud-1" } });
    await expect(hosts.startEmulator(bare, "cloud1")).rejects.toMatchObject({ error: { host: "cloud-1" } });
  });

  it("runs a command with no shell and fails on a non-zero exit with the last of what it said, as ssh does", async () => {
    const local = makeLocal();
    expect(await local([process.execPath, "-e", "process.stdout.write('cloud1 active\\n')"], 10_000)).toBe("cloud1 active\n");
    await expect(local([process.execPath, "-e", "console.error('no answer from its service'); process.exit(3)"], 10_000)).rejects.toMatchObject({
      error: { kind: "host", host: process.execPath, message: "exit 3: no answer from its service" },
    });
    // No shell reads the arguments: a metacharacter is plain text.
    expect(await local([process.execPath, "-e", "process.stdout.write(process.argv[1])", "a; echo b"], 10_000)).toBe("a; echo b");
    await expect(local(["/nonexistent/cloud-ctl", "status"], 10_000)).rejects.toMatchObject({ error: { message: expect.stringMatching(/^exit 127:/) } });
  });
});

describe("adb host protocol", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server === undefined ? r() : server.close(() => r()))));

  it("asks host:devices with a length prefix and reads the answer", async () => {
    const seen: string[] = [];
    server = createServer((socket) => {
      socket.on("data", (d) => {
        seen.push(d.toString());
        const body = "emulator-5556\tdevice\n";
        socket.end(`OKAY${body.length.toString(16).padStart(4, "0")}${body}`);
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    expect(await makeAdb().devices(port)).toEqual([{ serial: "emulator-5556", state: "device" }]);
    expect(seen).toEqual(["000chost:devices"]);
  });

  it("reads a device's boot through the transport, and says not booted on any doubt", async () => {
    const seen: string[] = [];
    server = createServer((socket) => {
      socket.on("data", (d) => {
        const text = d.toString();
        seen.push(text);
        if (text.includes("host:transport:")) socket.write("OKAY");
        else socket.end("OKAY1\n");
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    expect(await makeAdb().bootCompleted(port, "emulator-5558")).toBe(true);
    expect(seen).toEqual(["001chost:transport:emulator-5558", "0020shell:getprop sys.boot_completed"]);
    expect(await makeAdb().bootCompleted(1, "emulator-5558")).toBe(false);
  });

  it("fails, and starts nothing, when no server answers", async () => {
    server = createServer();
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
    await expect(makeAdb().devices(port)).rejects.toThrow();
  });
});

describe("adb host protocol: connecting network devices", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server === undefined ? r() : server.close(() => r()))));

  /** An adb server that answers every request with OKAY and the message, or FAIL and it, and remembers what it was asked. */
  const answering = async (reply: string, verdict: "OKAY" | "FAIL" = "OKAY") => {
    const seen: string[] = [];
    server = createServer((socket) => {
      socket.on("data", (d) => {
        seen.push(d.toString());
        socket.end(`${verdict}${reply.length.toString(16).padStart(4, "0")}${reply}`);
      });
    });
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", () => r()));
    return { seen, port: (server.address() as { port: number }).port };
  };

  it("asks host:connect and host:disconnect with the serial, and takes connected, already connected and disconnected as done", async () => {
    const connected = await answering("connected to 192.0.2.7:5555");
    await expect(makeAdb().connect(connected.port, "192.0.2.7:5555")).resolves.toBeUndefined();
    expect(connected.seen).toEqual(["001bhost:connect:192.0.2.7:5555"]);
    await new Promise<void>((r) => server?.close(() => r()));
    const already = await answering("already connected to 192.0.2.7:5555");
    await expect(makeAdb().connect(already.port, "192.0.2.7:5555")).resolves.toBeUndefined();
    await new Promise<void>((r) => server?.close(() => r()));
    const gone = await answering("disconnected 192.0.2.7:5555");
    await expect(makeAdb().disconnect(gone.port, "192.0.2.7:5555")).resolves.toBeUndefined();
    expect(gone.seen).toEqual(["001ehost:disconnect:192.0.2.7:5555"]);
  });

  it("fails on the server's own words when it could not connect, or knows no such device", async () => {
    const refused = await answering("failed to connect to '192.0.2.7:5555': Connection refused");
    await expect(makeAdb().connect(refused.port, "192.0.2.7:5555")).rejects.toMatchObject({ error: { kind: "host", message: expect.stringMatching(/failed to connect to '192.0.2.7:5555': Connection refused/) } });
    await new Promise<void>((r) => server?.close(() => r()));
    const cannot = await answering("cannot connect to 192.0.2.7:5555: Connection timed out (110)");
    await expect(makeAdb().connect(cannot.port, "192.0.2.7:5555")).rejects.toMatchObject({ error: { message: expect.stringMatching(/cannot connect to/) } });
    await new Promise<void>((r) => server?.close(() => r()));
    const unknown = await answering("error: no such device '192.0.2.7:5555'");
    await expect(makeAdb().disconnect(unknown.port, "192.0.2.7:5555")).rejects.toMatchObject({ error: { message: expect.stringMatching(/no such device/) } });
    await new Promise<void>((r) => server?.close(() => r()));
    const failed = await answering("unknown host service", "FAIL");
    await expect(makeAdb().connect(failed.port, "192.0.2.7:5555")).rejects.toMatchObject({ error: { message: expect.stringMatching(/unknown host service/) } });
  });

  it("sends nothing for a serial that is not an address, and fails when no server answers", async () => {
    const quiet = await answering("connected to emulator-5554");
    await expect(makeAdb().connect(quiet.port, "emulator-5554")).rejects.toMatchObject({ error: { message: expect.stringMatching(/not a network serial/) } });
    await expect(makeAdb().disconnect(quiet.port, "192.0.2.7:5555; reboot")).rejects.toMatchObject({ error: { message: expect.stringMatching(/not a network serial/) } });
    await expect(makeAdb().connect(quiet.port, "192.0.2.256:5555")).rejects.toThrow();
    expect(quiet.seen).toEqual([]);
    await new Promise<void>((r) => server?.close(() => r()));
    server = undefined;
    await expect(makeAdb().connect(quiet.port, "192.0.2.7:5555")).rejects.toThrow();
  });
});

/**
 * A stand-in for a pool slot's adbd behind its door: adb's device protocol (CNXN, OPEN, OKAY, WRTE,
 * CLSE), answering each shell command from a table, or asking for a key when told to.
 */
const fakeAdbd = (answers: Readonly<Record<string, string>>, opts: { readonly auth?: boolean } = {}) =>
  createServer((socket) => {
    let buffer = Buffer.alloc(0) as Buffer;
    socket.on("data", (chunk: Buffer) => {
      const { messages, rest } = readMessages(Buffer.concat([buffer, chunk]));
      buffer = rest;
      for (const m of messages) {
        if (m.command === 0x4e584e43) socket.write(opts.auth === true ? message(0x48545541, 1, 0, Buffer.alloc(20)) : message(0x4e584e43, 0x01000001, 4096, Buffer.from("device::\0")));
        if (m.command === 0x4e45504f) {
          const command = m.data.toString("utf8").replace(/\0$/, "").replace(/^shell:/, "");
          const out = answers[command];
          if (out === undefined) {
            socket.write(message(0x45534c43, 0, m.arg0));
            continue;
          }
          socket.write(message(0x59414b4f, 7, m.arg0));
          socket.write(message(0x45545257, 7, m.arg0, Buffer.from(out)));
          socket.write(message(0x45534c43, 7, m.arg0));
        }
      }
    });
  });

describe("a slot's door: adb's device protocol, no adb server", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server === undefined ? r() : server.close(() => r()))));
  const listen = async (s: Server): Promise<number> => {
    server = s;
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return (s.address() as { port: number }).port;
  };

  it("runs a shell command on the slot and reads its output", async () => {
    const port = await listen(fakeAdbd({ "getprop sys.boot_completed": "1\n" }));
    expect(await doorShell(port, "getprop sys.boot_completed")).toBe("1\n");
    expect(await makeDoor().bootCompleted(port)).toBe(true);
  });

  it("clears every third-party app's data", async () => {
    const port = await listen(fakeAdbd({ "pm list packages -3": "package:com.example.app\npackage:dev.mobile.maestro\n", "pm clear com.example.app": "Success\n", "pm clear dev.mobile.maestro": "Success\n" }));
    expect(await makeDoor().clearUserApps(port)).toBe(2);
  });

  it("refuses a device that asks for a key, and says not booted on any doubt", async () => {
    const port = await listen(fakeAdbd({}, { auth: true }));
    await expect(doorShell(port, "id")).rejects.toMatchObject({ error: { message: expect.stringMatching(/asked for a key/) } });
    expect(await makeDoor().bootCompleted(port)).toBe(false);
    expect(await makeDoor().bootCompleted(1)).toBe(false);
  });
});

describe("catalog", () => {
  const base = {
    box: "broker-1",
    profiles: { "ios-phone": "iPhone 17 Pro" },
    hosts: [{ id: "mac-1", label: "mac-1", platform: "ios", ssh: "runner@mac-1.example.com", requires_ac: true, spawn_max: 1, builders: 1 }],
    devices: [{ id: "dev-iphone", platform: "ios", host: "mac-1", profile: "ios-phone", mode: "fixed", maestro: true, simulator: { name: "dev-iphone", type: "iPhone 17 Pro" } }],
  };

  it("parses a catalog's hosts and devices", () => {
    const { catalog } = parseCatalog(JSON.stringify(base), "broker-1");
    expect(catalog.hosts[0]).toMatchObject({ id: "mac-1", requiresAc: true, spawnMax: 1, builders: 1, reserveMiB: 0 });
    expect(catalog.devices[0]?.simulator?.name).toBe("dev-iphone");
  });

  it("refuses a device on an undeclared host", () => {
    expect(() => parseCatalog(JSON.stringify({ ...base, devices: [{ ...base.devices[0], host: "mac-2" }] }), "broker-1")).toThrow();
    try {
      parseCatalog(JSON.stringify({ ...base, devices: [{ ...base.devices[0], host: "mac-2" }] }), "broker-1");
    } catch (e) {
      expect((e as { error: { message: string } }).error.message).toMatch(/names host mac-2/);
    }
  });

  it("parses emulator slots, each with the instance its host's control command starts", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 4, cost_mib: 6144, reserve_mib: 12288, control: "/usr/local/bin/emulator-ctl" };
    const slot = { id: "emulator-5558", platform: "android", host: "emu-1", profile: "android-phone", mode: "spawn", maestro: true, adb: { port: 5037, serial: "emulator-5558" }, instance: "phone3" };
    const profiles = { ...base.profiles, "android-phone": "API 34" };
    const { catalog } = parseCatalog(JSON.stringify({ ...base, profiles, hosts: [...base.hosts, emu], devices: [...base.devices, slot] }), "broker-1");
    expect(catalog.hosts[1]).toMatchObject({ id: "emu-1", spawnMax: 4, control: "/usr/local/bin/emulator-ctl" });
    expect(catalog.devices[1]).toMatchObject({ id: "emulator-5558", mode: "spawn", instance: "phone3" });
    const refused = (catalog: unknown): string => {
      try {
        parseCatalog(JSON.stringify(catalog), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    const { instance: _none, ...noInstance } = slot;
    expect(refused({ ...base, profiles, hosts: [...base.hosts, emu], devices: [noInstance] })).toMatch(/spawn slot with no instance/);
    const { control: _no, ...noControl } = emu;
    expect(refused({ ...base, profiles, hosts: [...base.hosts, noControl], devices: [slot] })).toMatch(/no control command/);
    expect(refused({ ...base, profiles, hosts: [...base.hosts, emu], devices: [{ ...slot, instance: "phone3; reboot" }] })).toMatch(/has instance/);
    expect(refused({ ...base, profiles, hosts: [...base.hosts, { ...emu, control: "emulator-ctl" }], devices: [slot] })).toMatch(/not an absolute path/);
  });

  it("parses a pool slot's tenant and probe, and refuses a guest on a host that does not isolate", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 5, cost_mib: 6144, reserve_mib: 12288, control: "/usr/local/bin/pool-ctl", isolates: true };
    const slot = { id: "pool1", platform: "android", host: "emu-1", profile: "android-phone", mode: "spawn", maestro: true, adb: { port: 16100, serial: "127.0.0.1:16000" }, probe: { door: 16000 }, instance: "pool1" };
    const guestSlot = { ...slot, id: "acmephone", instance: "acmephone", adb: { port: 16101, serial: "127.0.0.1:16001" }, probe: "unit", tenant: "guest:acme" };
    const profiles = { ...base.profiles, "android-phone": "API 34" };
    const { catalog } = parseCatalog(JSON.stringify({ ...base, profiles, hosts: [...base.hosts, emu], devices: [...base.devices, slot, guestSlot] }), "broker-1");
    expect(catalog.hosts.map((h) => h.isolates)).toEqual([false, true]);
    expect(catalog.devices.map((d) => [d.id, d.tenant, d.probe])).toEqual([
      ["dev-iphone", "default", undefined],
      ["pool1", "default", { kind: "door", port: 16000 }],
      ["acmephone", "guest:acme", { kind: "unit" }],
    ]);
    const dialled = { ...slot, id: "forge-emu-1", instance: "emu1", adb: { port: 15038, serial: "192.0.2.9:15581" }, probe: "unit", adbd: { host: "192.0.2.9", port: 15581 } };
    const withAdbd = parseCatalog(JSON.stringify({ ...base, profiles, hosts: [...base.hosts, emu], devices: [...base.devices, dialled] }), "broker-1").catalog;
    expect(withAdbd.devices.find((d) => d.id === "forge-emu-1")?.adbd).toEqual({ host: "192.0.2.9", port: 15581 });
    expect(() => parseCatalog(JSON.stringify({ ...base, profiles, hosts: [...base.hosts, emu], devices: [...base.devices, { ...dialled, adbd: { host: "forge", port: 15581 } }] }), "broker-1")).toThrow();
    const refused = (catalog: unknown): string => {
      try {
        parseCatalog(JSON.stringify(catalog), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    const { isolates: _i, ...openHost } = emu;
    expect(refused({ ...base, profiles, hosts: [...base.hosts, openHost], devices: [guestSlot] })).toMatch(/does not isolate its devices: it may serve the default tenant only/);
    expect(refused({ ...base, devices: [{ ...base.devices[0], tenant: "guest:acme" }] })).toMatch(/does not isolate/);
    expect(refused({ ...base, profiles, hosts: [...base.hosts, emu], devices: [{ ...slot, tenant: "guests" }] })).toMatch(/has tenant "guests"/);
    expect(refused({ ...base, profiles, hosts: [...base.hosts, emu], devices: [slot, { ...slot, id: "pool2", instance: "pool2" }] })).toMatch(/door port 16000 is declared twice/);
  });

  it("parses an emulator slot's variants, and refuses each misuse of them", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 2, control: "/usr/local/bin/emulator-ctl" };
    const slot = { id: "emulator-5554", platform: "android", host: "emu-1", profile: "android-phone", mode: "spawn", adb: { port: 5037, serial: "emulator-5554" }, instance: "phone1", variants: [{ profile: "android-next", instance: "phone1next" }] };
    const other = { ...slot, id: "emulator-5556", adb: { port: 5037, serial: "emulator-5556" }, instance: "phone2", variants: undefined };
    const ok = { ...base, profiles: { ...base.profiles, "android-phone": "API 34", "android-next": "API 35" }, hosts: [...base.hosts, emu], devices: [...base.devices, slot, other] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.devices[1]).toMatchObject({ instance: "phone1", variants: [{ profile: "android-next", instance: "phone1next" }] });
    expect(catalog.devices[2]).not.toHaveProperty("variants");
    const refused = (catalog: unknown): string => {
      try {
        parseCatalog(JSON.stringify(catalog), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    const withVariants = (variants: unknown, change: object = {}) => ({ ...ok, devices: [...base.devices, { ...slot, ...change, variants }, other] });
    // Only on an emulator slot the broker starts: android, spawn, with an instance.
    expect(refused({ ...ok, devices: [{ ...base.devices[0], variants: slot.variants }] })).toMatch(/device dev-iphone has variants but is not a slot the broker starts/);
    expect(refused(withVariants(slot.variants, { mode: "fixed", instance: undefined }))).toMatch(/device emulator-5554 has variants but is not a slot the broker starts/);
    // Each variant's profile declared, and its instance a name the control command takes.
    expect(refused(withVariants([{ profile: "android-16", instance: "devsixteen" }]))).toMatch(/emulator-5554 has a variant of profile android-16, which is not declared/);
    expect(refused(withVariants([{ profile: "android-next", instance: "phone1 next" }]))).toMatch(/emulator-5554 has variant instance "phone1 next", not/);
    // Instances unique per host, across devices and variants.
    expect(refused(withVariants([{ profile: "android-next", instance: "phone2" }]))).toMatch(/instance emu-1\/phone2 is declared twice/);
    expect(refused(withVariants([{ profile: "android-next", instance: "phone1" }]))).toMatch(/instance emu-1\/phone1 is declared twice/);
    // A slot's profiles distinct: from its own, and from each other.
    expect(refused(withVariants([{ profile: "android-phone", instance: "phone1next" }]))).toMatch(/emulator-5554 serves profile android-phone twice/);
    expect(refused(withVariants([{ profile: "android-next", instance: "phone1next" }, { profile: "android-next", instance: "phone1next2" }]))).toMatch(/emulator-5554 serves profile android-next twice/);
  });

  it("parses desktops, a Mac's session and a Windows VM, and refuses each misuse of them", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 5, cost_mib: 6144, reserve_mib: 12288, control: "/usr/local/bin/emulator-ctl" };
    const mac = { id: "mac-desktop", platform: "macos", host: "mac-1", profile: "mac-desktop", mode: "fixed", ssh: { target: "runner@mac-1.example.com" } };
    const vm = {
      id: "windows-1",
      platform: "windows",
      host: "emu-1",
      profile: "windows-11",
      mode: "spawn",
      probe: "unit",
      instance: "win1",
      ssh: { target: "tester@127.0.0.1", port: 2222, jump: "builder@emu-1.example.com" },
      cost_mib: 16384,
    };
    const ok = { ...base, profiles: { ...base.profiles, "mac-desktop": "a desktop", "windows-11": "Windows 11" }, hosts: [...base.hosts, emu], devices: [...base.devices, mac, vm] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.devices[1]).toMatchObject({ id: "mac-desktop", platform: "macos", ssh: { target: "runner@mac-1.example.com" } });
    expect(catalog.devices[1]).not.toHaveProperty("costMiB");
    expect(catalog.devices[2]).toMatchObject({ id: "windows-1", ssh: { target: "tester@127.0.0.1", port: 2222, jump: "builder@emu-1.example.com" }, costMiB: 16384, probe: { kind: "unit" } });
    const refused = (change: { mac?: object; vm?: object }): string => {
      try {
        parseCatalog(JSON.stringify({ ...ok, devices: [...base.devices, { ...mac, ...change.mac }, { ...vm, ...change.vm }] }), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    expect(refused({ mac: { ssh: undefined } })).toMatch(/macos device mac-desktop has no ssh address/);
    expect(refused({ mac: { mode: "spawn" } })).toMatch(/mac-desktop is a spawn slot: a Mac's desktop session is fixed/);
    expect(refused({ mac: { host: "emu-1" } })).toMatch(/mac-desktop is on emu-1, which is not a Mac/);
    expect(refused({ vm: { probe: undefined } })).toMatch(/windows-1 is a spawn slot without probe "unit"/);
    expect(refused({ vm: { host: "mac-1" } })).toMatch(/windows-1 is started on mac-1, whose probe does not read the control command/);
    expect(refused({ vm: { instance: undefined, probe: undefined } })).toMatch(/windows device windows-1 is a spawn slot with no instance/);
    expect(refused({ mac: { cost_mib: 1024 } })).toMatch(/mac-desktop has a cost but is not a spawn slot/);
    // A phone has no ssh address of its own: its host's tooling reaches it.
    expect(
      (() => {
        try {
          parseCatalog(JSON.stringify({ ...ok, devices: [{ ...base.devices[0], ssh: { target: "runner@mac-1.example.com" } }] }), "broker-1");
        } catch (e) {
          return (e as { error: { message: string } }).error.message;
        }
        return "accepted";
      })(),
    ).toMatch(/dev-iphone has an ssh address but is a phone/);
  });

  it("parses a Batocera box like a Windows VM, with an ephemeral variant and a screenshot command, and refuses the same misuses", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 5, cost_mib: 6144, reserve_mib: 12288, control: "/usr/local/bin/emulator-ctl" };
    const box = {
      id: "batocera-1",
      platform: "batocera",
      host: "emu-1",
      profile: "batocera",
      mode: "spawn",
      probe: "unit",
      instance: "bato1",
      variants: [{ profile: "batocera-ephemeral", instance: "bato1eph" }],
      ssh: { target: "root@127.0.0.1", port: 2223, jump: "builder@emu-1.example.com" },
      screenshot: "grab-screen --format png",
      cost_mib: 4096,
    };
    const ok = { ...base, profiles: { ...base.profiles, batocera: "Batocera", "batocera-ephemeral": "Batocera, nothing kept" }, hosts: [...base.hosts, emu], devices: [...base.devices, box] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.devices[1]).toEqual({
      id: "batocera-1",
      platform: "batocera",
      host: "emu-1",
      profile: "batocera",
      mode: "spawn",
      maestro: false,
      probe: { kind: "unit" },
      tenant: "default",
      instance: "bato1",
      variants: [{ profile: "batocera-ephemeral", instance: "bato1eph" }],
      ssh: { target: "root@127.0.0.1", port: 2223, jump: "builder@emu-1.example.com" },
      screenshot: "grab-screen --format png",
      costMiB: 4096,
    });
    const refused = (devices: readonly object[]): string => {
      try {
        parseCatalog(JSON.stringify({ ...ok, devices }), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    const changed = (change: object) => refused([...base.devices, { ...box, ...change }]);
    // What a Windows slot is refused for, a Batocera slot is too.
    expect(changed({ probe: undefined })).toMatch(/batocera device batocera-1 is a spawn slot without probe "unit": a VM's boot is read from its unit/);
    expect(changed({ host: "mac-1" })).toMatch(/batocera device batocera-1 is started on mac-1, whose probe does not read the control command/);
    expect(changed({ instance: undefined, probe: undefined, variants: undefined })).toMatch(/batocera device batocera-1 is a spawn slot with no instance/);
    expect(changed({ ssh: undefined, screenshot: undefined })).toMatch(/batocera device batocera-1 has no ssh address for its holder/);
    // A screenshot command is one line, run over the device's ssh address.
    expect(changed({ screenshot: "grab-screen\nreboot" })).toMatch(/batocera-1 has a screenshot command of more than one line/);
    expect(changed({ screenshot: "  " })).toMatch(/batocera-1 has an empty screenshot command/);
    expect(refused([{ ...base.devices[0], screenshot: "grab-screen --format png" }])).toMatch(/dev-iphone has a screenshot command but is not reached over ssh/);
    expect(refused([...base.devices, { id: "emulator-5554", platform: "android", host: "emu-1", profile: "ios-phone", mode: "fixed", adb: { port: 5037, serial: "emulator-5554" }, screenshot: "screencap -p" }])).toMatch(
      /emulator-5554 has a screenshot command but is not reached over ssh/,
    );
  });

  it("parses a server like a Batocera box, at a door of its own, and refuses one that is fixed", () => {
    const emu = { id: "emu-1", label: "emu-1", platform: "android", ssh: "builder@emu-1.example.com", spawn_max: 5, cost_mib: 6144, reserve_mib: 12288, control: "/usr/local/bin/emulator-ctl" };
    const srv = { id: "server-1", platform: "server", host: "emu-1", profile: "debian-13", mode: "spawn", probe: "unit", instance: "srv1", ssh: { target: "deploy@192.0.2.20", port: 2201 }, cost_mib: 8192 };
    const ok = { ...base, profiles: { ...base.profiles, "debian-13": "Debian 13" }, wrappers: { server: ["host-test"] }, hosts: [...base.hosts, emu], devices: [...base.devices, srv] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.devices[1]).toMatchObject({ id: "server-1", platform: "server", mode: "spawn", probe: { kind: "unit" }, instance: "srv1", ssh: { target: "deploy@192.0.2.20", port: 2201 }, costMiB: 8192 });
    expect(catalog.clients.wrappers.server).toEqual(["host-test"]);
    const refused = (change: object): string => {
      try {
        parseCatalog(JSON.stringify({ ...ok, devices: [...base.devices, { ...srv, ...change }] }), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    expect(refused({ mode: "fixed", probe: undefined, instance: undefined })).toMatch(/server device server-1 is fixed: a server is started for each lease with its holder's key/);
    expect(refused({ probe: undefined })).toMatch(/server device server-1 is a spawn slot without probe "unit"/);
    expect(refused({ ssh: undefined })).toMatch(/server device server-1 has no ssh address for its holder/);
    // A fallback port is a second port for the same machine: it reaches the domain as fallbackPort, and is refused when it is no port or the one already tried first.
    const parsed = parseCatalog(JSON.stringify({ ...ok, devices: [...base.devices, { ...srv, ssh: { target: "deploy@192.0.2.20", port: 2201, fallback_port: 22 } }] }), "broker-1");
    expect(parsed.catalog.devices[1]).toMatchObject({ ssh: { target: "deploy@192.0.2.20", port: 2201, fallbackPort: 22 } });
    expect(catalog.devices[1]?.ssh).not.toHaveProperty("fallbackPort");
    expect(refused({ ssh: { target: "deploy@192.0.2.20", port: 2201, fallback_port: 70000 } })).not.toBe("accepted");
    expect(refused({ ssh: { target: "deploy@192.0.2.20", port: 2201, fallback_port: 0 } })).not.toBe("accepted");
    expect(refused({ ssh: { target: "deploy@192.0.2.20", port: 2201, fallback_port: 2201 } })).toMatch(/server-1 has ssh fallback port 2201, the same as its ssh port/);
    expect(refused({ ssh: { target: "deploy@192.0.2.20", fallback_port: 22 } })).toMatch(/server-1 has ssh fallback port 22, the same as its ssh port/);
  });

  it("parses an android host with no ssh target when it has a control command, and refuses every other without one", () => {
    const cloud = { id: "cloud-1", label: "cloud-1", platform: "android", spawn_max: 2, control: "/usr/local/bin/cloud-ctl" };
    const slot = { id: "192.0.2.11:5555", platform: "android", host: "cloud-1", profile: "android-phone", mode: "spawn", maestro: true, adb: { port: 5037, serial: "192.0.2.11:5555" }, instance: "cloud1" };
    const profiles = { ...base.profiles, "android-phone": "API 34" };
    const ok = { ...base, profiles, hosts: [...base.hosts, cloud], devices: [...base.devices, slot] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.hosts[1]).toMatchObject({ id: "cloud-1", control: "/usr/local/bin/cloud-ctl" });
    expect(catalog.hosts[1]).not.toHaveProperty("ssh");
    expect(catalog.hosts[0]).toMatchObject({ ssh: "runner@mac-1.example.com" });
    expect(catalog.devices[1]).toMatchObject({ id: "192.0.2.11:5555", adb: { port: 5037, serial: "192.0.2.11:5555" } });
    const refused = (c: unknown): string => {
      try {
        parseCatalog(JSON.stringify(c), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    const { control: _no, ...noControl } = cloud;
    expect(refused({ ...ok, hosts: [...base.hosts, noControl], devices: [base.devices[0]] })).toMatch(/host cloud-1 has no ssh target: only an android host with a control command can go without one/);
    const { ssh: _mac, ...macNoSsh } = base.hosts[0] ?? {};
    expect(refused({ ...ok, hosts: [{ ...macNoSsh, control: "/usr/local/bin/cloud-ctl" }, cloud], devices: [base.devices[0]] })).toMatch(/host mac-1 has no ssh target: only an android host with a control command can go without one/);
    expect(refused({ ...ok, hosts: [...base.hosts, { ...cloud, ssh: "" }] })).toMatch(/does not validate/);
  });

  it("names the box from the caller when the catalog does not, and reads the deployment's clients", () => {
    const { catalog } = parseCatalog(JSON.stringify({ ...base, box: undefined, session_hint: "the output of `show-session-id`", wrappers: { ios: ["sim-run"] } }), "broker-9");
    expect(catalog.box).toBe("broker-9");
    expect(catalog.clients).toEqual({ sessionHint: "the output of `show-session-id`", wrappers: { ios: ["sim-run"], android: [], macos: [], windows: [], batocera: [], server: [] } });
    expect(parseCatalog(JSON.stringify(base), "broker-9").catalog.clients).toEqual({ wrappers: { ios: [], android: [], macos: [], windows: [], batocera: [], server: [] } });
  });

  it("refuses a tenant name it does not know", () => {
    expect(() => parseCatalog(JSON.stringify({ ...base, devices: [{ ...base.devices[0], tenant: "staff" }] }), "broker-1")).toThrow();
  });

  it("starts with nothing configured when no catalog is named, and reports a named one it cannot read or use", async () => {
    expect(await loadCatalog(undefined, "broker-1")).toMatchObject({ catalog: { hosts: [] }, note: expect.stringMatching(/nothing is configured.*DEVICES_CATALOG_FILE is unset/) });
    const missing = await loadCatalog("/nonexistent/devices-catalog.json", "broker-1");
    expect(missing).toMatchObject({ catalog: { hosts: [] }, problem: expect.stringMatching(/\/nonexistent\/devices-catalog.json cannot be read/) });
    expect(missing).not.toHaveProperty("note");
  });

  it("parses a default profile per platform and a phone's paired watch, and refuses either when it cannot hold", () => {
    const profiles = { ...base.profiles, "ios-watch": "iPhone 17 Pro with an Apple Watch" };
    const pair = { id: "spare-watch-1", platform: "ios", host: "mac-1", profile: "ios-watch", mode: "spawn", maestro: true, simulator: { name: "spare-watch-1", type: "iPhone 17 Pro", watch: { name: "spare-watch-1-watch", type: "Apple Watch Series 12 (46mm)" } } };
    const ok = { ...base, profiles, default_profiles: { ios: "ios-phone" }, devices: [...base.devices, pair] };
    const { catalog } = parseCatalog(JSON.stringify(ok), "broker-1");
    expect(catalog.defaultProfiles).toEqual({ ios: "ios-phone" });
    expect(catalog.devices[1]?.simulator).toEqual({ name: "spare-watch-1", type: "iPhone 17 Pro", watch: { name: "spare-watch-1-watch", type: "Apple Watch Series 12 (46mm)" } });
    expect(parseCatalog(JSON.stringify(base), "broker-1").catalog.defaultProfiles).toEqual({});
    const refused = (c: unknown): string => {
      try {
        parseCatalog(JSON.stringify(c), "broker-1");
      } catch (e) {
        return (e as { error: { message: string } }).error.message;
      }
      return "accepted";
    };
    expect(refused({ ...ok, default_profiles: { ios: "ios-tablet" } })).toMatch(/the default ios profile ios-tablet is not declared/);
    expect(refused({ ...ok, default_profiles: { ios: "ios-watch" }, devices: [base.devices[0]] })).toMatch(/no ios device serves the default ios profile ios-watch/);
    expect(refused({ ...ok, default_profiles: { tvos: "ios-phone" } })).toMatch(/does not validate/);
    expect(refused({ ...ok, devices: [base.devices[0], { ...pair, mode: "fixed" }] })).toMatch(/spare-watch-1 has a watch but is not a spawn slot/);
    expect(refused({ ...ok, devices: [base.devices[0], { ...pair, simulator: { ...pair.simulator, watch: { name: "dev-iphone", type: "Apple Watch Series 12 (46mm)" } } }] })).toMatch(/simulator mac-1\/dev-iphone is declared twice/);
  });

  it("carries the note of a box without devices", () => {
    expect(parseCatalog(JSON.stringify({ box: "broker-2", note: "devices are brokered on broker-1" }), "broker-1")).toMatchObject({ note: "devices are brokered on broker-1", catalog: { hosts: [] } });
  });
});
