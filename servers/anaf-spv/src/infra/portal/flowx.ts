import { type HttpRequest, makeSseReader, type SseEvent } from "@foreverworks/mcp-kit";

import { asAppError, drift, fail, sessionExpired } from "../../domain/errors.js";
import { multipartBody } from "../multipart.js";
import { at, causeOf, field, keysOf, saidIn, text } from "./net.js";
import type { Settings } from "./settings.js";
import type { TokenKeeper } from "./tokens.js";

/**
 * A client of SPV's API, a FlowX.ai runtime: the app is a set of UI flows
 * (MESAGERIE, SOLICITARI_INFORMATII, ...), each with actions that start a
 * workflow (an answer read from a server-sent event stream) or a process (a
 * wizard of nodes, each with its form and actions). Everything is resolved
 * by name from what the runtime answers: no id is written into this server.
 */

/** An action as the runtime lists it, on a flow or on a node. */
export type FlowAction = {
  readonly name: string;
  readonly type: string;
  readonly uuid: string;
  readonly actionName: string | undefined;
  /** The data paths the action sends; `[""]` sends what it is given. */
  readonly keys: readonly string[];
  readonly customBody: Readonly<Record<string, unknown>>;
  readonly context: string;
  /** What a START_WORKFLOW or START_PROCESS action starts. */
  readonly resDefId: string | undefined;
  readonly params: unknown;
};

const asObject = (v: unknown): Readonly<Record<string, unknown>> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Every action anywhere in an answer (an object with a `uiActionFlowxUuid`), first occurrence of each. Pure. */
export const actionsIn = (answer: unknown): readonly FlowAction[] => {
  const found = new Map<string, FlowAction>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (typeof v !== "object" || v === null) return;
    const o = v as Readonly<Record<string, unknown>>;
    const uuid = o["uiActionFlowxUuid"];
    const name = o["name"];
    if (typeof uuid === "string" && typeof name === "string" && !found.has(uuid)) {
      const params = o["params"];
      const started = field(params, "workflow") ?? field(params, "process");
      const keys = o["keys"];
      found.set(uuid, {
        name,
        type: text(o["type"]) ?? "",
        uuid,
        actionName: text(o["actionName"]),
        keys: Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [],
        customBody: asObject(o["customBody"]),
        context: text(o["context"]) ?? "main",
        resDefId: text(field(started, "resDefId")),
        params,
      });
    }
    for (const x of Object.values(o)) walk(x);
  };
  walk(answer);
  return [...found.values()];
};

/** The action named `name` whose customBody carries `custom`, or a drift naming what there is. */
export const actionNamed = (actions: readonly FlowAction[], where: string, name: string, custom: Readonly<Record<string, unknown>> = {}): FlowAction =>
  actions.find((a) => a.name === name && Object.entries(custom).every(([k, v]) => a.customBody[k] === v)) ??
  fail(drift(`${where} has no action ${name}${Object.keys(custom).length > 0 ? ` ${JSON.stringify(custom)}` : ""} (it has ${[...new Set(actions.map((a) => a.name))].join(", ") || "none"})`));

/** `{ "a.b": 1 }` as `{ a: { b: 1 } }`. Pure. */
const nested = (values: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(values)) {
    const parts = path.split(".");
    let node = out;
    for (const part of parts.slice(0, -1)) {
      const next = node[part];
      node = typeof next === "object" && next !== null ? (next as Record<string, unknown>) : (node[part] = {});
    }
    node[parts.at(-1) ?? path] = value;
  }
  return out;
};

/**
 * The body an action is executed with, as the page builds it: the values
 * at the data paths it lists, nested, and its customBody. A value for a path
 * it does not list is a drift: the form no longer takes that field. Pure.
 */
export const bodyFor = (action: FlowAction, values: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  if (!action.keys.includes("")) {
    const foreign = Object.keys(values).filter((k) => !action.keys.includes(k));
    if (foreign.length > 0) fail(drift(`SPV's ${action.name} action no longer takes ${foreign.join(", ")} (it takes ${action.keys.join(", ") || "nothing"})`));
  }
  return { ...nested(values), ...action.customBody };
};

/** A component of a node's form. */
export type Component = { readonly kind: string; readonly key: string; readonly label: string; readonly raw: Readonly<Record<string, unknown>> };

/** Every component of a form, in the template's order. Pure. */
export const componentsIn = (template: unknown): readonly Component[] => {
  const out: Component[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    if (typeof v !== "object" || v === null) return;
    const o = v as Readonly<Record<string, unknown>>;
    const kind = o["componentIdentifier"];
    if (typeof kind === "string") {
      const props = at(o, "displayOptions.flowxProps");
      out.push({ kind, key: text(o["key"]) ?? "", label: text(field(props, "label")) ?? text(field(props, "text")) ?? "", raw: o });
    }
    for (const x of Object.values(o)) walk(x);
  };
  walk(template);
  return out;
};

/** What a node's form shows: its actions, the process data it reads, and its components. */
export type NodeView = { readonly node: string; readonly actions: readonly FlowAction[]; readonly data: unknown; readonly components: readonly Component[] };

export const hasComponent = (view: NodeView, kind: string, keyOrLabel: string): boolean => view.components.some((c) => c.kind === kind && (c.key === keyOrLabel || c.label === keyOrLabel));

/** A UI flow opened for this account: its session id and actions. */
export type Flow = { readonly name: string; readonly session: string; readonly actions: readonly FlowAction[]; readonly template: unknown; readonly data: unknown };

/** A process instance being walked: where its token is, and how many of its events were already read. */
export type Proc = { readonly uuid: string; readonly token: string; readonly node: string; readonly context: string; readonly seen: number };

/** The words of a form's validation result (`validareDate`): every text in it. Pure. */
export const validationIn = (data: unknown): readonly string[] => {
  const v = field(data, "validareDate");
  const out: string[] = [];
  const walk = (x: unknown): void => {
    if (typeof x === "string" && x.trim() !== "") out.push(x.trim());
    else if (Array.isArray(x)) for (const y of x) walk(y);
    else if (typeof x === "object" && x !== null) for (const y of Object.values(x)) walk(y);
  };
  walk(v);
  return out;
};

const parsed = (e: SseEvent): unknown => {
  try {
    return JSON.parse(e.data);
  } catch {
    return e.data;
  }
};

/** The process's place after these events: the last progress update, and the data events after `seen`. Pure. */
export const progressIn = (events: readonly SseEvent[], seen: number) => {
  let last: { node: string; token: string; context: string } | undefined;
  for (const e of events) {
    const p = at(parsed(e), "progressUpdateDTO");
    const node = text(field(p, "currentNodeId"));
    const token = text(field(p, "tokenUuid"));
    if (e.event === "processMetadata" && node !== undefined && token !== undefined) last = { node, token, context: text(field(p, "currentContext")) ?? "main" };
  }
  const data = events.slice(seen).filter((e) => e.event === "data").map((e) => at(parsed(e), "data"));
  return { last, data };
};

const timedOut = (thrown: unknown): boolean => {
  const name = (thrown as { readonly name?: unknown } | undefined)?.name;
  return name === "AbortError" || name === "TimeoutError";
};

/**
 * What a read that is not this server's own failure ends as (a fetch that
 * found no one, a stream or a body cut short, a timeout): an `api` failure
 * naming the host and the cause.
 */
const cutShort = (host: string, what: string, thrown: unknown): never => {
  if (asAppError(thrown) !== undefined) throw thrown;
  return fail({ kind: "api", status: 0, message: `reading ${what} from ${host} failed (${causeOf(thrown)})` });
};

export type FlowxOptions = {
  readonly http: HttpRequest;
  /** `fetch` for event streams and documents, which the kit's client does not read. */
  readonly fetch: typeof fetch;
  readonly settings: Settings;
  readonly keeper: TokenKeeper;
  /** How long a workflow's answer, an upload or a wizard's step may take. */
  readonly stepTimeoutMs: number;
  /** How long to wait before reading a stream again that ended without the event. */
  readonly pause: (ms: number) => Promise<void>;
};

const QUIET_MS = 300;

export const makeFlowx = (options: FlowxOptions) => {
  const { http, settings, keeper } = options;
  let build: { readonly id: string; readonly api: string } | undefined;

  const buildId = async (): Promise<string> => {
    const s = await settings.get();
    if (build !== undefined && build.api === s.api) return build.id;
    const info = await http<unknown>(`${s.api}/rtm/api/runtime/wks/${s.workspace}/app/${s.app}/build/info`);
    const id = text(field(info, "buildId")) ?? fail(drift(`SPV's build info carries no buildId (it carries ${keysOf(info)})`));
    build = { id, api: s.api };
    return id;
  };

  /** A GET with the bearer, read whole or as a stream: the kit's client reads neither headers nor streams. */
  const raw = async (url: string, accept: string, signal: AbortSignal): Promise<Response> => {
    for (let renewed = false; ; renewed = true) {
      const response = await options.fetch(url, { headers: { authorization: `Bearer ${await keeper.bearer()}`, accept, "flowx-platform": "web" }, signal });
      if (response.status === 401 && !renewed) {
        await response.arrayBuffer().catch(() => undefined);
        await keeper.renew();
        continue;
      }
      if (response.status === 401) fail(sessionExpired(`${new URL(url).host} answered 401: the session ended`));
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        fail({ kind: "api", status: response.status, message: `${new URL(url).host} answered ${response.status} for ${new URL(url).pathname}${body === "" ? "" : `: ${saidIn(body) ?? ""}`}` });
      }
      return response;
    }
  };

  /**
   * Read an event stream until `judge` answers, and then a moment more while
   * events still come (a replay arrives in pieces), judging all of them
   * again. Heartbeats are not counted. A stream
   * that ends unanswered is read again from its start, until the step's time
   * is up; one that breaks mid-read is read again once. Reading sends nothing.
   */
  const watch = async <T>(path: string, judge: (events: readonly SseEvent[], count: number) => T | undefined, what: string): Promise<{ readonly value: T; readonly count: number }> => {
    const s = await settings.get();
    const deadline = Date.now() + options.stepTimeoutMs;
    const host = new URL(s.api).host;
    const timeUp = (): never => fail({ kind: "api", status: 0, message: `${host} gave no answer for ${what} within ${Math.round(options.stepTimeoutMs / 1000)} s` });
    let broke = false;
    while (Date.now() < deadline) {
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      const response = await raw(`${s.api}${path}`, "text/event-stream", signal).catch((thrown: unknown) => (timedOut(thrown) ? timeUp() : cutShort(host, what, thrown)));
      const reader = response.body?.getReader();
      if (reader === undefined) return fail(drift(`SPV's event stream for ${what} has no body`));
      const sse = makeSseReader();
      const decoder = new TextDecoder();
      const events: SseEvent[] = [];
      let value: T | undefined;
      try {
        for (;;) {
          const next = reader.read();
          const chunk = await (value === undefined ? next : Promise.race([next, new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), QUIET_MS))]));
          if (chunk === "quiet") return { value: value as T, count: events.length };
          if (chunk.done) break;
          events.push(...sse.push(decoder.decode(chunk.value, { stream: true })).filter((e) => e.event !== "heartbeat"));
          value = judge(events, events.length);
        }
      } catch (thrown) {
        if (timedOut(thrown)) return timeUp();
        if (broke || asAppError(thrown) !== undefined) return cutShort(host, what, thrown);
        broke = true;
        await options.pause(500);
        continue;
      } finally {
        await reader.cancel().catch(() => undefined);
      }
      events.push(...sse.push("\n\n").filter((e) => e.event !== "heartbeat"));
      value = judge(events, events.length);
      if (value !== undefined) return { value, count: events.length };
      await options.pause(500);
    }
    return timeUp();
  };

  const open = async (name: string): Promise<Flow> => {
    const s = await settings.get();
    const go = async () => http<unknown>(`${s.api}/rtm/api/runtime/app/${s.app}/build/${await buildId()}/ui-flows/${name}`, { method: "POST", json: {}, query: { fw: "react" }, idempotent: true });
    const answer = await go().catch(async (thrown: unknown) => {
      const e = asAppError(thrown);
      // An ANAF release replaces the build: read it again once.
      if (e?.kind !== "api" || e.status < 400 || e.status >= 500) throw thrown;
      build = undefined;
      settings.forget();
      return go();
    });
    const session = text(at(answer, "session.id")) ?? fail(drift(`SPV's ${name} flow opened without a session (it carries ${keysOf(answer)})`));
    return { name, session, actions: actionsIn(field(answer, "actions")), template: field(answer, "templateConfig"), data: field(answer, "data") };
  };

  /** A workflow's answer (`workflowSuccess`'s data), or an api failure in its words. */
  const workflow = async (flow: Flow, name: string, body: Readonly<Record<string, unknown>>, sends = false): Promise<unknown> => {
    const s = await settings.get();
    const action = actionNamed(flow.actions, `SPV's ${flow.name} flow`, name);
    const rdi = action.resDefId ?? fail(drift(`SPV's ${name} action starts no workflow`));
    const started = await http<unknown>(`${s.api}/rtm/api/runtime/wks/${s.workspace}/app/${s.app}/rdi/${rdi}/start-workflow`, {
      method: "POST",
      query: { uiFlowSessionUuid: flow.session },
      json: { ...body, uiFlowSessionUuid: flow.session },
      idempotent: !sends,
    });
    const uuid = text(field(started, "workflowInstanceUuid")) ?? fail(drift(`SPV started ${name} without a workflowInstanceUuid (it carries ${keysOf(started)})`));
    const { value: done } = await watch(`/api/events/generic/${uuid}?offset=START&type=UI_FLOW_WORKFLOW_RESPONSE`, (events) => events.find((e) => e.event.startsWith("workflow")), `${name}`);
    const answer = parsed(done);
    if (done.event !== "workflowSuccess") return fail({ kind: "api", status: 0, message: `SPV's ${name} ended with ${done.event}${saidIn(field(answer, "data") ?? answer) === undefined ? "" : `: ${saidIn(field(answer, "data") ?? answer) ?? ""}`}` });
    return field(answer, "data");
  };

  const details = async (proc: Proc, node: string, context: string): Promise<NodeView> => {
    const s = await settings.get();
    const answer = await http<unknown>(`${s.api}${s.processPath}/api/runtime/process/${proc.uuid}/node/${node}/context/${context}/details`, { query: { fw: "react" } });
    return { node, actions: actionsIn(field(answer, "actions")), data: field(answer, "data"), components: componentsIn(field(answer, "templateConfig")) };
  };

  const startProcess = async (flow: Flow, resDefId: string, params: Readonly<Record<string, unknown>>): Promise<Proc> => {
    const s = await settings.get();
    const answer = await http<unknown>(`${s.api}/rtm/api/runtime/app/${s.app}/build/${await buildId()}/process-rdi/${resDefId}/start`, {
      method: "POST",
      query: { uiFlowSessionUuid: flow.session },
      json: params,
      idempotent: true,
    });
    const uuid = text(field(answer, "uuid")) ?? fail(drift(`SPV started a ${flow.name} process without a uuid (it carries ${keysOf(answer)})`));
    const first = (field(answer, "tokens") as readonly unknown[] | undefined)?.[0];
    return { uuid, token: text(field(first, "uuid")) ?? "", node: "", context: text(field(first, "currentContext")) ?? "main", seen: 0 };
  };

  /**
   * Walk the process to the next node `is` recognises: past `proc.node`,
   * through any node that is not it. A form that refuses the step stays where
   * it is with its validation words, answered as `refused`.
   */
  const arrive = async (proc: Proc, is: (view: NodeView) => boolean, what: string): Promise<{ readonly kind: "at"; readonly proc: Proc; readonly view: NodeView } | { readonly kind: "refused"; readonly proc: Proc; readonly messages: readonly string[] }> => {
    let from = proc.node;
    let current = proc;
    for (let hops = 0; hops < 8; hops += 1) {
      const seen = current.seen;
      const { value, count } = await watch(
        `/api/events/process-instance/${current.uuid}?offset=START`,
        (events) => {
          const p = progressIn(events, seen);
          const refused = p.data.flatMap(validationIn);
          if (p.last !== undefined && p.last.node !== from) return { moved: p.last, refused: [] as readonly string[] };
          return refused.length > 0 ? { moved: undefined, refused } : undefined;
        },
        what,
      );
      if (value.moved === undefined) return { kind: "refused", proc: { ...current, seen: count }, messages: value.refused };
      current = { ...current, token: value.moved.token, node: value.moved.node, context: value.moved.context, seen: count };
      const view = await details(current, current.node, current.context);
      if (is(view)) return { kind: "at", proc: current, view };
      const refused = validationIn(view.data);
      if (refused.length > 0) return { kind: "refused", proc: current, messages: refused };
      from = current.node;
    }
    return fail(drift(`SPV's wizard passed eight steps without reaching ${what}`));
  };

  /**
   * Run a node's action with `values` at its data paths (bodyFor), or with
   * `exact` as the body (an upload action's). The token it answers with is
   * where the process goes on. Never repeated once SPV may have acted on it.
   */
  const execute = async (proc: Proc, action: FlowAction, values: Readonly<Record<string, unknown>>, how: { readonly exact?: Readonly<Record<string, unknown>> } = {}): Promise<Proc> => {
    const s = await settings.get();
    const answer = await http<unknown>(`${s.api}${s.processPath}/api/runtime/process/${proc.uuid}/token/${proc.token}/ui-action/${action.uuid}/context/${action.context}/execute`, {
      method: "POST",
      json: how.exact ?? bodyFor(action, values),
      idempotent: false,
    });
    return { ...proc, token: text(field(answer, "tokenUuid")) ?? proc.token };
  };

  /**
   * After a send: read the process until a node's data holds what `find`
   * looks for, through the nodes it moves to and the same node again (its
   * data can follow it). `missing`: it never showed, with the last data read.
   */
  const confirm = async <T>(proc: Proc, find: (data: unknown) => T | undefined, what: string): Promise<{ readonly kind: "found"; readonly value: T } | { readonly kind: "refused"; readonly messages: readonly string[] } | { readonly kind: "missing"; readonly data: unknown }> => {
    const first = await arrive(proc, () => true, what);
    if (first.kind === "refused") return first;
    let { proc: current, view } = first;
    const tries = Math.max(1, Math.ceil(options.stepTimeoutMs / 1000));
    for (let n = 0; ; n += 1) {
      const value = find(view.data);
      if (value !== undefined) return { kind: "found", value };
      const refused = validationIn(view.data);
      if (refused.length > 0) return { kind: "refused", messages: refused };
      if (n === tries) return { kind: "missing", data: view.data };
      await options.pause(1000);
      const { value: last } = await watch(`/api/events/process-instance/${current.uuid}?offset=START`, (events) => progressIn(events, 0).last, what);
      current = { ...current, token: last.token, node: last.node, context: last.context };
      view = await details(current, current.node, current.context);
    }
  };

  /** The node's form read again until its data shows what `check` looks for (an attachment taken), about once a second. */
  const awaitData = async (proc: Proc, check: (data: unknown) => boolean, what: string): Promise<NodeView> => {
    const tries = Math.max(1, Math.ceil(options.stepTimeoutMs / 1000));
    for (let n = 0; n < tries; n += 1) {
      const view = await details(proc, proc.node, proc.context);
      if (check(view.data)) return view;
      await options.pause(1000);
    }
    return fail({ kind: "api", status: 0, message: `SPV did not show ${what} within ${Math.round(options.stepTimeoutMs / 1000)} s` });
  };

  const enumeration = async (name: string, child?: string): Promise<readonly { readonly code: string; readonly label: string; readonly order: number; readonly child: string | undefined }[]> => {
    const s = await settings.get();
    const answer = await http<unknown>(`${s.api}/rtm/api/runtime/app/${s.app}/build/${await buildId()}/rt/enumeration/rn/${name}`, {
      query: child === undefined ? {} : { childEnumName: child },
      headers: { "accept-language": "ro" },
    });
    if (!Array.isArray(answer)) return fail(drift(`SPV's ${name} list is not a list (it carries ${keysOf(answer)})`));
    return answer
      .map((e: unknown) => ({ code: text(field(e, "code")) ?? "", label: text(field(e, "content")) ?? "", order: Number(field(e, "order") ?? 0), child: text(at(e, "childContentDescription.name")) }))
      .filter((e) => e.code !== "")
      .sort((a, b) => a.order - b.order);
  };

  /** A file into SPV's temporary store, for an upload action to take. */
  const tempUpload = async (file: { readonly name: string; readonly type: string; readonly bytes: Uint8Array }): Promise<string> => {
    const s = await settings.get();
    const { body, contentType } = multipartBody([{ name: "file", file }]);
    const answer = await http<unknown>(`${s.api}/document/internal/wks/${s.workspace}/temp-files/upload`, { method: "POST", body: { contentType, data: body }, idempotent: true });
    return text(field(answer, "id")) ?? fail(drift(`SPV's temporary upload answered without an id (it carries ${keysOf(answer)})`));
  };

  /** A temporary file handed to a UI flow's upload action; answers what the flow made of it. */
  const flowUpload = async (flow: Flow, action: FlowAction, tempId: string): Promise<unknown> => {
    const s = await settings.get();
    await http<unknown>(`${s.api}${s.processPath}/api/runtime/wks/${s.workspace}/appId/${s.app}/ui-flow/${flow.session}/upload`, {
      method: "POST",
      query: { uiActionFlowxUuid: action.uuid },
      json: { tempFileId: tempId },
      idempotent: true,
    });
    const { value: done } = await watch(`/api/events/generic/${tempId}?offset=START&type=UI_FLOW_FILE_UPLOAD`, (events) => events.find((e) => /upload/i.test(e.event)), "the upload");
    const answer = at(parsed(done), "data");
    if (done.event !== "uploadSuccess") return fail({ kind: "refused", message: `SPV did not take the file (${done.event})${saidIn(answer) === undefined ? "" : `: ${saidIn(answer) ?? ""}`}` });
    return answer;
  };

  /** A document behind the bearer (a Document Plugin URL), with the headers it came with. Only on SPV's own site. */
  const document = async (url: string): Promise<{ readonly bytes: Uint8Array; readonly headers: Headers }> => {
    const s = await settings.get();
    const site = (host: string) => host.split(".").slice(-2).join(".");
    const target = new URL(url, s.api);
    if (target.protocol !== "https:" && new URL(s.api).protocol === "https:") fail(drift(`SPV pointed a download at ${target.protocol}//${target.host}, not https`));
    if (site(target.hostname) !== site(new URL(s.api).hostname)) fail(drift(`SPV pointed a download at another site (${target.host}); it was not fetched`));
    try {
      const response = await raw(target.toString(), "*/*", AbortSignal.timeout(options.stepTimeoutMs));
      return { bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
    } catch (thrown) {
      return cutShort(target.host, "the document", thrown);
    }
  };

  return { open, workflow, startProcess, arrive, confirm, execute, awaitData, details, enumeration, tempUpload, flowUpload, document };
};

export type Flowx = ReturnType<typeof makeFlowx>;
