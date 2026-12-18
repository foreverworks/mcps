/**
 * What may exist, as the deployment's catalog file declares it: the hosts that
 * carry phones or builds, the devices on them, and the profiles an agent can
 * ask for. Nothing here says who holds what; that is the broker's state.
 */

/**
 * What a device is: a phone (an iOS simulator, an Android emulator), a desktop (a Mac's desktop
 * session, a Windows machine), a console (a Batocera retro-gaming box) or a server (a throwaway Linux
 * VM, for testing what configures a machine). A phone is reached through its host's tooling; every
 * other device over ssh, at an address of its own.
 */
export type Platform = "ios" | "android" | "macos" | "windows" | "batocera" | "server";

export const PLATFORMS: readonly Platform[] = ["ios", "android", "macos", "windows", "batocera", "server"];

/** The platforms whose devices their holder reaches over ssh, each at its own address, on whatever host carries it. */
export type SshPlatform = "macos" | "windows" | "batocera" | "server";

export const SSH_PLATFORMS: readonly SshPlatform[] = ["macos", "windows", "batocera", "server"];

export const reachedOverSsh = (p: Platform): p is SshPlatform => (SSH_PLATFORMS as readonly Platform[]).includes(p);

/**
 * Whether a lease on this platform brings its holder's own ssh key: a server is started with the
 * public half authorised on it (the control command's `start <instance> <key>`), so only the holder
 * of the private half gets in, and the key opens nothing once the server is gone.
 */
export const takesKey = (p: Platform): boolean => p === "server";

/**
 * An OpenSSH public key as a holder passes it, `<type> <base64>` and an optional comment, which the broker
 * drops: only the two fields reach a control command, so nothing in it can be read twice by a shell.
 */
export const SSH_PUBLIC_KEY = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com|ssh-rsa) ([A-Za-z0-9+/]{40,2000}={0,3})(?: [^\r\n]{0,200})?$/;

/** The key's type and base64, its comment dropped; undefined when it is not a public key. */
export const publicKey = (text: string): string | undefined => {
  const m = SSH_PUBLIC_KEY.exec(text.trim());
  return m === null ? undefined : `${m[1]} ${m[2]}`;
};

/**
 * Whom a device serves: `default` (the deployment's own agents) or `guest:<id>` (another workspace). A
 * caller's tenant comes from its token (domain/tenant.ts), never from what it claims, and it sees,
 * leases, releases, reports and clears only its own tenant's devices.
 */
export type Tenant = string;

export const DEFAULT_TENANT: Tenant = "default";

/** A guest's id: what follows `guest-` in its token's client label, and `guest:` in its tenant. */
export const GUEST_ID = /^[a-z][a-z0-9]{1,15}$/;

/** A tenant name a catalog may use: the default tenant, or a guest by its id. */
export const TENANT = new RegExp(`^(default|guest:${GUEST_ID.source.slice(1, -1)})$`);

export type Host = {
  /** Stable id, used in builder names and in status: "linux-1", "mac-1". */
  readonly id: string;
  readonly label: string;
  /**
   * The platform its phones and builds are for, which also decides how it is probed: `ios` (a Mac:
   * simulators, power, a desktop session) or `android` (a Linux host: memory, its control command).
   * A device reached over ssh may sit on either.
   */
  readonly platform: Platform;
  /**
   * The ssh target the broker reaches it at (`user@host`), with no password prompt. Absent on an android
   * host with a `control` command that the broker runs on its own machine instead (the command drives a
   * host the broker cannot ssh into, through whatever API that host offers). Every other host has one.
   */
  readonly ssh?: string;
  /** A laptop: nothing is spawned and nothing is built on it while it runs on battery. */
  readonly requiresAc: boolean;
  /** How many spawned devices may run on it at once. */
  readonly spawnMax: number;
  /** What one spawned device costs, for the memory check (MiB; 0 = no check). */
  readonly costMiB: number;
  /** MemAvailable that must remain after a spawn (MiB; 0 = no check). */
  readonly reserveMiB: number;
  /** Build slots; 0 means the host builds nothing through the broker. */
  readonly builders: number;
  /**
   * The command that starts and stops the host's emulators, run over ssh as `<control> start|stop <instance>`,
   * and as `<control> status` (one `<instance> <state>` line each, a failed unit's followed by systemd's
   * Result) by every probe. On a host with no `ssh` it runs on the broker's own machine, as an argv, and its
   * `probe` call answers for the whole probe (memory, load, status). The README states the contract; the broker's
   * account needs no other privilege.
   */
  readonly control?: string;
  /**
   * Whether a device on this host is isolated from the host and from every other device on it (a uid
   * and a network namespace each, say). A host that does not isolate (a Mac simulator runs with the
   * Mac's network and identity) serves the default tenant only.
   */
  readonly isolates: boolean;
};

/**
 * How an Android device is addressed by its HOLDER: an adb server port and a serial on it, where the
 * holder's tools run (the broker's machine for the default tenant, a guest's own machine for a guest).
 * The broker never dials it for a device with a probe (below): for a guest slot it names the guest's side.
 */
export type AdbAddress = {
  readonly port: number;
  readonly serial: string;
};

/** A slot's adbd as the broker dials it: an IPv4 address and a port. */
export type AdbdAddress = {
  readonly host: string;
  readonly port: number;
};

/** An Android serial that is `<IPv4>:<port>`. */
const NETWORK_SERIAL = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/;

/**
 * Whether a serial names a device on the network (`192.0.2.7:5555`), which the adb server only sees once
 * `adb connect` has attached it, rather than an emulator that registers itself (`emulator-5554`).
 */
export const isNetworkSerial = (serial: string): boolean => {
  const m = NETWORK_SERIAL.exec(serial);
  if (m === null) return false;
  const port = Number(m[5]);
  return m.slice(1, 5).every((octet) => Number(octet) <= 255) && port >= 1 && port <= 65535;
};

/**
 * How the BROKER tells that an emulator it started has booted, and resets one after a dirty lease:
 *   - `door`: the slot's own adbd, on this port of the broker's loopback (a tunnel to that one device):
 *     `sys.boot_completed` through the same path its holder uses, and `pm clear` through it.
 *   - `unit`: the host's control command reports the instance `active`, which it must do only once the
 *     device has booted. For a slot whose door the broker cannot reach.
 *   - absent: the adb server on the broker's loopback at `adb.port` (emulators on a shared adb server). A serial
 *     that is a network address is connected to that server by the broker while it waits for the boot, and
 *     disconnected after the stop (`isNetworkSerial`).
 */
export type Probe = { readonly kind: "door"; readonly port: number } | { readonly kind: "unit" };

/**
 * How a device of an SSH_PLATFORMS platform (a desktop, a Batocera box) is reached by its HOLDER: an ssh
 * destination (`user@host`), its port when not 22, a host to jump through when the machine is only
 * reachable from there (a VM on its host's loopback), and a second port the same machine may answer on
 * (a fresh server's sshd listens on 22 until its configuration moves it), tried when `port` does not answer.
 */
export type SshAddress = {
  readonly target: string;
  readonly port?: number;
  readonly fallbackPort?: number;
  readonly jump?: string;
};

/** A watch simulator paired with a phone simulator, e.g. "Apple Watch Series 12 (46mm)". */
export type WatchSpec = {
  readonly name: string;
  readonly type: string;
};

/** How an iOS simulator is named and, for a spawned one, made. */
export type SimulatorSpec = {
  readonly name: string;
  /** The device type `simctl create` takes, e.g. "iPhone 17 Pro". */
  readonly type: string;
  /**
   * A watch the broker creates beside it on the newest watchOS runtime and pairs with it (`simctl pair`):
   * one device to its holder, shut down, reset and deleted with the phone.
   */
  readonly watch?: WatchSpec;
};

/** Another system image on an emulator slot: its own instance, on the slot's serial, adb port and probe. */
export type SlotVariant = { readonly profile: string; readonly instance: string };

/** What a device runs for a lease: a profile, and on an emulator slot the instance that is it. */
export type Variant = { readonly profile: string; readonly instance?: string };

export type DeviceMode =
  /** Exists and stays; leased as it is. */
  | "fixed"
  /** A declared slot the broker starts on demand and stops after use: an emulator, a spare simulator. */
  | "spawn"
  /** Known, so status can show it, and never leased. */
  | "reserved";

export type Device = {
  /** Stable id: the serial, the simulator's name, "pool-<entry>". */
  readonly id: string;
  readonly platform: Platform;
  readonly host: string;
  readonly profile: string;
  readonly mode: DeviceMode;
  /** Whether a Maestro flow can drive it, as the catalog says. */
  readonly maestro: boolean;
  readonly adb?: AdbAddress;
  /** How the broker reads its boot and resets it, when not through the adb server at `adb.port`. */
  readonly probe?: Probe;
  /**
   * Where the broker itself dials the slot's adbd (adb's device protocol, no key: `ro.adb.secure=0`) to drive it:
   * install_app, screenshot and run_flow. For a slot whose `adb` address is its holder's (a door attached to a hub
   * the broker cannot reach) but whose adbd answers the broker's network at `host:port`.
   */
  readonly adbd?: AdbdAddress;
  /** Whom it serves. */
  readonly tenant: Tenant;
  /**
   * A started slot's instance (an emulator's AVD, a VM), which the host's control command starts and
   * stops: its default variant.
   */
  readonly instance?: string;
  /**
   * An emulator slot's other system images: each another instance on the same serial, adb port and probe,
   * started instead of `instance` for a lease that asks for its profile. Only one of a slot's instances runs at a time.
   */
  readonly variants?: readonly SlotVariant[];
  readonly simulator?: SimulatorSpec;
  /** Where its holder reaches it over ssh. Required for the SSH_PLATFORMS, and only for them. */
  readonly ssh?: SshAddress;
  /**
   * A device reached over ssh: one line its holder runs on it, over `ssh`, that writes a PNG of its screen
   * to stdout. The catalog's, never the broker's: what grabs a screen depends on what the device runs.
   */
  readonly screenshot?: string;
  /** A spawn slot that costs its host more or less than the host's `costMiB` (a VM beside emulators). */
  readonly costMiB?: number;
  /** One line shown in status: why it is reserved, what it is for. */
  readonly note?: string;
};

/**
 * What the deployment tells its agents about its own clients, for tool descriptions and answers only:
 * where a session finds its id, and the commands that take and renew a lease for their user.
 */
export type Clients = {
  /** Where an agent on this deployment finds its session id, e.g. "the output of `show-session-id`". */
  readonly sessionHint?: string;
  /** Commands that use a lease of that platform and acquire one when their session holds none. */
  readonly wrappers: Readonly<Record<Platform, readonly string[]>>;
};

export type Catalog = {
  /** The machine this broker runs on, named in status. */
  readonly box: string;
  readonly hosts: readonly Host[];
  readonly devices: readonly Device[];
  /** Profile -> what it is, e.g. "ios-phone" -> "iPhone 17 Pro, newest runtime, 402x874 pt". */
  readonly profiles: Readonly<Record<string, string>>;
  /**
   * The profile a request that names none gets, per platform. A device on any other profile (a tablet, a
   * phone with a watch) is then handed only to a request that asks for it by name, so a wrapper that asks
   * for "a phone" never lands on one. A platform with none here: any of its devices, on its own profile.
   */
  readonly defaultProfiles: Readonly<Partial<Record<Platform, string>>>;
  /**
   * Profile -> its form, for a profile that is not its platform's usual device: "watch" for a Wear OS
   * watch. A session holds one device per platform and form, so a phone and the watch it pairs with
   * are leased together; a profile not named here is the usual device.
   */
  readonly forms: Readonly<Record<string, string>>;
  readonly clients: Clients;
};

export const NO_CLIENTS: Clients = { wrappers: { ios: [], android: [], macos: [], windows: [], batocera: [], server: [] } };

/** A catalog with nothing in it: the broker answers, and every request is unavailable with this reason. */
export const emptyCatalog = (box: string): Catalog => ({ box, hosts: [], devices: [], profiles: {}, defaultProfiles: {}, forms: {}, clients: NO_CLIENTS });

/** The form of a profile: the catalog's word for it, else the platform's usual device. */
export const USUAL_FORM = "usual";
export const formOf = (catalog: Catalog, profile: string | undefined): string => (profile === undefined ? undefined : catalog.forms[profile]) ?? USUAL_FORM;

/** The profile a request for this platform asks for: its own, else the platform's default, if the catalog names one. */
export const profileWanted = (catalog: Catalog, platform: Platform, profile: string | undefined): string | undefined => profile ?? catalog.defaultProfiles[platform];

/** Every wrapper the catalog names, every platform, each once. */
export const allWrappers = (clients: Clients): readonly string[] => [...new Set(PLATFORMS.flatMap((p) => clients.wrappers[p]))];

/** The builder resource on a host: one name per host, its slots counted by leases. */
export const builderId = (platform: Platform, host: string): string => `builder:${platform}@${host}`;

export const hostOf = (catalog: Catalog, id: string): Host | undefined => catalog.hosts.find((h) => h.id === id);

export const deviceOf = (catalog: Catalog, id: string): Device | undefined => catalog.devices.find((d) => d.id === id);

/** The platforms whose spawn slots the host's control command starts and stops: emulators and VMs. */
const STARTED: readonly Platform[] = ["android", "windows", "batocera", "server"];

/**
 * The platforms whose spawn slots are VMs: no adb, so a boot is read from the unit, through a host whose
 * probe reads the control command. A Batocera box and a server are ones whose stop throws them away (the
 * README's contract).
 */
const VMS: readonly Platform[] = ["windows", "batocera", "server"];

/**
 * A slot the broker starts through its host's control command for a lease and stops after it: a spawned
 * Android emulator, Windows VM, Batocera box or server with an instance.
 */
export const isStartedSlot = (d: Device): boolean => STARTED.includes(d.platform) && d.mode === "spawn" && d.instance !== undefined;

/** What one spawn of this device costs its host's memory: its own cost, else the host's. */
export const costOf = (d: Device, host: Host): number => d.costMiB ?? host.costMiB;

/** What a device can run, its own profile and instance first (the default variant), then each of its `variants`. */
export const variantsOf = (d: Device): readonly [Variant, ...Variant[]] => [{ profile: d.profile, ...(d.instance === undefined ? {} : { instance: d.instance }) }, ...(d.variants ?? [])];

/** Every profile a device can serve, its own first. */
export const profilesOf = (d: Device): readonly string[] => variantsOf(d).map((v) => v.profile);

/** Every instance of a started slot, its own first: the names its host's control command starts, stops and reports. */
export const instancesOf = (d: Device): readonly string[] => variantsOf(d).flatMap((v) => (v.instance === undefined ? [] : [v.instance]));

/** The variant that serves a request: the device's own when it names no profile, else the one of that profile, if any. */
export const variantFor = (d: Device, profile: string | undefined): Variant | undefined =>
  profile === undefined ? variantsOf(d)[0] : variantsOf(d).find((v) => v.profile === profile);

/** An instance name the control command accepts: an AVD or VM name, never anything a shell could read twice. */
export const INSTANCE = /^[a-z][a-z0-9]{0,15}$/;

/** A control command: an absolute path, nothing else. */
export const CONTROL = /^\/[A-Za-z0-9/_.-]+$/;

/** Problems a catalog must not have; empty when it is sound. Checked once at startup. */
export const catalogProblems = (catalog: Catalog): readonly string[] => {
  const problems: string[] = [];
  const twice = (ids: readonly string[]) => ids.filter((id, i) => ids.indexOf(id) !== i);
  for (const id of twice(catalog.hosts.map((h) => h.id))) problems.push(`host ${id} is declared twice`);
  for (const id of twice(catalog.devices.map((d) => d.id))) problems.push(`device ${id} is declared twice`);
  // One name space per host: the control command knows a variant's instance as it knows any other.
  for (const key of twice(catalog.devices.flatMap((d) => instancesOf(d).map((i) => `${d.host}/${i}`)))) problems.push(`instance ${key} is declared twice`);
  for (const h of catalog.hosts) if (h.control !== undefined && !CONTROL.test(h.control)) problems.push(`host ${h.id} has control ${JSON.stringify(h.control)}, not an absolute path`);
  // With no ssh target the broker runs the control command on its own machine: only an android host's probe and
  // starts go through that command. An ios host, and any host the broker would reach without one, is reached over ssh.
  for (const h of catalog.hosts)
    if (h.ssh === undefined && (h.platform !== "android" || h.control === undefined))
      problems.push(`host ${h.id} has no ssh target: only an android host with a control command can go without one (the broker then runs that command on its own machine), so give it an ssh target`);
  for (const port of twice(catalog.devices.flatMap((d) => (d.probe?.kind === "door" ? [String(d.probe.port)] : [])))) problems.push(`door port ${port} is declared twice`);
  // Simulators are found by name on their Mac, a paired watch as much as its phone: one name, one simulator.
  const simulatorNames = catalog.devices.flatMap((d) => (d.simulator === undefined ? [] : [d.simulator.name, ...(d.simulator.watch === undefined ? [] : [d.simulator.watch.name])].map((n) => `${d.host}/${n}`)));
  for (const key of twice(simulatorNames)) problems.push(`simulator ${key} is declared twice`);
  for (const profile of Object.keys(catalog.forms)) if (!Object.hasOwn(catalog.profiles, profile)) problems.push(`profile ${profile} has a form but is not declared`);
  for (const [platform, profile] of Object.entries(catalog.defaultProfiles)) {
    if (!Object.hasOwn(catalog.profiles, profile)) problems.push(`the default ${platform} profile ${profile} is not declared`);
    else if (!catalog.devices.some((d) => d.platform === platform && d.mode !== "reserved" && profilesOf(d).includes(profile)))
      problems.push(`no ${platform} device serves the default ${platform} profile ${profile}: a request that names no profile would find nothing`);
  }
  for (const d of catalog.devices) {
    const host = hostOf(catalog, d.host);
    if (host === undefined) problems.push(`device ${d.id} names host ${d.host}, which is not declared`);
    else if (host.platform !== d.platform && !reachedOverSsh(d.platform)) problems.push(`device ${d.id} is ${d.platform} on ${host.id}, a ${host.platform} host`);
    if (d.platform === "android" && d.adb === undefined) problems.push(`android device ${d.id} has no adb address`);
    if (STARTED.includes(d.platform) && d.mode === "spawn" && d.instance === undefined) problems.push(`${d.platform} device ${d.id} is a spawn slot with no instance to start`);
    if (d.instance !== undefined && !STARTED.includes(d.platform)) problems.push(`device ${d.id} has an instance but is not an emulator or a VM`);
    // A desktop or a console is reached over ssh; a phone is not.
    if (reachedOverSsh(d.platform) && d.ssh === undefined) problems.push(`${d.platform} device ${d.id} has no ssh address for its holder`);
    if (!reachedOverSsh(d.platform) && d.ssh !== undefined) problems.push(`device ${d.id} has an ssh address but is a phone, reached through its host's tooling`);
    // A screenshot command runs on the device over that address, as one argument to ssh.
    if (d.screenshot !== undefined && !reachedOverSsh(d.platform)) problems.push(`device ${d.id} has a screenshot command but is not reached over ssh`);
    if (d.screenshot !== undefined && d.screenshot.trim() === "") problems.push(`device ${d.id} has an empty screenshot command`);
    if (d.screenshot !== undefined && /[\r\n]/.test(d.screenshot)) problems.push(`device ${d.id} has a screenshot command of more than one line`);
    if (d.ssh?.port !== undefined && (!Number.isInteger(d.ssh.port) || d.ssh.port < 1 || d.ssh.port > 65535)) problems.push(`device ${d.id} has ssh port ${d.ssh.port}`);
    // A fallback port is the same machine on a second port: out of range, or the port it already tries first, is no fallback.
    if (d.ssh?.fallbackPort !== undefined) {
      if (!Number.isInteger(d.ssh.fallbackPort) || d.ssh.fallbackPort < 1 || d.ssh.fallbackPort > 65535) problems.push(`device ${d.id} has ssh fallback port ${d.ssh.fallbackPort}`);
      else if (d.ssh.fallbackPort === (d.ssh.port ?? 22)) problems.push(`device ${d.id} has ssh fallback port ${d.ssh.fallbackPort}, the same as its ssh port`);
    }
    // A server is started for each lease with its holder's key, and thrown away after it: one that stays would let the last holder in.
    if (d.platform === "server" && d.mode === "fixed") problems.push(`server device ${d.id} is fixed: a server is started for each lease with its holder's key and thrown away after it, so it is a spawn slot`);
    // The Mac's own desktop session is there or not: nothing starts one.
    if (d.platform === "macos" && d.mode === "spawn") problems.push(`macos device ${d.id} is a spawn slot: a Mac's desktop session is fixed, there or not`);
    if (d.platform === "macos" && host !== undefined && host.platform !== "ios") problems.push(`macos device ${d.id} is on ${host.id}, which is not a Mac (an ios host), so nothing probes its desktop session`);
    // A VM has no adb: its boot can only be read from its unit, through a host whose probe reads the control command.
    if (VMS.includes(d.platform) && d.mode === "spawn" && d.probe?.kind !== "unit") problems.push(`${d.platform} device ${d.id} is a spawn slot without probe "unit": a VM's boot is read from its unit`);
    if (VMS.includes(d.platform) && d.mode === "spawn" && host !== undefined && host.platform !== "android")
      problems.push(`${d.platform} device ${d.id} is started on ${host.id}, whose probe does not read the control command (only an android host's does)`);
    if (d.costMiB !== undefined && (d.mode !== "spawn" || !Number.isInteger(d.costMiB) || d.costMiB < 0)) problems.push(`device ${d.id} has a cost but is not a spawn slot, or the cost is not a whole number of MiB`);
    if (d.instance !== undefined && !INSTANCE.test(d.instance)) problems.push(`device ${d.id} has instance ${JSON.stringify(d.instance)}, not ${INSTANCE.source}`);
    if (d.instance !== undefined && host !== undefined && host.control === undefined) problems.push(`device ${d.id} is started on ${host.id}, which has no control command`);
    if (d.platform === "ios" && d.simulator === undefined) problems.push(`ios device ${d.id} has no simulator spec`);
    // Only a simulator the broker creates is paired by it; a fixed one's watch would be a promise nobody keeps.
    if (d.simulator?.watch !== undefined && d.mode !== "spawn") problems.push(`ios device ${d.id} has a watch but is not a spawn slot: the broker pairs only the simulators it creates`);
    if (!TENANT.test(d.tenant)) problems.push(`device ${d.id} has tenant ${JSON.stringify(d.tenant)}, not ${TENANT.source}`);
    else if (d.tenant !== DEFAULT_TENANT && host !== undefined && !host.isolates) problems.push(`device ${d.id} serves ${d.tenant} on ${host.id}, a host that does not isolate its devices: it may serve the default tenant only`);
    if (d.adbd !== undefined && d.platform !== "android") problems.push(`device ${d.id} has an adbd but is not android: only an Android slot's adbd is dialled`);
    if (d.probe !== undefined && d.instance === undefined) problems.push(`device ${d.id} has a probe but no instance: only an emulator the broker starts is probed that way`);
    if (!Object.hasOwn(catalog.profiles, d.profile)) problems.push(`device ${d.id} has profile ${d.profile}, which is not declared`);
    if (d.variants === undefined) continue;
    if (!isStartedSlot(d)) problems.push(`device ${d.id} has variants but is not a slot the broker starts (${STARTED.join(", ")}; spawn, with an instance)`);
    for (const v of d.variants) {
      if (!INSTANCE.test(v.instance)) problems.push(`device ${d.id} has variant instance ${JSON.stringify(v.instance)}, not ${INSTANCE.source}`);
      if (!Object.hasOwn(catalog.profiles, v.profile)) problems.push(`device ${d.id} has a variant of profile ${v.profile}, which is not declared`);
    }
    for (const profile of new Set(twice(profilesOf(d)))) problems.push(`device ${d.id} serves profile ${profile} twice: each variant needs a profile of its own`);
  }
  return problems;
};
