/**
 * A broker against an in-memory world: four emulator slots on a Linux host, started and stopped
 * through the host's control command, a phone1 simulator and one spawn slot on a Mac. No ssh, no adb,
 * no files. Every name, address and id here is invented.
 */
import { createHash } from "node:crypto";

import type { AndroidHostProbe, Deps, Finished, MacProbe, SimulatorSeen } from "../src/app/ports.js";
import { makeBroker, type AcquireInput, type Broker } from "../src/app/broker.js";
import { DEFAULT_TENANT, instancesOf, isNetworkSerial, type Catalog, type Device, type Tenant } from "../src/domain/catalog.js";
import { DEFAULT_LIMITS, type DriveLimits } from "../src/domain/drive.js";
import { fail, hostError } from "../src/domain/errors.js";
import type { BrokerState } from "../src/domain/state.js";

/** The Linux host's emulators: instances phone1..phone4 on console ports 5554..5560, on one adb server forwarded to the broker. */
export const EMULATORS = ["phone1", "phone2", "phone3", "phone4"] as const;
export const serialOf = (instance: string): string => `emulator-${5554 + 2 * EMULATORS.indexOf(instance as (typeof EMULATORS)[number])}`;

const emulator = (instance: string): Device => ({
  id: serialOf(instance),
  platform: "android",
  host: "emu-1",
  profile: "android-phone",
  mode: "spawn",
  maestro: true,
  adb: { port: 5037, serial: serialOf(instance) },
  tenant: DEFAULT_TENANT,
  instance,
});

export const CATALOG: Catalog = {
  box: "broker-1",
  profiles: { "android-phone": "API 34, 1080x2400", "ios-phone": "iPhone 17 Pro" },
  defaultProfiles: {},
  forms: {},
  clients: { sessionHint: "the output of `show-session-id`", wrappers: { ios: ["sim-run"], android: ["apk-run", "flow-run"], macos: [], windows: [], batocera: [], server: [] } },
  hosts: [
    {
      id: "emu-1",
      label: "emu-1",
      platform: "android",
      ssh: "builder@emu-1.example.com",
      requiresAc: false,
      spawnMax: 4,
      costMiB: 6144,
      reserveMiB: 12288,
      builders: 1,
      control: "/usr/local/bin/emulator-ctl",
      isolates: false,
    },
    { id: "mac-1", label: "mac-1", platform: "ios", ssh: "runner@mac-1.example.com", requiresAc: true, spawnMax: 1, costMiB: 0, reserveMiB: 0, builders: 1, isolates: false },
  ],
  devices: [
    ...EMULATORS.map(emulator),
    { id: "dev-iphone", platform: "ios", host: "mac-1", profile: "ios-phone", mode: "fixed", maestro: true, tenant: DEFAULT_TENANT, simulator: { name: "dev-iphone", type: "iPhone 17 Pro" } },
    { id: "spare-iphone-1", platform: "ios", host: "mac-1", profile: "ios-phone", mode: "spawn", maestro: true, tenant: DEFAULT_TENANT, simulator: { name: "spare-iphone-1", type: "iPhone 17 Pro" } },
    { id: "ci-iphone", platform: "ios", host: "mac-1", profile: "ios-phone", mode: "reserved", maestro: false, tenant: DEFAULT_TENANT, simulator: { name: "ci-iphone", type: "iPhone 17 Pro" }, note: "CI's" },
  ],
};

/**
 * A pool on the same host: four slots of the default tenant, read through their own doors on the
 * broker's loopback, and a guest's slot whose door is the guest's alone, read by its state from the
 * control command. The Mac as above: it does not isolate, so it serves the default tenant only.
 */
export const GUEST: Tenant = "guest:acme";
const slot = (id: string, n: number, tenant: Tenant = DEFAULT_TENANT): Device => ({
  id,
  platform: "android",
  host: "emu-1",
  profile: "android-phone",
  mode: "spawn",
  maestro: true,
  adb: { port: 16100 + n, serial: `127.0.0.1:${16000 + n}` },
  probe: tenant === DEFAULT_TENANT ? { kind: "door", port: 16000 + n } : { kind: "unit" },
  tenant,
  instance: id,
});
export const POOL: Catalog = {
  ...CATALOG,
  hosts: CATALOG.hosts.map((h) => (h.id === "emu-1" ? { ...h, spawnMax: 5, isolates: true, control: "/usr/local/bin/pool-ctl" } : h)),
  devices: [slot("pool1", 0), slot("acmephone", 1, GUEST), slot("pool2", 2), slot("pool3", 3), slot("pool4", 4), ...CATALOG.devices.filter((d) => d.platform === "ios")],
};
export const POOL_SLOTS = ["pool1", "acmephone", "pool2", "pool3", "pool4"] as const;

/**
 * A second system image on one slot: in CATALOG, the first slot (phone1, on emulator-5554) also runs as phone1next;
 * in POOL, the guest's slot (read through its unit) also runs as acmenext. Each on its slot's serial and ports.
 */
const NEXT = "android-next";
const withVariant = (catalog: Catalog, id: string, instance: string): Catalog => ({
  ...catalog,
  profiles: { ...catalog.profiles, [NEXT]: "API 35, 1080x2400" },
  devices: catalog.devices.map((d) => (d.id === id ? { ...d, variants: [{ profile: NEXT, instance }] } : d)),
});
export const VARIANTS: Catalog = withVariant(CATALOG, "emulator-5554", "phone1next");
export const VARIANT_INSTANCES = [...EMULATORS, "phone1next"] as const;
export const POOL_VARIANTS: Catalog = withVariant(POOL, "acmephone", "acmenext");
export const POOL_VARIANT_SLOTS = [...POOL_SLOTS, "acmenext"] as const;

/** A Wear OS watch on phone4's slot (phone4watch), a form of its own: a session may hold it beside a phone. */
export const WATCH: Catalog = {
  ...VARIANTS,
  profiles: { ...VARIANTS.profiles, "wear-os": "Wear OS, round" },
  forms: { "wear-os": "watch" },
  devices: VARIANTS.devices.map((d) => (d.id === serialOf("phone4") ? { ...d, variants: [{ profile: "wear-os", instance: "phone4watch" }] } : d)),
};
export const WATCH_INSTANCES = [...VARIANT_INSTANCES, "phone4watch"] as const;

/**
 * Desktops beside the phones: the Mac's own desktop session (there while its ssh account is logged in),
 * and a Windows VM on the Linux host, started through its control command like an emulator, read by its
 * unit, reached over ssh through the host, and costing more memory than an emulator.
 */
export const VM = "win1";
export const DESKTOPS: Catalog = {
  ...CATALOG,
  profiles: { ...CATALOG.profiles, "mac-desktop": "the Mac's desktop session", "windows-11": "Windows 11, 8 GiB" },
  clients: { ...CATALOG.clients, wrappers: { ...CATALOG.clients.wrappers, macos: ["mac-run"], windows: ["win-run"] } },
  hosts: CATALOG.hosts.map((h) => (h.id === "emu-1" ? { ...h, spawnMax: 5 } : h)),
  devices: [
    ...CATALOG.devices,
    { id: "mac-desktop", platform: "macos", host: "mac-1", profile: "mac-desktop", mode: "fixed", maestro: false, tenant: DEFAULT_TENANT, ssh: { target: "runner@mac-1.example.com" } },
    {
      id: "windows-1",
      platform: "windows",
      host: "emu-1",
      profile: "windows-11",
      mode: "spawn",
      maestro: false,
      probe: { kind: "unit" },
      tenant: DEFAULT_TENANT,
      instance: VM,
      ssh: { target: "tester@127.0.0.1", port: 2222, jump: "builder@emu-1.example.com" },
      costMiB: 16384,
    },
  ],
};
export const DESKTOP_INSTANCES = [...EMULATORS, VM] as const;

/**
 * A Batocera box on the Linux host, mechanically a VM like windows-1 (started through the control command,
 * read by its unit, reached over ssh through the host, at its own memory cost), with an ephemeral mode as
 * its own profile and instance, and a command that writes a PNG of its screen to stdout.
 */
export const BOX = "bato1";
export const BOX_EPHEMERAL = "bato1eph";
export const SCREENSHOT = "grab-screen --format png";
export const BATOCERA: Catalog = {
  ...CATALOG,
  profiles: { ...CATALOG.profiles, batocera: "Batocera, stock image", "batocera-ephemeral": "Batocera, nothing kept on disk" },
  hosts: CATALOG.hosts.map((h) => (h.id === "emu-1" ? { ...h, spawnMax: 5 } : h)),
  devices: [
    ...CATALOG.devices,
    {
      id: "batocera-1",
      platform: "batocera",
      host: "emu-1",
      profile: "batocera",
      mode: "spawn",
      maestro: false,
      probe: { kind: "unit" },
      tenant: DEFAULT_TENANT,
      instance: BOX,
      variants: [{ profile: "batocera-ephemeral", instance: BOX_EPHEMERAL }],
      ssh: { target: "root@127.0.0.1", port: 2223, jump: "builder@emu-1.example.com" },
      screenshot: SCREENSHOT,
      costMiB: 4096,
    },
  ],
};
export const BATOCERA_INSTANCES = [...EMULATORS, BOX, BOX_EPHEMERAL] as const;

/** Throwaway servers for testing what configures a machine: VMs started with their holder's key, reached at a door of their own. */
export const SERVER_1 = "srv1";
export const SERVER_2 = "srv2";
export const SERVERS: Catalog = {
  ...CATALOG,
  profiles: { ...CATALOG.profiles, "debian-13": "Debian 13 as a provider hands it over" },
  hosts: CATALOG.hosts.map((h) => (h.id === "emu-1" ? { ...h, spawnMax: 4 } : h)),
  devices: [
    ...CATALOG.devices,
    ...[SERVER_1, SERVER_2].map((instance, i) => ({
      id: `server-${i + 1}`,
      platform: "server" as const,
      host: "emu-1",
      profile: "debian-13",
      mode: "spawn" as const,
      maestro: false,
      probe: { kind: "unit" as const },
      tenant: DEFAULT_TENANT,
      instance,
      ssh: { target: "deploy@192.0.2.20", port: 2201 + i },
      costMiB: 4096,
    })),
  ],
};
export const SERVER_INSTANCES = [...EMULATORS, SERVER_1, SERVER_2] as const;

/**
 * The Mac's other spares: a tablet and a phone with a paired watch, each on a profile of its own that a
 * request must name, since `ios-phone` is what a request that names none gets. `spawnMax` is the Mac's.
 */
export const GEAR = (spawnMax = 1): Catalog => ({
  ...CATALOG,
  profiles: { ...CATALOG.profiles, "ios-tablet": "iPad Pro 13-inch", "ios-watch": "iPhone 17 Pro with an Apple Watch" },
  defaultProfiles: { ios: "ios-phone" },
  forms: {},
  hosts: CATALOG.hosts.map((h) => (h.id === "mac-1" ? { ...h, spawnMax } : h)),
  devices: [
    ...CATALOG.devices,
    { id: "spare-ipad-1", platform: "ios", host: "mac-1", profile: "ios-tablet", mode: "spawn", maestro: true, tenant: DEFAULT_TENANT, simulator: { name: "spare-ipad-1", type: "iPad Pro 13-inch (M5)" } },
    {
      id: "spare-watch-1",
      platform: "ios",
      host: "mac-1",
      profile: "ios-watch",
      mode: "spawn",
      maestro: true,
      tenant: DEFAULT_TENANT,
      simulator: { name: "spare-watch-1", type: "iPhone 17 Pro", watch: { name: "spare-watch-1-watch", type: "Apple Watch Series 12 (46mm)" } },
    },
  ],
});

/**
 * Emulators that are containers on a host the broker cannot ssh into: its control command runs on the broker's own
 * machine (no `ssh` on the host), and each slot is a network device, `<IPv4>:<port>`, that the broker's adb server sees
 * only once the broker has connected it.
 */
export const NETWORK_INSTANCES = ["cloud1", "cloud2"] as const;
export const NETWORK_SERIALS = ["192.0.2.11:5555", "192.0.2.12:5555"] as const;
export const NETWORK: Catalog = {
  ...CATALOG,
  hosts: [{ id: "cloud-1", label: "cloud-1", platform: "android", requiresAc: false, spawnMax: 2, costMiB: 0, reserveMiB: 0, builders: 1, control: "/usr/local/bin/cloud-ctl", isolates: false }],
  devices: NETWORK_INSTANCES.map((instance, i) => ({
    ...emulator(instance),
    id: NETWORK_SERIALS[i] ?? "",
    host: "cloud-1",
    adb: { port: 5037, serial: NETWORK_SERIALS[i] ?? "" },
  })),
};

/** What an emulator instance is doing: stopped, booting (adb lists it offline), a booted device, or failed (systemd gave up on its unit). */
export type EmulatorState = "stopped" | "booting" | "device" | "failed";

export type World = {
  android: AndroidHostProbe | "down";
  mac: Omit<MacProbe, "simulators"> | "down";
  simulators: SimulatorSeen[];
  /** Watches paired with phones, by UDID. */
  pairs: { watch: string; phone: string }[];
  emulators: Record<string, EmulatorState>;
  /** systemd's Result for a failed instance, printed after its state by the control command (`timeout`); none prints two columns. */
  results: Record<string, string>;
  /** A start the control command refuses, e.g. the service behind it missing. */
  startFails: boolean;
  /** The network devices the adb server has connected, stale ones included: a connected serial is listed once its emulator runs. */
  connected: Set<string>;
  /** The adb server refuses to connect or to disconnect a network device. */
  connectFails: boolean;
  disconnectFails: boolean;
  /** Holds every stop until it resolves: a stop takes a while (the snapshot is saved). */
  stopGate: Promise<void> | undefined;
  calls: string[];
  saved: BrokerState | undefined;
  clock: number;
  /** The driving tools' world: files on the broker, what ran on the Mac, what Maestro and the device answered. */
  drive: DriveWorld;
};

export type DriveWorld = {
  limits: DriveLimits;
  /** The broker's files, by `<lease>/<file>`. An uploaded archive is JSON `{ names, types? }` here, which the fake tar and unzip list. */
  files: Map<string, Buffer>;
  /** What the broker ran on its own machine, as one line each. */
  processes: string[];
  /** The arguments and environment of each Maestro run on the broker, and the folder it ran in. */
  maestro: { argv: string[]; env: Record<string, string>; inherit: readonly string[] | undefined; cwd: string; files: string[] }[];
  /** What Maestro does on the broker: its output and exit code, held until `gate` is released (or the run is cancelled). */
  maestroResult: { code: number; output: string };
  maestroGate: Promise<void> | undefined;
  /** What ran on the Mac over ssh, one command each, and what was copied to and from it. */
  remote: string[];
  copies: string[];
  /** What the Mac's Maestro does. */
  macMaestro: { code: number; output: string };
  macMaestroGate: Promise<void> | undefined;
  /** A Mac command containing this text fails with that exit code and output. */
  macFails: { when: string; code: number; output: string } | undefined;
  /** What the broker installed or captured on an Android device, and what the package manager says. */
  installs: string[];
  installResult: string | "fail";
  screenFails: boolean;
  outbox: Map<string, Buffer>;
  /** What the broker logged, and a cleanup that fails with this text. */
  logs: string[];
  removeFails: string | undefined;
};

export const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export const makeDriveWorld = (): DriveWorld => ({
  limits: DEFAULT_LIMITS,
  files: new Map(),
  processes: [],
  maestro: [],
  maestroResult: { code: 0, output: "Running on 127.0.0.1\n  Launch app \"com.example.app\"... COMPLETED\n  Tap on \"Sign in\"... COMPLETED\n" },
  maestroGate: undefined,
  remote: [],
  copies: [],
  macMaestro: { code: 0, output: "  Launch app \"com.example.app\"... COMPLETED\n" },
  macMaestroGate: undefined,
  macFails: undefined,
  installs: [],
  installResult: "Success",
  screenFails: false,
  outbox: new Map(),
  logs: [],
  removeFails: undefined,
});

export const makeWorld = (instances: readonly string[] = EMULATORS): World => ({
  android: { memAvailableMiB: 40_000, load: 1 },
  mac: { onAc: true, ciBusy: false, load: 2, desktop: false },
  simulators: [{ name: "dev-iphone", udid: "11111111-2222-4333-8444-555555555555", state: "Shutdown" }],
  pairs: [],
  emulators: Object.fromEntries(instances.map((i) => [i, "stopped"])),
  results: {},
  startFails: false,
  connected: new Set(),
  connectFails: false,
  disconnectFails: false,
  stopGate: undefined,
  calls: [],
  saved: undefined,
  clock: 1_790_000_000_000,
  drive: makeDriveWorld(),
});

/** Every emulator that is booting finishes its boot. */
export const bootAll = (world: World): void => {
  for (const [i, st] of Object.entries(world.emulators)) if (st === "booting") world.emulators[i] = "device";
};

/** What the control command's `status` says of each instance. */
const unitStates = (world: World): Record<string, string> =>
  Object.fromEntries(Object.entries(world.emulators).map(([i, st]) => [i, st === "stopped" ? "inactive" : st === "booting" ? "activating" : st === "failed" ? "failed" : "active"]));

/** The serial an instance runs on: its slot's, whichever of the slot's variants it is. */
const serialIn = (catalog: Catalog, instance: string): string => catalog.devices.find((d) => instancesOf(d).includes(instance))?.adb?.serial ?? serialOf(instance);

const done = (output = "", code = 0): Finished => ({ code, output, timedOut: false, cancelled: false, truncated: false });

/** Waits for a gate, or for the run to be cancelled: what a long Maestro run does when its lease ends. */
const until = (gate: Promise<void> | undefined, signal: AbortSignal | undefined): Promise<boolean> =>
  gate === undefined
    ? Promise.resolve(false)
    : new Promise((resolve) => {
        if (signal?.aborted === true) return resolve(true);
        signal?.addEventListener("abort", () => resolve(true), { once: true });
        void gate.then(() => resolve(false));
      });

const listing = (bytes: Buffer): { names: string[]; types: string[]; sizes: number[] } => {
  const parsed = JSON.parse(bytes.toString("utf8")) as { names: string[]; types?: string[]; sizes?: number[] };
  return { names: parsed.names, types: parsed.types ?? parsed.names.map((n) => (n.endsWith("/") ? "d" : "-")), sizes: parsed.sizes ?? parsed.names.map(() => 100) };
};

/** The driving tools' ports against the world's files and answers; the pieces are as small as their ports. */
const driveFor = (world: World): Deps["drive"] => {
  const d = world.drive;
  const counters = { ar: 0, up: 0 };
  let port = 40000;
  const fileKey = (lease: string, file: string) => `${lease}/${file}`;
  /** Folders a fake extraction made: `<lease>/<folder>` -> the names inside. */
  const folders = new Map<string, string[]>();
  const byPath = (path: string): Buffer | undefined => d.files.get(path.replace(/^\/files\//, ""));
  return {
    get limits() {
      return d.limits;
    },
    maestro: "maestro",
    freePort: async () => ++port,
    nextId: (prefix) => `${prefix}-${++counters[prefix]}`,
    random: () => "rand",
    files: {
      folder: async (lease, sub) => `/files/${lease}${sub === undefined ? "" : `/${sub}`}`,
      pathOf: (lease, file) => `/files/${fileKey(lease, file)}`,
      write: async (lease, file, offset, bytes) => {
        const had = offset === 0 ? Buffer.alloc(0) : (d.files.get(fileKey(lease, file)) ?? Buffer.alloc(0));
        d.files.set(fileKey(lease, file), Buffer.concat([had.subarray(0, offset), Buffer.from(bytes)]));
      },
      digest: async (lease, file) => {
        const bytes = d.files.get(fileKey(lease, file)) ?? Buffer.alloc(0);
        return { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      },
      rename: async (lease, from, to) => {
        const bytes = d.files.get(fileKey(lease, from));
        if (bytes !== undefined) d.files.set(fileKey(lease, to), bytes);
        d.files.delete(fileKey(lease, from));
      },
      read: async (lease, file) => d.files.get(fileKey(lease, file)) ?? fail(hostError("files", `no ${file}`)),
      exists: async (lease, rel) => {
        const [folder = "", ...rest] = rel.split("/");
        const names = folders.get(fileKey(lease, folder));
        const path = rest.join("/");
        return names !== undefined && (path === "." || path === "" || names.some((n) => n === path || n.startsWith(`${path}/`)));
      },
      remove: async (lease, sub) => {
        if (d.removeFails !== undefined) return fail(hostError("files", d.removeFails));
        for (const key of [...d.files.keys(), ...folders.keys()]) if (sub === undefined ? key.startsWith(`${lease}/`) : key === fileKey(lease, sub) || key.startsWith(`${fileKey(lease, sub)}/`)) (d.files.delete(key), folders.delete(key));
        d.processes.push(`remove ${lease}${sub === undefined ? "" : `/${sub}`}`);
      },
      leases: async () => [...new Set([...d.files.keys()].map((k) => k.split("/")[0] ?? ""))],
    },
    outbox: {
      save: async (name, bytes) => {
        d.outbox.set(name, Buffer.from(bytes));
        return { path: `/outbox/${name}`, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
      },
    },
    android: {
      install: async (reach, file, size, options) => {
        const where = reach.kind === "door" ? `door ${reach.port}` : `adb ${reach.port}/${reach.serial}`;
        d.installs.push(`${where} ${file} ${size}${options.grantPermissions ? " -g" : ""}`);
        return d.installResult === "fail" ? fail(hostError(where, "Failure [INSTALL_FAILED_OLDER_SDK]")) : d.installResult;
      },
      screencap: async (reach) => (d.screenFails ? fail(hostError("screencap", "the device did not answer with a PNG")) : (d.installs.push(`screencap ${reach.kind === "door" ? reach.port : reach.serial}`), PNG_BYTES)),
    },
    mac: {
      run: async (target, command, options) => {
        d.remote.push(command);
        if (d.macFails !== undefined && command.includes(d.macFails.when)) return done(d.macFails.output, d.macFails.code);
        if (command.includes("maestro --device")) {
          const cancelled = await until(d.macMaestroGate, options.signal);
          return cancelled ? { ...done("partial output\n", 130), cancelled: true } : done(d.macMaestro.output, d.macMaestro.code);
        }
        if (command.includes("xcrun simctl install")) return done("com.example.app\n");
        if (command.includes("test -e") && command.includes("missing.yaml")) return done("", 44);
        void target;
        return done();
      },
      copyTo: async (target, local, remote) => void d.copies.push(`to ${target}:${remote} <- ${local}`),
      copyFrom: async (target, remote, local) => {
        d.copies.push(`from ${target}:${remote} -> ${local}`);
        d.files.set(local.replace(/^\/files\//, ""), PNG_BYTES);
      },
    },
    process: async (argv, options) => {
      d.processes.push(argv.join(" "));
      const [cmd = "", a = "", path = ""] = argv;
      if (cmd === "maestro") {
        const cancelled = await until(d.maestroGate, options.signal);
        d.maestro.push({ argv: [...argv], env: { ...options.env }, inherit: options.inherit, cwd: options.cwd ?? "", files: [...(folders.get(options.cwd?.replace(/^\/files\//, "") ?? "") ?? [])] });
        return cancelled ? { ...done("partial output\n", 130), cancelled: true } : done(d.maestroResult.output, d.maestroResult.code);
      }
      const empty = Buffer.from('{"names":[]}');
      if (cmd === "tar" && a === "-tf") return done(`${listing(byPath(path) ?? empty).names.join("\n")}\n`);
      if (cmd === "tar" && a === "--numeric-owner") {
        const l = listing(byPath(argv[3] ?? "") ?? empty);
        return done(`${l.names.map((n, i) => `${l.types[i]}rw-r--r-- 0/0 ${l.sizes[i]} 2026-12-18 10:00 ${n}`).join("\n")}\n`);
      }
      if (cmd === "unzip" && a === "-Z1") return done(`${listing(byPath(path) ?? empty).names.join("\n")}\n`);
      if (cmd === "unzip" && a === "-Z") {
        const l = listing(byPath(path) ?? empty);
        return done(`Archive:  x\n${l.names.map((n, i) => `${l.types[i]}rw-r--r--  3.0 unx ${String(l.sizes[i]).padStart(8)} tx defN 26-Dec-18 10:00 ${n}`).join("\n")}\n${l.names.length} files, ${l.sizes.reduce((x, y) => x + y, 0)} bytes uncompressed, 10 bytes compressed:  50%\n`);
      }
      if (cmd === "chmod") return done();
      if ((cmd === "tar" && a === "-xf") || (cmd === "unzip" && a === "-q")) {
        const from = cmd === "tar" ? path : (argv[3] ?? "");
        const into = cmd === "tar" ? (argv[4] ?? "") : (argv[5] ?? "");
        folders.set(into.replace(/^\/files\//, ""), listing(byPath(from) ?? Buffer.from('{"names":[]}')).names);
        return done();
      }
      return done("", 127);
    },
  };
};

export const depsFor = (world: World, catalog: Catalog = CATALOG): Deps => ({
  catalog,
  drive: driveFor(world),
  hosts: {
    probeAndroid: async () =>
      world.android === "down" ? fail(hostError("builder@emu-1.example.com", "exit 255: timed out")) : { ...world.android, emulators: unitStates(world), results: { ...world.results } },
    probeMac: async () => (world.mac === "down" ? fail(hostError("runner@mac-1.example.com", "exit 255: timed out")) : { ...world.mac, simulators: [...world.simulators] }),
    // As the Mac does it: a simulator of the name is reused, a missing one created (UDIDs ...0001, ...0002 in
    // order of creation), and a watch paired with its phone unless it already is.
    createSimulator: async (_host, spec) => {
      const made = (name: string): string => {
        const seen = world.simulators.find((x) => x.name === name);
        if (seen !== undefined) return seen.udid;
        world.calls.push(`create ${name}`);
        const udid = `AAAAAAAA-0000-0000-0000-${String(world.simulators.filter((x) => x.udid.startsWith("AAAAAAAA")).length + 1).padStart(12, "0")}`;
        world.simulators.push({ name, udid, state: "Shutdown" });
        return udid;
      };
      const udid = made(spec.name);
      if (spec.watch === undefined) return { udid };
      const watchUdid = made(spec.watch.name);
      if (!world.pairs.some((p) => p.watch === watchUdid && p.phone === udid)) {
        world.calls.push(`pair ${spec.watch.name} ${spec.name}`);
        world.pairs.push({ watch: watchUdid, phone: udid });
      }
      return { udid, watchUdid };
    },
    shutdownSimulator: async (_host, udid) => void world.calls.push(`shutdown ${udid}`),
    resetSimulator: async (_host, udid) => void world.calls.push(`reset ${udid}`),
    deleteSimulator: async (_host, udid) => void world.calls.push(`delete ${udid}`),
    startEmulator: async (_host, instance, key) => {
      if (world.startFails) return fail(hostError("emu-1", "emulator-ctl: no answer from its service"));
      world.calls.push(key === undefined ? `start ${instance}` : `start ${instance} with ${key}`);
      // As the host's side does: a failed unit is reset before it starts, so status does not report the earlier failure.
      if (world.emulators[instance] === "stopped" || world.emulators[instance] === "failed") world.emulators[instance] = "booting";
      delete world.results[instance];
    },
    stopEmulator: async (_host, instance) => {
      world.calls.push(`stop ${instance}`);
      await world.stopGate;
      // Stopping a failed unit clears it.
      world.emulators[instance] = "stopped";
      delete world.results[instance];
    },
    emulatorStates: async () => (world.android === "down" ? fail(hostError("builder@emu-1.example.com", "exit 255: timed out")) : unitStates(world)),
  },
  // A slot's door answers only while its emulator (any of its variants) runs, and says booted once it has.
  door: {
    bootCompleted: async (port) => {
      const d = catalog.devices.find((x) => x.probe?.kind === "door" && x.probe.port === port);
      return d !== undefined && instancesOf(d).some((i) => world.emulators[i] === "device");
    },
    clearUserApps: async (port) => {
      world.calls.push(`clear door ${port}`);
      return 1;
    },
  },
  adb: {
    // An emulator registers itself with the server; a network device is listed only while the server has it connected.
    devices: async () =>
      Object.entries(world.emulators)
        .filter(([, st]) => st === "booting" || st === "device")
        .map(([i, st]) => ({ serial: serialIn(catalog, i), state: st === "device" ? "device" : "offline" }))
        .filter((d) => !isNetworkSerial(d.serial) || world.connected.has(d.serial)),
    connect: async (_port, serial) => {
      world.calls.push(`connect ${serial}`);
      const up = Object.entries(world.emulators).some(([i, st]) => serialIn(catalog, i) === serial && (st === "booting" || st === "device"));
      if (world.connectFails || !up) return fail(hostError(`adb 5037/${serial}`, `failed to connect to '${serial}': Connection refused`));
      world.connected.add(serial);
    },
    disconnect: async (_port, serial) => {
      world.calls.push(`disconnect ${serial}`);
      if (world.disconnectFails) return fail(hostError(`adb 5037/${serial}`, `error: no such device '${serial}'`));
      world.connected.delete(serial);
    },
    bootCompleted: async (_port, serial) => Object.entries(world.emulators).some(([i, st]) => serialIn(catalog, i) === serial && st === "device"),
    clearUserApps: async (_port, serial) => {
      world.calls.push(`clear ${serial}`);
      return 1;
    },
  },
  store: {
    load: async () => world.saved,
    save: async (s) => {
      world.saved = s;
    },
  },
  now: () => world.clock,
  sleep: async (ms) => {
    world.clock += ms;
  },
  log: (line) => void world.drive.logs.push(line),
});

/** The broker as one tenant calls it: every use case with that caller's tenant filled in, as the MCP layer does. */
export const as = (broker: Broker, tenant: Tenant) => ({
  acquire: (i: Omit<AcquireInput, "tenant">) => broker.acquire({ ...i, tenant }),
  wait: (i: Omit<Parameters<Broker["wait"]>[0], "tenant">) => broker.wait({ ...i, tenant }),
  renew: (i: Omit<Parameters<Broker["renew"]>[0], "tenant">) => broker.renew({ ...i, tenant }),
  pause: (i: Omit<Parameters<Broker["pause"]>[0], "tenant">) => broker.pause({ ...i, tenant }),
  resume: (i: Omit<Parameters<Broker["resume"]>[0], "tenant">) => broker.resume({ ...i, tenant }),
  release: (i: Omit<Parameters<Broker["release"]>[0], "tenant">) => broker.release({ ...i, tenant }),
  report: (i: Omit<Parameters<Broker["report"]>[0], "tenant">) => broker.report({ ...i, tenant }),
  clear: (i: Omit<Parameters<Broker["clear"]>[0], "tenant">) => broker.clear({ ...i, tenant }),
  uploadBegin: (i: Omit<Parameters<Broker["uploadBegin"]>[0], "tenant">) => broker.uploadBegin({ ...i, tenant }),
  uploadChunk: (i: Omit<Parameters<Broker["uploadChunk"]>[0], "tenant">) => broker.uploadChunk({ ...i, tenant }),
  uploadCommit: (i: Omit<Parameters<Broker["uploadCommit"]>[0], "tenant">) => broker.uploadCommit({ ...i, tenant }),
  installApp: (i: Omit<Parameters<Broker["installApp"]>[0], "tenant">) => broker.installApp({ ...i, tenant }),
  runFlow: (i: Omit<Parameters<Broker["runFlow"]>[0], "tenant">) => broker.runFlow({ ...i, tenant }),
  screenshot: (i: Omit<Parameters<Broker["screenshot"]>[0], "tenant">) => broker.screenshot({ ...i, tenant }),
  status: (i: { readonly session?: string }) => broker.status({ ...i, tenant }),
  healthCheck: () => broker.healthCheck(tenant),
  tick: broker.tick,
  state: broker.state,
});

export const rawBrokerFor = (world: World, catalog: Catalog = CATALOG): Broker => makeBroker(depsFor(world, catalog));

/** The broker as the default tenant calls it. */
export const brokerFor = (world: World, catalog: Catalog = CATALOG) => as(rawBrokerFor(world, catalog), DEFAULT_TENANT);

/** Lets the after-lease work (reset, shutdown, stop) that runs in the background finish. */
export const settled = () => new Promise((r) => setTimeout(r, 10));
