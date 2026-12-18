/**
 * What the broker needs from the world, stated as functions. infra/ satisfies
 * them; nothing in app/ or domain/ imports from infra/.
 */
import type { Catalog, Host, SimulatorSpec } from "../domain/catalog.js";
import type { DriveLimits, Reach } from "../domain/drive.js";
import type { BrokerState } from "../domain/state.js";
import type { SavedFile } from "@foreverworks/mcp-kit";

/** An Android build-and-emulator host (Linux), read over ssh, or through its control command's `probe` where it has no ssh target. */
export type AndroidHostProbe = {
  readonly memAvailableMiB: number;
  readonly load: number;
  /**
   * Each emulator instance's unit state, from the host's control command (`<control> status`): what is
   * running on the host whatever started it. Absent where the host has no control command.
   */
  readonly emulators?: Readonly<Record<string, string>>;
  /**
   * systemd's Result for each instance whose status line carries one, a failed unit's (`timeout`, `oom-kill`,
   * `exit-code`, `signal`). Present with `emulators`; empty from a control command that prints two columns.
   */
  readonly results?: Readonly<Record<string, string>>;
};

export type SimulatorSeen = { readonly name: string; readonly udid: string; readonly state: string };

/** An iOS host (a Mac), read over ssh. */
export type MacProbe = {
  readonly onAc: boolean;
  readonly ciBusy: boolean;
  readonly load: number;
  readonly simulators: readonly SimulatorSeen[];
  /** The ssh account has a desktop (GUI) session on the Mac, so an app it opens gets a window. */
  readonly desktop: boolean;
};

/** A spawned simulator as it exists once made: its UDID, and its paired watch's where its spec has a watch. */
export type Created = { readonly udid: string; readonly watchUdid?: string };

export type HostsPort = {
  readonly probeAndroid: (host: Host) => Promise<AndroidHostProbe>;
  readonly probeMac: (host: Host) => Promise<MacProbe>;
  /**
   * Makes the simulator exist on the newest installed iOS runtime, reusing the one of its name; with a watch
   * in its spec, the watch too (newest watchOS runtime), paired with it unless it already is.
   */
  readonly createSimulator: (host: Host, spec: SimulatorSpec) => Promise<Created>;
  /** These three act on the simulator and on every watch paired with it, found by its UDID. */
  readonly shutdownSimulator: (host: Host, udid: string) => Promise<void>;
  /** Uninstalls the apps a holder installed and resets privacy grants; a no-op on a shut-down simulator. */
  readonly resetSimulator: (host: Host, udid: string) => Promise<void>;
  readonly deleteSimulator: (host: Host, udid: string) => Promise<void>;
  /**
   * Asks the host's control command to start an emulator instance; returns once the start is queued. A
   * server's start carries its holder's public ssh key (`<type> <base64>`), which the command authorises on it.
   */
  readonly startEmulator: (host: Host, instance: string, key?: string) => Promise<void>;
  /** Asks the host's control command to stop an emulator instance; returns once it has stopped. */
  readonly stopEmulator: (host: Host, instance: string) => Promise<void>;
  /** Every emulator instance's unit state on the host (`<control> status`). */
  readonly emulatorStates: (host: Host) => Promise<Readonly<Record<string, string>>>;
};

export type AdbDevice = { readonly serial: string; readonly state: string };

/** An adb server on the broker's own loopback: a local one, or a forward of a host's. */
export type AdbPort = {
  readonly devices: (port: number) => Promise<readonly AdbDevice[]>;
  /**
   * Attaches a network device (`<IPv4>:<port>`, what `adb connect` takes) to the server on `port`. Fails when the
   * server answers that it could not connect: an adbd that is not up yet, an address that does not answer.
   */
  readonly connect: (port: number, serial: string) => Promise<void>;
  /** Detaches a network device from the server on `port`; fails when the server refuses, or knows no such device. */
  readonly disconnect: (port: number, serial: string) => Promise<void>;
  /** Whether a device in `device` state has finished booting (sys.boot_completed); false on any doubt. */
  readonly bootCompleted: (port: number, serial: string) => Promise<boolean>;
  /** `pm clear` of every third-party package; the count cleared. */
  readonly clearUserApps: (port: number, serial: string) => Promise<number>;
};

/**
 * A slot's own adbd, reached directly through its tunnel on the broker's loopback (adb's device
 * protocol, no adb server in between): the same door its holder drives it through.
 */
export type DoorPort = {
  /** Whether the device has finished booting (sys.boot_completed); false on any doubt. */
  readonly bootCompleted: (port: number) => Promise<boolean>;
  /** `pm clear` of every third-party package; the count cleared. */
  readonly clearUserApps: (port: number) => Promise<number>;
};

export type StorePort = {
  readonly load: () => Promise<BrokerState | undefined>;
  readonly save: (state: BrokerState) => Promise<void>;
};

/** What a program the broker started did: its exit code and everything it printed (both streams, in order). */
export type Finished = {
  readonly code: number;
  readonly output: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  /** The start of the output was dropped to keep the end. */
  readonly truncated: boolean;
};

export type ProcessOptions = {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
  /** Added to the program's environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** The program gets only these of the broker's own variables (and `env`), not all of them. */
  readonly inherit?: readonly string[];
};

/** A program on the broker's own machine, as an argv with no shell, that can be cancelled. Never throws for a non-zero exit. */
export type ProcessPort = (argv: readonly string[], options: ProcessOptions) => Promise<Finished>;

/** An Android device driven through the adb the broker speaks itself (no adb binary): the two things a flow needs besides Maestro. */
export type AndroidDrivePort = {
  /** `cmd package install` of the file, streamed to the device; the package manager's words (`Success`). Fails on any other answer. */
  readonly install: (reach: Reach, file: string, size: number, options: { readonly grantPermissions: boolean; readonly timeoutMs: number }) => Promise<string>;
  /** The screen as PNG bytes. */
  readonly screencap: (reach: Reach, timeoutMs: number) => Promise<Buffer>;
};

/** An iOS host driven over ssh and scp, as the broker's own user; paths are relative to the account's home. */
export type MacDrivePort = {
  readonly run: (target: string, command: string, options: { readonly timeoutMs: number; readonly signal?: AbortSignal }) => Promise<Finished>;
  readonly copyTo: (target: string, local: string, remote: string, timeoutMs: number) => Promise<void>;
  readonly copyFrom: (target: string, remote: string, local: string, timeoutMs: number) => Promise<void>;
};

/** The files of uploads and runs, one folder per lease under the broker's artifact directory. */
export type ArtifactFilesPort = {
  /** Makes the lease's folder (and `sub` in it) and answers the path. */
  readonly folder: (lease: string, sub?: string) => Promise<string>;
  readonly pathOf: (lease: string, file: string) => string;
  /** Writes `bytes` at `offset` of a file of the lease, creating it at offset 0. */
  readonly write: (lease: string, file: string, offset: number, bytes: Uint8Array) => Promise<void>;
  readonly digest: (lease: string, file: string) => Promise<{ readonly size: number; readonly sha256: string }>;
  readonly rename: (lease: string, from: string, to: string) => Promise<void>;
  readonly read: (lease: string, file: string) => Promise<Buffer>;
  /** Whether `rel` (a path with no `..`) exists below the lease's folder. */
  readonly exists: (lease: string, rel: string) => Promise<boolean>;
  /** Removes a file or folder of the lease, or the lease's whole folder; absent is fine. */
  readonly remove: (lease: string, sub?: string) => Promise<void>;
  /** The leases that have a folder. */
  readonly leases: () => Promise<readonly string[]>;
};

/** Where screenshots and logs go for the caller to fetch: the server's outbox. */
export type OutboxPort = { readonly save: (name: string, bytes: Uint8Array) => Promise<SavedFile> };

/** Everything the driving tools use, apart from the lease rules. */
export type DrivePorts = {
  readonly limits: DriveLimits;
  readonly android: AndroidDrivePort;
  readonly mac: MacDrivePort;
  readonly files: ArtifactFilesPort;
  readonly outbox: OutboxPort;
  readonly process: ProcessPort;
  /** Maestro's command on the broker's machine (a path, or a name on its PATH). */
  readonly maestro: string;
  /** A TCP port nothing listens on, for a Maestro run's driver. */
  readonly freePort: () => Promise<number>;
  /** Names the next artifact or upload: `<prefix>-<n>`. */
  readonly nextId: (prefix: "ar" | "up") => string;
  /** A random part for the names of files handed back through the outbox, which a link reaches: not to be guessed. */
  readonly random: () => string;
};

export type Deps = {
  readonly catalog: Catalog;
  /** Why the catalog is empty, when it is on purpose: said in every unavailable answer and in status. */
  readonly catalogNote?: string;
  /** Why no catalog could be read: every tool answers it as a config failure. */
  readonly catalogProblem?: string;
  readonly hosts: HostsPort;
  readonly adb: AdbPort;
  readonly door: DoorPort;
  readonly store: StorePort;
  readonly drive: DrivePorts;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
};
