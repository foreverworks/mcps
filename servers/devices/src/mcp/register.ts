import { type McpServer, requestContext } from "@foreverworks/mcp-kit";
import { z } from "zod";

import type { Broker } from "../app/broker.js";
import { PLATFORMS, type Catalog, type Tenant } from "../domain/catalog.js";
import type { Want } from "../domain/state.js";
import { tenantOfClient } from "../domain/tenant.js";
import { ARTIFACT_ID, DEFAULT_LIMITS, ENV_MAX, KINDS, UPLOAD_ID } from "../domain/drive.js";
import { agree, profilesFor, sessionFor, wrappersAcquire, wrappersOf } from "./describe.js";
import { handled } from "./envelope.js";

const wantName = z.enum([...PLATFORMS, "builder:ios", "builder:android"]);

const purpose = z.string().trim().min(1).max(200).describe("What you are doing, in a few words; shown to whoever waits behind you.");

/** Lease and ticket ids are the broker's own (`ls-<n>`, `tk-<n>`): anything else is a typo, refused before it is looked up. */
const leaseId = z.string().trim().regex(/^ls-[1-9][0-9]{0,9}$/, "a lease id from acquire or status: ls-<number>").describe("A lease id from acquire or status (ls-<number>).");
const ticketId = z.string().trim().regex(/^tk-[1-9][0-9]{0,9}$/, "a ticket id from acquire: tk-<number>").describe("The ticket id from acquire (tk-<number>).");

const driveWant = z.enum(["android", "ios"]).describe("Which of your leases when you hold both an Android and an iOS one; not needed with a lease id, or when you hold one.");

const artifactId = z.string().trim().regex(ARTIFACT_ID, "an artifact id from upload_commit: ar-<number>").describe("The artifact id upload_commit answered (ar-<number>).");
const uploadId = z.string().trim().regex(UPLOAD_ID, "an upload id from upload_begin: up-<number>").describe("The upload id upload_begin answered (up-<number>).");
const sha256 = z.string().trim().regex(/^[0-9a-fA-F]{64}$/, "the 64 hex characters of a SHA-256");

const toWant = (want: z.infer<typeof wantName>, profile?: string, maestro?: boolean, key?: string): Want => {
  if (want === "builder:ios") return { kind: "builder", platform: "ios" };
  if (want === "builder:android") return { kind: "builder", platform: "android" };
  return { kind: "device", platform: want, ...(profile === undefined ? {} : { profile }), ...(maestro === undefined ? {} : { maestro }), ...(key === undefined ? {} : { key }) };
};

/** The caller's tenant, from the client label of the token this request came with (never an argument). */
export const tenantOfRequest = (): Tenant => tenantOfClient(requestContext.getStore()?.client ?? "stdio");

/**
 * The whole tool surface. The catalog supplies the deployment's words (its wrappers, where a session
 * finds its id, its profiles); `tenantOf` is the request's tenant, and tests pass their own.
 */
export const registerAll = (server: McpServer, broker: Broker, catalog: Catalog, tenantOf: () => Tenant = tenantOfRequest): void => {
  const session = z.string().trim().min(1).max(200).describe(sessionFor(catalog));
  const wrappers = wrappersOf(catalog);

  server.registerTool(
    "health",
    {
      title: "Health",
      description: "Whether the broker works (its catalog loaded, its state reads), with each host's last probe. A host that is down (a laptop asleep, a machine off) is reported, not a fault.",
      inputSchema: {},
    },
    handled(() => broker.healthCheck(tenantOf())),
  );

  server.registerTool(
    "status",
    {
      title: "Devices and leases",
      description:
        "Every host your devices are on, with its health and why it is degraded or down, every device with who holds it, the build slots, the queue and the last events: those of your tenant (your token's), never another's. Pass your session to also get the leases you hold, with the address and environment of each device.",
      inputSchema: { session: session.optional() },
    },
    handled((a) => broker.status({ tenant: tenantOf(), ...(a.session === undefined ? {} : { session: a.session }) })),
  );

  server.registerTool(
    "acquire",
    {
      title: "Lease a device or a build slot",
      description:
        "Ask for a device (ios: a simulator on a Mac; android: an emulator; macos: a Mac's desktop session; windows: a Windows machine; " +
        "batocera: a fresh Batocera retro-gaming box (a VM) reached over ssh as root, every lease starting from the stock image and its release throwing the box away; " +
        "server: a fresh Linux server (a VM) for testing what configures a machine, reached over ssh with the key pair you made for it: pass its public half as ssh_key, " +
        "and its release throws the server away) " +
        "or a build slot (builder:ios, builder:android). " +
        "Answers granted (with the device's address and the environment a tool reads to reach it: ANDROID_SERIAL and ANDROID_ADB_SERVER_PORT for adb, " +
        "IOS_SIM_MAC (the Mac's ssh target) and IOS_SIM_DEVICE (the simulator's UDID) for simctl, DEVICE_SSH with DEVICE_SSH_PORT, DEVICE_SSH_FALLBACK_PORT (a second port to try if that one does not answer) and DEVICE_SSH_JUMP where set for a device reached over ssh, " +
        "whose address may also carry screenshot (and DEVICE_SCREENSHOT): a command to run on it over ssh that writes a PNG of its screen to stdout), " +
        "queued (a ticket: call wait), or unavailable (with the reason, e.g. its host is asleep). " +
        "An Android emulator, a Windows VM, a Batocera box or a server is started for your lease and stopped after it: a granted lease says state booting until the device has " +
        "booted (about a minute for an emulator), and asking again returns the same lease with its state; with until_booted, acquire waits for the boot " +
        "itself and reports progress meanwhile. If the device fails to start instead (its host's unit for it failed: a start timeout, an out-of-memory kill), " +
        "the lease ends at once and your next acquire for that platform answers failed, once, with the device (resource) and the unit's reason: acquire again to get a fresh device. " +
        "One device per platform and form per session (a phone and a Wear OS watch are two forms): asking again returns the one you hold and extends it, and asking for a profile it does not run is refused (release it first). A lease ends by release, after 20 min without " +
        "a call from you (acquire or renew), or at its time limit (45 min, renewable to 4 h); while a person has the device, pause keeps it." +
        wrappersAcquire(catalog),
      inputSchema: {
        want: wantName,
        session,
        purpose,
        profile: z.string().trim().min(1).max(50).optional().describe(profilesFor(catalog)),
        maestro: z.boolean().optional().describe("Only devices the catalog marks as drivable by a Maestro flow."),
        ssh_key: z
          .string()
          .trim()
          .min(1)
          .max(3000)
          .optional()
          .describe("server only, and required there: the public half of a key pair you made for this lease (`<type> <base64>`, as in a .pub file), which the server's start authorises. Keep the private half to yourself: nothing else gets in."),
        minutes: z.number().int().min(1).max(240).optional().describe("How long you expect to need it (default 45; builders 30)."),
        priority: z.enum(["interactive", "background"]).default("interactive").describe("background for a loop or a timer: it waits behind interactive sessions."),
        until_booted: z
          .number()
          .int()
          .min(10)
          .max(300)
          .optional()
          .describe("Wait up to this many seconds for a device the lease starts to finish booting, reporting progress, instead of answering state booting at once."),
      },
    },
    handled((a) =>
      broker.acquire({
        tenant: tenantOf(),
        want: toWant(a.want, a.profile, a.maestro, a.ssh_key),
        session: a.session,
        purpose: a.purpose,
        priority: a.priority,
        ...(a.minutes === undefined ? {} : { minutes: a.minutes }),
        ...(a.until_booted === undefined ? {} : { untilBooted: a.until_booted }),
      }),
    ),
  );

  server.registerTool(
    "wait",
    {
      title: "Wait in the queue",
      description:
        "Long-poll a queue ticket from acquire for up to 50 s: answers granted (the lease is yours) or queued with your position. A ticket not polled for 2 minutes is dropped, and a grant not claimed within 5 minutes goes to the next in line.",
      inputSchema: { ticket: ticketId, session, seconds: z.number().int().min(0).max(50).default(45) },
    },
    handled((a) => broker.wait({ tenant: tenantOf(), ticket: a.ticket, session: a.session, seconds: a.seconds })),
  );

  server.registerTool(
    "renew",
    {
      title: "Keep a lease",
      description: `Extend a lease you hold (by lease id, or by what it is for) to now + minutes, at most 4 h after it was granted.${wrappers === "" ? "" : ` ${wrappers} ${agree(catalog, "do", "does")} this on every use.`}`,
      inputSchema: { session, lease: leaseId.optional(), want: wantName.optional(), minutes: z.number().int().min(1).max(240).optional() },
    },
    handled((a) =>
      broker.renew({
        tenant: tenantOf(),
        session: a.session,
        ...(a.lease === undefined ? {} : { lease: a.lease }),
        ...(a.want === undefined ? {} : { want: toWant(a.want) }),
        ...(a.minutes === undefined ? {} : { minutes: a.minutes }),
      }),
    ),
  );

  server.registerTool(
    "pause",
    {
      title: "Hand a device to a person",
      description:
        "Pause a device lease you hold while a person takes the device over (signs in, types a code, looks at a screen): the lease holds " +
        "without your calls for minutes (default 60, at most 4 h per call, never past 8 h after the grant), so you do not lose the device " +
        "while you wait on them, and status shows it paused with your note. Stop driving it until you call resume. A pause that runs out " +
        "ends the lease as a silent one does; pausing again moves its end. Build slots are not paused.",
      inputSchema: {
        session,
        lease: leaseId.optional(),
        want: wantName.optional(),
        minutes: z.number().int().min(1).max(240).optional().describe("How long the person may need it (default 60)."),
        note: z.string().trim().min(1).max(300).describe('Who has it and why, e.g. "the owner signs in to the test account"; shown in status.'),
      },
    },
    handled((a) =>
      broker.pause({
        tenant: tenantOf(),
        session: a.session,
        note: a.note,
        ...(a.lease === undefined ? {} : { lease: a.lease }),
        ...(a.want === undefined ? {} : { want: toWant(a.want) }),
        ...(a.minutes === undefined ? {} : { minutes: a.minutes }),
      }),
    ),
  );

  server.registerTool(
    "resume",
    {
      title: "Take a device back",
      description:
        "End the pause on a lease you hold, once the person is done: it is an ordinary lease again, ending 20 min after your last call, " +
        "and lasting at least that long even if the pause ran past its time limit. Resuming a lease that is not paused changes nothing.",
      inputSchema: { session, lease: leaseId.optional(), want: wantName.optional() },
    },
    handled((a) =>
      broker.resume({
        tenant: tenantOf(),
        session: a.session,
        ...(a.lease === undefined ? {} : { lease: a.lease }),
        ...(a.want === undefined ? {} : { want: toWant(a.want) }),
      }),
    ),
  );

  server.registerTool(
    "release",
    {
      title: "Give a device back",
      description:
        "End a lease you hold. state: clean (leave it as it is, app data kept), dirty (reset it: the apps you installed uninstalled on iOS, app data cleared on Android), " +
        "or broken (quarantine it with your note; nothing leases it until someone checks it and calls clear). iOS simulators are shut down, and Android emulators, Windows VMs and Batocera boxes the broker started are stopped, after every lease " +
        "(a Batocera box is thrown away, so the next lease gets a fresh one); a Mac's desktop session is left as it is.",
      inputSchema: {
        session,
        lease: leaseId.optional(),
        want: wantName.optional(),
        state: z.enum(["clean", "dirty", "broken"]).default("clean"),
        note: z.string().trim().min(1).max(300).optional().describe("Why; required in practice for broken."),
      },
    },
    handled((a) =>
      broker.release({
        tenant: tenantOf(),
        session: a.session,
        state: a.state,
        ...(a.lease === undefined ? {} : { lease: a.lease }),
        ...(a.want === undefined ? {} : { want: toWant(a.want) }),
        ...(a.note === undefined ? {} : { note: a.note }),
      }),
    ),
  );

  const lease = leaseId.optional().describe("A lease id from acquire or status (ls-<number>). Omit it to use your session's one Android or iOS lease.");

  server.registerTool(
    "upload_begin",
    {
      title: "Start uploading a flow folder or an app to your lease",
      description:
        "For a client that reaches nothing but this broker (no ssh, no adb, no Mac of its own): start sending a file the broker will run or install on the phone you lease. " +
        "kind flow is a folder of Maestro flows packed as .tar, .tar.gz, .tgz or .zip; kind app is an .apk for Android, or a zipped .app (.zip, or an .ipa) for an iOS simulator. " +
        "Give the file's name, its size in bytes and its SHA-256 (sha256sum prints it); the answer says how big a chunk may be. Then send the file with upload_chunk, in order, and finish with upload_commit, which checks the SHA-256 and answers an artifact id. " +
        "The upload belongs to the lease and goes with it (release, expiry); it is capped in size per file and per lease, and a lease has a few at a time. Archives with links, absolute paths or .. are refused.",
      inputSchema: {
        session,
        lease,
        want: driveWant.optional(),
        kind: z.enum(KINDS as unknown as [string, ...string[]]).describe("flow: a folder of Maestro flows, packed. app: what to install."),
        name: z.string().trim().min(1).max(100).describe("The file's name as it is on your side, with its extension (flows.tar.gz, app-debug.apk, MyApp.zip): the extension says how it is packed."),
        size: z.number().int().min(1).describe("The file's length in bytes."),
        sha256: sha256.describe("The SHA-256 of the whole file, as 64 hex characters."),
      },
    },
    handled((a) => broker.uploadBegin({ tenant: tenantOf(), session: a.session, kind: a.kind as "flow" | "app", name: a.name, size: a.size, sha256: a.sha256, ...(a.lease === undefined ? {} : { lease: a.lease }), ...(a.want === undefined ? {} : { want: a.want }) })),
  );

  server.registerTool(
    "upload_chunk",
    {
      title: "Send the next part of an upload",
      description:
        "Send bytes of the file you began with upload_begin: data is the chunk's bytes as standard base64, written by a script that read the file (never retyped), offset is where the chunk starts in the file, and each chunk must start where the last ended. " +
        "A chunk at the wrong offset is refused and the answer says the offset to send; a chunk may be sent again after a failed call. Pass the chunk's own sha256 to have it checked on arrival. Answers how much is received; when it is all, call upload_commit.",
      inputSchema: {
        session,
        upload: uploadId,
        offset: z.number().int().min(0).describe("Where this chunk starts in the file, in bytes: 0 for the first, then the previous answer's next_offset."),
        data: z.string().min(4).max(Math.ceil((DEFAULT_LIMITS.chunkMaxBytes * 2 * 4) / 3) + 16).describe("The chunk's bytes as standard base64 with padding. At most the chunk_bytes upload_begin said."),
        sha256: sha256.optional().describe("The SHA-256 of this chunk's bytes, checked on arrival."),
      },
    },
    handled((a) => broker.uploadChunk({ tenant: tenantOf(), session: a.session, upload: a.upload, offset: a.offset, data: a.data, ...(a.sha256 === undefined ? {} : { sha256: a.sha256 }) })),
  );

  server.registerTool(
    "upload_commit",
    {
      title: "Finish an upload",
      description:
        "Check that every byte arrived and that the file's SHA-256 is the one you declared, look inside the archive (a flow archive must hold a .yaml file, an iOS app a .app folder, an Android package its manifest, and none may hold links or paths that climb out), and answer an artifact id for install_app or run_flow. " +
        "A file that does not match is dropped: begin it again.",
      inputSchema: { session, upload: uploadId },
    },
    handled((a) => broker.uploadCommit({ tenant: tenantOf(), session: a.session, upload: a.upload })),
  );

  server.registerTool(
    "install_app",
    {
      title: "Install an uploaded app on your phone",
      description:
        "Install an app you uploaded (kind app) on the Android emulator or iOS simulator you lease, for a client that cannot reach the device itself. " +
        "Android: the broker streams the .apk to the package manager through the device's own adb door and replaces an installed copy. iOS: the broker copies the zipped .app to the Mac, boots the simulator if it is shut down, and runs simctl install; the answer carries the app's bundle id. " +
        "The device must be ready (not still booting) and not paused for a person. Run a flow against it with run_flow.",
      inputSchema: {
        session,
        lease,
        want: driveWant.optional(),
        artifact: artifactId,
        grant_permissions: z.boolean().default(false).describe("Android only: grant every permission the app asks for at install (adb install -g)."),
      },
    },
    handled((a) => broker.installApp({ tenant: tenantOf(), session: a.session, artifact: a.artifact, grantPermissions: a.grant_permissions, ...(a.lease === undefined ? {} : { lease: a.lease }), ...(a.want === undefined ? {} : { want: a.want }) })),
  );

  server.registerTool(
    "run_flow",
    {
      title: "Run a Maestro flow on your phone",
      description:
        "Run a Maestro flow from a flow folder you uploaded (kind flow) on the Android emulator or iOS simulator you lease, and wait for it to end. " +
        "Android: Maestro runs inside the broker against the device's own adb door. iOS: it runs on the Mac, in a folder of its own for the lease, against the simulator (booted first if it is shut down). The client needs no key, no adb and no Mac. " +
        "Judged by what Maestro printed as well as by its exit code: Maestro has exited 0 for a flow it reported as FAILED, so the run fails on a non-zero exit, on a step printed as FAILED, on a run that found no flow, and when it times out. " +
        "Answers passed or failed with the reasons, the end of the log, the full log and a screenshot of the final screen (taken even after a failure) as files in the server's outbox, linked in the result. " +
        "path picks a flow file or a folder inside the archive (default: the whole folder); env passes values to the flow as Maestro's -e NAME=value, readable in a flow as ${NAME}. A run is bounded by timeout_seconds, only one runs per lease, and releasing the lease cancels it. Not offered to guest tenants: a flow runs in the broker's own account. The app must already be installed (install_app), or the flow's own launchApp must find it.",
      inputSchema: {
        session,
        lease,
        want: driveWant.optional(),
        artifact: artifactId,
        path: z.string().trim().min(1).max(200).default(".").describe("A flow file, or a folder of flows, inside the archive, relative to its root (.maestro/login.yaml). . runs the whole folder."),
        env: z.record(z.string(), z.string().max(2000)).default({}).describe(`Values handed to the flow as Maestro's -e NAME=value (at most ${ENV_MAX}); names are letters, digits and _.`),
        timeout_seconds: z.number().int().min(10).default(600).describe("The longest the run may take; the broker's own cap (DEVICES_FLOW_MAX_SECONDS, 700 by default) applies, and the run is cut shorter, with a timeout_note, when unpacking and the final screenshot need the time of the call."),
      },
    },
    handled((a) =>
      broker.runFlow({ tenant: tenantOf(), session: a.session, artifact: a.artifact, path: a.path, env: a.env, timeoutSeconds: a.timeout_seconds, ...(a.lease === undefined ? {} : { lease: a.lease }), ...(a.want === undefined ? {} : { want: a.want }) }),
    ),
  );

  server.registerTool(
    "screenshot",
    {
      title: "Screenshot of your phone",
      description:
        "A PNG of the screen of the Android emulator or iOS simulator you lease, saved to the server's outbox and linked in the result (fetch it from there). Android: screencap through the device's adb door; iOS: simctl on the Mac, which boots the simulator if it is shut down. " +
        "For a client that cannot reach the device itself. run_flow already returns a screenshot of the final screen.",
      inputSchema: { session, lease, want: driveWant.optional() },
    },
    handled((a) => broker.screenshot({ tenant: tenantOf(), session: a.session, ...(a.lease === undefined ? {} : { lease: a.lease }), ...(a.want === undefined ? {} : { want: a.want }) })),
  );

  server.registerTool(
    "report",
    {
      title: "Report a broken device",
      description: "Quarantine a device that is wedged (black screen, adb offline, a simulator that will not boot) so nobody is handed it, with a note for whoever checks it. It does not end your lease: release it too.",
      inputSchema: { session, device: z.string().trim().min(1).max(100).describe("The device id from status."), note: z.string().trim().min(1).max(300) },
    },
    handled((a) => broker.report({ tenant: tenantOf(), session: a.session, device: a.device, note: a.note })),
  );

  server.registerTool(
    "clear",
    {
      title: "Return a quarantined device to service",
      description:
        "Lift a quarantine (from release broken or report) once the device is checked working again: say what you checked in the note, which status and the event log keep. Only after you saw it work.",
      inputSchema: { session, device: z.string().trim().min(1).max(100), note: z.string().trim().min(1).max(300).describe("What you checked, e.g. booted it and took a screenshot of the launcher.") },
    },
    handled((a) => broker.clear({ tenant: tenantOf(), session: a.session, device: a.device, note: a.note })),
  );
};
