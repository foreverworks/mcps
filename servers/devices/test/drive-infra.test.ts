import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildDeps } from "../src/composition.js";
import { makeAndroidDrive } from "../src/infra/android.js";
import { A_CLSE, A_CNXN, A_OKAY, A_OPEN, A_WRTE, message, readMessages } from "../src/infra/door.js";
import { makeArtifactFiles } from "../src/infra/files.js";
import { makeMacDrive } from "../src/infra/mac.js";
import { makeProcess } from "../src/infra/process.js";
import { sshOptions } from "../src/infra/ssh.js";
import type { Finished } from "../src/app/ports.js";
import { PNG_BYTES } from "./fakes.js";

const PNG = PNG_BYTES;

/**
 * A stand-in for a slot's adbd behind its door, serving `exec:` services: `screencap` answers a PNG in two
 * writes, and `cmd package install -S <n>` takes n bytes and answers what its `outcome` says. It checks what
 * a real adbd relies on: a side never has two WRTEs in flight before the other has answered OKAY.
 */
const adbd = (options: { readonly outcome?: string } = {}) => {
  const seen = { installed: Buffer.alloc(0) as Buffer, services: [] as string[], overlapped: false };
  const server = createServer((socket) => {
    let buffer: Buffer = Buffer.alloc(0);
    let want = 0;
    let remoteId = 0;
    let pending = false;
    const finish = () => {
      socket.write(message(A_WRTE, 7, remoteId, Buffer.from(options.outcome ?? "Success\n")));
      socket.write(message(A_CLSE, 7, remoteId));
    };
    socket.on("data", (chunk: Buffer) => {
      const read = readMessages(Buffer.concat([buffer, chunk]));
      buffer = read.rest;
      for (const m of read.messages) {
        if (m.command === A_CNXN) socket.write(message(A_CNXN, 0x01000001, 4096, Buffer.from("device::\0")));
        else if (m.command === A_OPEN) {
          remoteId = m.arg0;
          const service = m.data.toString("utf8").replace(/\0$/, "");
          seen.services.push(service);
          socket.write(message(A_OKAY, 7, remoteId));
          if (service === "exec:screencap -p") {
            socket.write(message(A_WRTE, 7, remoteId, PNG.subarray(0, 4)));
            socket.write(message(A_WRTE, 7, remoteId, PNG.subarray(4)));
            socket.write(message(A_CLSE, 7, remoteId));
          } else if (service.startsWith("exec:cmd package install -S ")) want = Number(service.split(" ")[4]);
          else socket.write(message(A_CLSE, 7, remoteId));
        } else if (m.command === A_WRTE) {
          // A real adbd takes one WRTE and answers OKAY before it is sent the next: a second one early is a fault of the sender.
          if (pending) seen.overlapped = true;
          pending = true;
          seen.installed = Buffer.concat([seen.installed, m.data]);
          setTimeout(() => {
            pending = false;
            socket.write(message(A_OKAY, 7, remoteId));
            if (seen.installed.length >= want && want > 0) finish();
          }, 3);
        }
      }
    });
  });
  return { server, seen };
};

/** What an adb server does for `exec:`: `host:transport:<serial>`, then the service, each answered OKAY, then raw bytes. */
const adbServer = () => {
  const seen = { transport: "", service: "", received: Buffer.alloc(0) as Buffer };
  const server = createServer((socket: Socket) => {
    let stage = 0;
    let buffer = Buffer.alloc(0) as Buffer;
    let want = 0;
    socket.on("data", (chunk: Buffer) => {
      if (stage >= 2) {
        seen.received = Buffer.concat([seen.received, chunk]);
        if (want > 0 && seen.received.length >= want) {
          socket.write("Success\n");
          socket.end();
        }
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      while (stage < 2 && buffer.length >= 4) {
        const len = Number.parseInt(buffer.subarray(0, 4).toString("ascii"), 16);
        if (buffer.length < 4 + len) return;
        const text = buffer.subarray(4, 4 + len).toString("utf8");
        buffer = buffer.subarray(4 + len);
        if (stage === 0) {
          seen.transport = text;
          socket.write(text.endsWith("emulator-9999") ? "FAIL0014device not found...." : "OKAY");
          if (text.endsWith("emulator-9999")) return socket.end();
        } else {
          seen.service = text;
          socket.write("OKAY");
          if (text === "exec:screencap -p") {
            socket.write(PNG);
            socket.end();
          } else want = Number(text.split(" ")[4]);
        }
        stage += 1;
      }
      if (stage >= 2 && buffer.length > 0) {
        seen.received = Buffer.concat([seen.received, buffer]);
        buffer = Buffer.alloc(0);
        if (want > 0 && seen.received.length >= want) {
          socket.write("Success\n");
          socket.end();
        }
      }
    });
  });
  return { server, seen };
};

let server: Server | undefined;
let dir: string | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server === undefined ? r() : server.close(() => r())));
  server = undefined;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
const listen = async (s: Server): Promise<number> => {
  server = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as { port: number }).port;
};
const tmp = async (): Promise<string> => (dir = await mkdtemp(join(tmpdir(), "devices-")));

describe("an Android device's screen and installs, through a slot's door", () => {
  it("reads the screen as a PNG, byte for byte", async () => {
    const fake = adbd();
    const port = await listen(fake.server);
    expect(await makeAndroidDrive().screencap({ kind: "door", host: "127.0.0.1", port }, 5_000)).toEqual(PNG);
    expect(fake.seen.services).toEqual(["exec:screencap -p"]);
  });

  it("streams a file to the package manager in as many writes as it takes, and answers its Success", async () => {
    const fake = adbd();
    const port = await listen(fake.server);
    const apk = Buffer.alloc(300_000, 7);
    const file = join(await tmp(), "app.apk");
    await writeFile(file, apk);
    expect(await makeAndroidDrive().install({ kind: "door", host: "127.0.0.1", port }, file, apk.length, { grantPermissions: true, timeoutMs: 10_000 })).toBe("Success");
    expect(fake.seen.services).toEqual([`exec:cmd package install -S ${apk.length} -r -t -g`]);
    expect(fake.seen.installed.equals(apk)).toBe(true);
    expect(fake.seen.overlapped).toBe(false);
  });

  it("says the package manager's words when it does not succeed", async () => {
    const fake = adbd({ outcome: "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n" });
    const port = await listen(fake.server);
    const file = join(await tmp(), "app.apk");
    await writeFile(file, Buffer.alloc(10, 1));
    await expect(makeAndroidDrive().install({ kind: "door", host: "127.0.0.1", port }, file, 10, { grantPermissions: false, timeoutMs: 5_000 })).rejects.toMatchObject({ error: { message: expect.stringMatching(/INSTALL_FAILED_INSUFFICIENT_STORAGE/) } });
  });

  it("fails with a host error where nothing answers, and where the device is not a PNG source", async () => {
    await expect(makeAndroidDrive().screencap({ kind: "door", host: "127.0.0.1", port: 1 }, 2_000)).rejects.toMatchObject({ error: { kind: "host" } });
    const refusing = createServer((socket) =>
      socket.on("data", (c: Buffer) => {
        const m = readMessages(c).messages[0];
        if (m?.command === A_CNXN) socket.write(message(A_CNXN, 0x01000001, 4096, Buffer.from("device::\0")));
        if (m?.command === A_OPEN) {
          socket.write(message(A_OKAY, 7, m.arg0));
          socket.write(message(A_WRTE, 7, m.arg0, Buffer.from("/system/bin/sh: screencap: not found\n")));
          socket.write(message(A_CLSE, 7, m.arg0));
        }
      }),
    );
    const port = await listen(refusing);
    await expect(makeAndroidDrive().screencap({ kind: "door", host: "127.0.0.1", port }, 5_000)).rejects.toMatchObject({ error: { message: expect.stringMatching(/did not answer with a PNG/) } });
  });
});

describe("the same, through an adb server", () => {
  it("opens the device's transport and then the service, and reads and writes raw bytes", async () => {
    const fake = adbServer();
    const port = await listen(fake.server);
    expect(await makeAndroidDrive().screencap({ kind: "server", port, serial: "emulator-5554" }, 5_000)).toEqual(PNG);
    expect(fake.seen).toMatchObject({ transport: "host:transport:emulator-5554", service: "exec:screencap -p" });
  });

  it("installs by writing the file after the service opens", async () => {
    const fake = adbServer();
    const port = await listen(fake.server);
    const apk = createHash("sha256").update("x").digest();
    const file = join(await tmp(), "a.apk");
    await writeFile(file, apk);
    expect(await makeAndroidDrive().install({ kind: "server", port, serial: "emulator-5554" }, file, apk.length, { grantPermissions: false, timeoutMs: 5_000 })).toBe("Success");
    expect(fake.seen.received.equals(apk)).toBe(true);
  });

  it("fails with the server's own words for a device it does not know", async () => {
    const port = await listen(adbServer().server);
    await expect(makeAndroidDrive().screencap({ kind: "server", port, serial: "emulator-9999" }, 5_000)).rejects.toMatchObject({ error: { kind: "host", message: expect.stringMatching(/device not found/) } });
  });
});

describe("programs on the broker's machine", () => {
  const run = makeProcess();

  it("answers the exit code and both streams in the order they came", async () => {
    const r = await run(["sh", "-c", "echo out; echo err >&2; exit 3"], { timeoutMs: 5_000 });
    expect(r).toMatchObject({ code: 3, timedOut: false, cancelled: false, truncated: false });
    expect(r.output).toBe("out\nerr\n");
  });

  it("gives the program only the environment it is given on top of the broker's own, and a folder to run in", async () => {
    const cwd = await tmp();
    const r = await run(["sh", "-c", "echo $MAESTRO_CLI_NO_ANALYTICS; pwd"], { timeoutMs: 5_000, cwd, env: { MAESTRO_CLI_NO_ANALYTICS: "true" } });
    expect(r.output.trim().split("\n")).toEqual(["true", cwd]);
  });

  it("can be given only some of the broker's own variables, so a run of a client's flow does not see its settings", async () => {
    process.env["DEVICES_TEST_SECRET"] = "token";
    try {
      const r = await run(["sh", "-c", "echo \"${DEVICES_TEST_SECRET:-none} ${KEPT:-none} ${ADDED:-none}\""], { timeoutMs: 5_000, inherit: ["PATH"], env: { ADDED: "yes" } });
      expect(r.output.trim()).toBe("none none yes");
      process.env["KEPT"] = "kept";
      expect((await run(["sh", "-c", "echo $KEPT"], { timeoutMs: 5_000, inherit: ["PATH", "KEPT"] })).output.trim()).toBe("kept");
    } finally {
      delete process.env["DEVICES_TEST_SECRET"];
      delete process.env["KEPT"];
    }
  });

  it("ends a program at its deadline, with what it printed so far, and the whole group with it", async () => {
    const started = Date.now();
    const r = await run(["sh", "-c", "echo begun; sleep 30 & sleep 30"], { timeoutMs: 300 });
    expect(r).toMatchObject({ timedOut: true, cancelled: false });
    expect(r.output).toContain("begun");
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("stops a program when told to, and never starts one already told", async () => {
    const controller = new AbortController();
    const running = run(["sleep", "30"], { timeoutMs: 60_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await running).toMatchObject({ cancelled: true, timedOut: false });
    expect(await run(["sleep", "30"], { timeoutMs: 60_000, signal: controller.signal })).toMatchObject({ cancelled: true, code: 130 });
  });

  it("says a program that is not there as exit 127", async () => {
    expect(await run(["no-such-program-here"], { timeoutMs: 2_000 })).toMatchObject({ code: 127 });
  });
});

describe("files of uploads and runs", () => {
  it("writes a file in order, hashes it, renames it and lists the leases that have a folder", async () => {
    const root = await tmp();
    const files = makeArtifactFiles(root);
    await files.write("ls-1", "up-1.part", 0, Buffer.from("hello "));
    await files.write("ls-1", "up-1.part", 6, Buffer.from("world"));
    await files.rename("ls-1", "up-1.part", "ar-1.tgz");
    expect(await files.digest("ls-1", "ar-1.tgz")).toEqual({ size: 11, sha256: createHash("sha256").update("hello world").digest("hex") });
    expect((await files.read("ls-1", "ar-1.tgz")).toString()).toBe("hello world");
    expect(await files.leases()).toEqual(["ls-1"]);
    await files.remove("ls-1", "ar-1.tgz");
    expect(await files.exists("ls-1", "ar-1.tgz")).toBe(false);
    await files.remove("ls-1");
    expect(await files.leases()).toEqual([]);
  });

  it("answers whether a path is below a lease's folder, and refuses a lease or a name it did not make", async () => {
    const root = await tmp();
    const files = makeArtifactFiles(root);
    const run = await files.folder("ls-2", "run-1");
    await writeFile(join(run, "a.yaml"), "x");
    expect(await files.exists("ls-2", "run-1/a.yaml")).toBe(true);
    expect(await files.exists("ls-2", "run-1/../../../etc/passwd")).toBe(false);
    expect(await files.exists("ls-2", "../ls-3")).toBe(false);
    await expect(files.write("../x", "a", 0, Buffer.from("x"))).rejects.toMatchObject({ error: { message: expect.stringMatching(/not a lease id/) } });
    await expect(files.write("ls-2", "../a", 0, Buffer.from("x"))).rejects.toMatchObject({ error: { message: expect.stringMatching(/not a file name/) } });
    expect(await readFile(join(run, "a.yaml"), "utf8")).toBe("x");
  });
});

describe("an iOS host over ssh and scp", () => {
  const recorder = () => {
    const argvs: string[][] = [];
    const run = async (argv: readonly string[]): Promise<Finished> => {
      argvs.push([...argv]);
      return { code: argv.includes("fail") ? 1 : 0, output: argv.includes("fail") ? "scp: no such file\nexit" : "ok", timedOut: false, cancelled: false, truncated: false };
    };
    return { argvs, run };
  };

  it("runs a command with ssh's options and the state directory's known_hosts, and copies both ways with scp", async () => {
    const { argvs, run } = recorder();
    const mac = makeMacDrive(await tmp(), run);
    const state = dir ?? "";
    await mac.run("runner@mac.example.com", "echo hi", { timeoutMs: 1000 });
    await mac.copyTo("runner@mac.example.com", "/files/ls-1/ar-1.zip", ".devices-broker/ls-1/ar-1.zip", 1000);
    await mac.copyFrom("runner@mac.example.com", ".devices-broker/ls-1/s.png", "/files/ls-1/s.png", 1000);
    expect(argvs[0]).toEqual(["ssh", ...sshOptions(state), "runner@mac.example.com", "echo hi"]);
    expect(argvs[1]).toEqual(["scp", "-q", ...sshOptions(state), "/files/ls-1/ar-1.zip", "runner@mac.example.com:.devices-broker/ls-1/ar-1.zip"]);
    expect(argvs[2]).toEqual(["scp", "-q", ...sshOptions(state), "runner@mac.example.com:.devices-broker/ls-1/s.png", "/files/ls-1/s.png"]);
    expect(sshOptions(state)).toContain("BatchMode=yes");
  });

  it("fails a copy as a host failure with the last of what scp said", async () => {
    const mac = makeMacDrive(await tmp(), recorder().run);
    await expect(mac.copyTo("runner@mac.example.com", "fail", "x", 1000)).rejects.toMatchObject({ error: { kind: "host", host: "runner@mac.example.com", message: expect.stringMatching(/copy failed \(exit 1\): scp: no such file \| exit/) } });
  });
});

describe("an archive that holds folders no one can enter", () => {
  /** A tar of a folder and a file, every mode removed (`--mode=a-rwx`): what a hostile or careless archive carries. */
  const lockedTar = async (): Promise<{ readonly root: string; readonly archive: string }> => {
    const root = await tmp();
    const src = join(root, "src");
    await mkdir(join(src, "flows", "deep"), { recursive: true });
    await writeFile(join(src, "flows", "deep", "a.yaml"), "appId: x\n---\n- launchApp\n");
    const archive = join(root, "locked.tar");
    const made = await makeProcess()(["tar", "-cf", archive, "--mode=a-rwx", "-C", src, "flows"], { timeoutMs: 10_000 });
    expect(made.code).toBe(0);
    return { root, archive };
  };

  it("unpacks with the broker's flags and the chmod that follows, and the folder can then be deleted", async () => {
    const { root, archive } = await lockedTar();
    const out = join(root, "run-1");
    await mkdir(out);
    const run = makeProcess();
    expect((await run(["tar", "-xf", archive, "-C", out, "--no-same-owner", "--no-same-permissions"], { timeoutMs: 10_000 })).code).toBe(0);
    expect((await run(["chmod", "-R", "u+rwX", out], { timeoutMs: 10_000 })).code).toBe(0);
    expect((await readFile(join(out, "flows", "deep", "a.yaml"), "utf8")).startsWith("appId")).toBe(true);
    // Writable now: an ordinary delete works.
    await rm(out, { recursive: true });
  });

  it("deletes a lease's folder even when it holds a folder of mode 000, which rm alone cannot enter", async () => {
    const root = await tmp();
    const files = makeArtifactFiles(root);
    const run = await files.folder("ls-3", "run-1");
    await mkdir(join(run, "closed", "inner"), { recursive: true });
    await writeFile(join(run, "closed", "inner", "f"), "x");
    await chmod(join(run, "closed", "inner"), 0o000);
    await chmod(join(run, "closed"), 0o000);
    await expect(rm(join(root, "ls-3"), { recursive: true })).rejects.toThrow(/EACCES/);
    await files.remove("ls-3");
    expect(await files.leases()).toEqual([]);
  });

  it("reports a folder that will not go, so the cleanup is logged and not hidden", async () => {
    const root = await tmp();
    const files = makeArtifactFiles(root);
    await files.folder("ls-4", "run-1");
    // Its parent has lost write, which no chmod of the folder's own contents mends: the failure must reach the caller, who logs it.
    await chmod(join(root, "ls-4"), 0o500);
    await expect(files.remove("ls-4", "run-1")).rejects.toThrow(/EACCES/);
    await chmod(join(root, "ls-4"), 0o700);
    expect(await readdir(join(root, "ls-4"))).toEqual(["run-1"]);
  });
});

describe("the broker's start", () => {
  const env = async (extra: Record<string, string>) => ({ DEVICES_STATE_DIR: await tmp(), ...extra });

  it("fails when its outbox folder and the server's differ, and says which, and starts when they are one or only one is set", async () => {
    await expect(buildDeps(await env({ DEVICES_OUTBOX_DIR: "/srv/a", MCP_HTTP_FILES_OUTBOX: "/srv/b" }))).rejects.toThrow(/DEVICES_OUTBOX_DIR \(\/srv\/a\) and MCP_HTTP_FILES_OUTBOX \(\/srv\/b\) differ/);
    await expect(buildDeps(await env({ DEVICES_OUTBOX_DIR: "/srv/a", MCP_HTTP_FILES_OUTBOX: "/srv/a" }))).resolves.toBeDefined();
    await expect(buildDeps(await env({ DEVICES_OUTBOX_DIR: "/srv/a" }))).resolves.toBeDefined();
    await expect(buildDeps(await env({ MCP_HTTP_FILES_OUTBOX: "/srv/b" }))).resolves.toBeDefined();
  });

  it("names the files it hands back with a random part nobody can guess, and finds a free port", async () => {
    const deps = await buildDeps(await env({}));
    const a = deps.drive.random();
    expect(a).toMatch(/^[0-9a-f]{24}$/);
    expect(deps.drive.random()).not.toBe(a);
    const port = await deps.drive.freePort();
    expect(port).toBeGreaterThan(1023);
  });

  it("reads a limit that is wrong as every tool's config failure, not as a crash", async () => {
    const deps = await buildDeps(await env({ DEVICES_FLOW_MAX_SECONDS: "9000" }));
    expect(deps.catalogProblem).toMatch(/DEVICES_FLOW_MAX_SECONDS/);
  });
});
