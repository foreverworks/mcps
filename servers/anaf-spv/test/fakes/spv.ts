/**
 * A fake SPV (spv.anaf.ro), behind a fetch function: its run-time settings,
 * its Keycloak (authorization with PKCE, tokens that lapse on the test's
 * clock, refresh tokens that rotate), ANAF's sign-in pages with an e-mailed
 * code, and the FlowX API the app runs on: the message list, the request and
 * contact wizards, uploads and filing. It answers in the shapes the real one
 * does, trimmed to what this server reads, with invented data only.
 */
import { createHash } from "node:crypto";

export const PORTAL = "https://spv.anaf.ro";
export const API = "https://api-spv.anaf.ro";
export const AUTH = "https://auth.anaf.ro";
const ISSUER = `${PORTAL}/auth/realms/spv-test`;
const REDIRECT = `${PORTAL}/spv/`;
const CLIENT = "spv-web-test";
const WKS = "wks-test";
const APP = "app-test";
const BUILD = "build-test";

export const CNP = "2990101999999";
export const USERNAME = "ana.popescu";
export const PASSWORD = "correct horse battery staple";
export const COMPANY = "12345678";

export type FakeRow = {
  readonly id: string;
  readonly type: string;
  readonly requestId?: string;
  readonly cif?: string;
  /** dd.mm.yyyy, HH:MM, as the list shows it. */
  readonly posted: string;
  readonly archived: string;
  readonly details: string;
  readonly fileName: string;
  readonly bytes: Uint8Array;
};

export const pdf = (text: string): Uint8Array => new TextEncoder().encode(`%PDF-1.4\n${text}\n%%EOF\n`);

export const ROWS: readonly FakeRow[] = [
  {
    id: "7000003",
    type: "DECIZIE",
    posted: "03.03.2026, 10:00",
    archived: "04.05.2026, 10:00",
    details: `Decizii de calcul accesorii PF pentru CIF ${CNP}, prelucrata la 02-03-2026`,
    fileName: "SV00000000002.pdf",
    bytes: pdf("decizie accesorii"),
  },
  {
    id: "7000002",
    type: "RASPUNS SOLICITARE",
    requestId: "190000001",
    posted: "02.02.2026, 09:00",
    archived: "03.04.2026, 09:00",
    details: `Obligatii de plata pentru CNP ${CNP}`,
    fileName: "190000001_Obligatii_de_plata.pdf",
    bytes: pdf("obligatii"),
  },
  {
    id: "7000001",
    type: "PLATA",
    requestId: "44000001",
    posted: "15.01.2021, 08:00",
    archived: "15.01.2031, 08:00",
    details: `Plati pentru CNP ${CNP}`,
    fileName: "44000001_spv_plati.pdf",
    bytes: pdf("plata"),
  },
];

let rowIds = 8_000_000;

/** The answer to a request, as SPV posts it: a RASPUNS SOLICITARE row whose file is named after the request. */
export const replyRow = (requestId: string, at: string): FakeRow => ({
  id: String((rowIds += 1)),
  type: "RASPUNS SOLICITARE",
  requestId,
  posted: at,
  archived: "01.01.2027, 00:00",
  details: `Obligatii de plata pentru CNP ${CNP}`,
  fileName: `${requestId}_Obligatii_de_plata.pdf`,
  bytes: pdf(`raspuns ${requestId}`),
});

export const PERSON_TYPES = ["C168", "Duplicat Recipisa", "Duplicat declaratie unica", "Istoric declaratii PF", "Obligatii de plata", "Interogari Banci", "Notificare", "Situatie Sintetica", "Neconcordante D394"];
const COMPANY_TYPES = ["Bilant anual", "Fisa Rol Completa", "Obligatii de plata", "D394"];

const CATEGORIES = [
  { code: "3", content: "Asistență și îndrumare de specialitate în domeniul fiscal", order: 1 },
  { code: "6", content: "Solicitare înscriere în audiență", order: 2 },
  { code: "1", content: "Cereri,sesizări sau propuneri (petiții reglementate de OG nr.27/2002)", order: 3, child: "subcatPetitii" },
  { code: "2", content: "Informații generale de interes public (conform Legii 544/2001)", order: 4, child: "subcatInfo" },
  { code: "5", content: "Asistență tehnică servicii informatice", order: 5, child: "subcatTehnic" },
];

const SUBCATEGORIES: Readonly<Record<string, readonly { readonly code: string; readonly content: string }[]>> = {
  subcatPetitii: [
    { code: "1", content: "Cazuri de evaziune fiscală" },
    { code: "30", content: "Cereri" },
    { code: "4", content: "Altele" },
  ],
  subcatInfo: [
    { code: "5", content: "Acte normative, reglementări" },
    { code: "9", content: "Altele" },
  ],
  subcatTehnic: [
    { code: "51", content: "Spațiul privat virtual" },
    { code: "58", content: "Alt domeniu" },
  ],
};

const MONTHS = Array.from({ length: 12 }, (_, i) => ({ code: String(i + 1).padStart(2, "0"), content: `Luna ${i + 1}`, order: i + 1 }));

/** What the fake's contact form received. */
export type ContactPost = {
  readonly cif: string;
  readonly category: string;
  readonly subcategory: string | undefined;
  readonly text: string;
  readonly file: { readonly name: string; readonly type: string; readonly bytes: Uint8Array } | undefined;
};

export type FakeSpvOptions = {
  /** Called with each code SPV "e-mails". */
  readonly mail: (code: string) => void;
  /** The clock tokens lapse by; the test's own. */
  readonly now?: () => number;
  readonly rows?: FakeRow[];
  /** A request type SPV refuses, and in which words. */
  readonly refuse?: { readonly type: string; readonly message: string };
};

type Json = Record<string, unknown>;

const json = (value: unknown, status = 200, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
const html = (body: string, headers: Record<string, string> = {}): Response => new Response(body, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const redirect = (location: string, cookies: readonly string[] = []): Response => {
  const headers = new Headers({ location });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status: 302, headers });
};
const sse = (events: readonly { readonly event: string; readonly data: unknown }[]): Response =>
  new Response(events.map((e) => `event: ${e.event}\ndata: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/** A body cut short: its first piece arrives, then the connection drops mid-read. */
const cut = (contentType: string, first: string): Response => {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if ((pulls += 1) === 1) controller.enqueue(new TextEncoder().encode(first));
      else controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": contentType } });
};
const cutStream = (): Response => cut("text/event-stream", "event: heartbeat\ndata: \n\n");

/** The actions that send: the request, the contact message, and the filing's workflow. */
const SENDS = ["ua-r3-send", "ua-c4-send"];

const action = (name: string, uuid: string, extra: Json = {}): Json => ({ name, actionName: name, type: "ACTION", uiActionFlowxUuid: uuid, keys: [], customBody: {}, context: "main", params: {}, ...extra });
const wf = (name: string, uuid: string, rdi: string): Json => ({ name, type: "START_WORKFLOW", uiActionFlowxUuid: uuid, keys: null, customBody: {}, params: { workflow: { resDefId: rdi, startParams: "" } } });

const comp = (componentIdentifier: string, key: string, label = ""): Json => ({ componentIdentifier, key, displayOptions: { flowxProps: { label } } });

const passwordPage = (action: string, message?: string) => `<!DOCTYPE html><html><head><title>Autentificare</title></head><body>
${message === undefined ? "" : `<div class="error-message">${message}</div>`}
<form method="post" action="${action}"><input type="hidden" name="operation" value="verify">
<label>Utilizator</label><input type="text" name="username" value=""><label>Parola</label><input type="password" name="password" value="">
<input type="submit" value="Autentificare"></form></body></html>`;

const codePage = (action: string, message?: string) => `<!DOCTYPE html><html><head><title>Cod de siguranta</title></head><body>
${message === undefined ? "" : `<div class="error-message">${message}</div>`}
<p>Introduceti codul de siguranta primit pe e-mail. Codul expira dupa 300 secunde.</p>
<form method="post" action="${action}"><input type="hidden" name="operation" value="verify"><input type="hidden" name="otp.user.otp-hint" value="hint-1">
<input type="text" name="otp.user.otp" value=""><input type="submit" value="Trimite"></form>
<form method="post" action="${action}"><input type="hidden" name="operation" value="generate"><input type="submit" value="Retrimite codul"></form></body></html>`;

type Proc = { kind: "request" | "contact"; node: string; token: number; events: { event: string; data: unknown }[]; data: Json; flow: string; later?: (() => void) | undefined };

/**
 * The fake. `state` is what a test inspects and sets: how many passwords and
 * codes were posted, the requests registered, the downloads, the contact
 * messages and filings received.
 */
export const makeFakeSpv = (given: FakeSpvOptions) => {
  const options = { now: Date.now, ...given };
  const rows = options.rows ?? [...ROWS];
  let counter = 0;
  const next = (prefix: string) => `${prefix}${++counter}`;
  const authorizations = new Map<string, { state: string; challenge: string; stage: "password" | "code" | "done"; code?: string; user?: string }>();
  const codes = new Map<string, { challenge: string; user: string; used: boolean }>();
  /** A sign-in's tokens: alive until SPV ends it. */
  type Grant = { alive: boolean; access: string; accessUntil: number; refresh: string; refreshUntil: number };
  const grants: Grant[] = [];
  const workflows = new Map<string, { event: string; data: unknown }>();
  const uploads = new Map<string, { event: string; data: unknown }>();
  const temps = new Map<string, { name: string; type: string; bytes: Uint8Array }>();
  const flowPages = new Map<string, number>();
  const procs = new Map<string, Proc>();
  const documents = new Map<string, FakeRow>();
  const state = {
    passwordPosts: 0,
    codePosts: 0,
    /** Refreshes SPV honoured. */
    refreshes: 0,
    /** Refresh tokens used after they were replaced (a refresh that lost a race). */
    staleRefreshes: 0,
    downloads: [] as string[],
    /** The step 2 body of each registered request. */
    requests: [] as Json[],
    refusals: 0,
    replies: 0,
    /** The codes SPV sent, newest last. */
    codes: [] as string[],
    /** Message list reads (a page each): listings and keepalive probes. */
    pageLoads: 0,
    messageOpens: 0,
    /** How many rows a page of the list shows. */
    pageSize: 10,
    /** Set by a test: documents are served as Document Plugin URLs (with the bearer) instead of data: URLs. */
    pluginDownloads: false,
    /** Set by a test: the session ends just before the next download. */
    expireBeforeDownload: false,
    /** Set by a test: rows SPV posts right after it serves the next listing, ahead of the others. */
    arriving: [] as FakeRow[],
    /** Set by a test: how long SPV takes to answer each call, so calls made together overlap. */
    latencyMs: 0,
    /** What the contact form received, in order. */
    contacts: [] as ContactPost[],
    /** Set by a test: the contact form answers the send without a registration number. */
    contactSilently: false,
    /** Set by a test: the contact form refuses the send with this message. */
    contactRefusal: undefined as string | undefined,
    /** The PDFs filed. */
    uploads: [] as { file: { name: string; bytes: Uint8Array } }[],
    /** Set by a test: the next filing is refused in these words. */
    uploadRefusal: undefined as string | undefined,
    /** Set by a test: SPV reads no declaration in the next PDF. */
    unreadablePdf: false,
    /** Set by a test: no host answers (a refused connection). */
    down: false,
    /** Set by a test: how many of the next process streams break mid-read. */
    cutStreams: 0,
    /** Set by a test: once something is sent, every event stream breaks mid-read. */
    cutAfterSend: false,
    /** Set by a test: the answer to a send's action breaks mid-read. */
    cutSendAnswer: false,
    /** Set by a test: event streams find no one (the connection is reset). */
    resetStreams: false,
    /** Set by a test: a document served by the document store breaks mid-read. */
    cutDocuments: false,
    /** A send went through. */
    sent: false,
    /** Every node action posted, in order. */
    steps: [] as string[],
    /** Set by a test: this node action answers 500. */
    failStep: undefined as string | undefined,
    /** Set by a test: a change to the data a summary node shows. */
    tamper: undefined as ((data: Json) => void) | undefined,
    /** Set by a test: the number a send answers comes a node later, or later on the same node. */
    late: undefined as "node" | "data" | undefined,
    /** Set by a test: ANAF's sign-in points a form, or a redirect, at http. */
    plain: undefined as "form" | "redirect" | undefined,
    /** Requests made over http. */
    plainRequests: 0,
  };

  const pageRows = (page: number) => rows.slice((page - 1) * state.pageSize, page * state.pageSize);
  const pageCount = () => Math.max(1, Math.ceil(rows.length / state.pageSize));
  const rowJson = (r: FakeRow): Json => ({
    id: r.id,
    idSolicitare: r.requestId ?? "",
    cif: r.cif ?? CNP,
    tipDocument: r.type,
    tipDocumentId: 1,
    dataPrimirii: r.posted,
    termenSPV: r.archived,
    detalii: r.details,
    read: false,
    uploadedFile: null,
  });
  const listAnswer = (page: number): Json => ({
    listaMesaje: pageRows(page).map(rowJson),
    pageNumber: String(page),
    isFirstPage: page === 1,
    isLastPage: page >= pageCount(),
    pages: Array.from({ length: pageCount() }, (_, i) => ({ number: i + 1, selected: i + 1 === page })),
    validareDate: {},
    filtersData: null,
  });

  const grantFor = (bearer: string | null): Grant | undefined => {
    const token = bearer?.replace(/^Bearer /, "");
    return grants.find((g) => g.alive && g.access === token && g.accessUntil > options.now());
  };
  const issue = (): Json => {
    const g: Grant = { alive: true, access: next("at-"), accessUntil: options.now() + 300_000, refresh: next("rt-"), refreshUntil: options.now() + 900_000 };
    grants.push(g);
    return { access_token: g.access, expires_in: 300, refresh_token: g.refresh, refresh_expires_in: 900, id_token: "id-token", token_type: "Bearer" };
  };

  const progress = (p: Proc, uuid: string): void => {
    p.events.push({ event: "processMetadata", data: { progressUpdateDTO: { processInstanceUuid: uuid, tokenUuid: `tok-${p.token}`, currentNodeId: p.node, currentContext: "main" } } });
  };
  const moveTo = (p: Proc, uuid: string, node: string, data: Json = {}): void => {
    p.token += 1;
    p.node = node;
    Object.assign(p.data, data);
    p.events.push({ event: "data", data: { metadata: { targetProcessUuid: uuid }, data } });
    progress(p, uuid);
  };
  const refuse = (p: Proc, uuid: string, message: string): void => {
    p.events.push({ event: "data", data: { metadata: { targetProcessUuid: uuid }, data: { validareDate: { mesaj: message } } } });
  };

  const DETAIL_KEYS = ["tipDocument", "anRaportare", "lunaRaportare", "lunaInceput", "lunaSfarsit", "nrInregistrare", "cuiSediuSecundar"].map((k) => `solicitare.detaliiSolicitare.${k}`);

  /** The confirmation after a send: at once, a node later, or on the same node a read later. */
  const confirm = (p: Proc, uuid: string, node: string, data: Json): void => {
    state.sent = true;
    if (state.late === "node") {
      moveTo(p, uuid, `${node}-wait`);
      p.later = () => moveTo(p, uuid, node, data);
    } else if (state.late === "data") {
      moveTo(p, uuid, node);
      p.later = () => void Object.assign(p.data, data);
    } else moveTo(p, uuid, node, data);
  };

  /** The node's form as the details call answers it. */
  const nodeView = (p: Proc): Json => {
    const views: Record<string, { actions: Json[]; template: Json[] }> = {
      r1: {
        actions: [action("save", "ua-r1-save", { keys: ["solicitare.contribuabil.cnp", "solicitare.contribuabil.cif"] }), action("saveData", "ua-r1-next", { keys: [""], customBody: null })],
        template: [comp("INPUT", "solicitare.contribuabil.cnp", "@@CNP"), comp("BUTTON", "", "@@Continue")],
      },
      r2: {
        actions: [action("saveData", "ua-r2-next", { keys: [...DETAIL_KEYS, "actiune"], customBody: { actiune: "continua" } }), action("saveData", "ua-r2-back", { keys: ["actiune"], customBody: { actiune: "inapoi" } })],
        template: [comp("SELECT", "solicitare.detaliiSolicitare.tipDocument", "@@Tip"), comp("INPUT", "solicitare.detaliiSolicitare.anRaportare", "@@An")],
      },
      r3: {
        actions: [action("saveData", "ua-r3-send", { keys: ["actiune"], customBody: { actiune: "continua" } }), action("saveData", "ua-r3-back", { keys: ["actiune"], customBody: { actiune: "inapoi" } })],
        template: [comp("BUTTON", "", "@@Back"), comp("BUTTON", "", "@@Trimite_Cererea")],
      },
      r4: { actions: [], template: [comp("TEXT", "", "@@Solicitari_Confirmare_Titlu")] },
      c1: {
        actions: [action("save", "ua-c1-save", { keys: ["cif", "cnp"] }), action("saveData", "ua-c1-next", { keys: ["cnp", "actiune"], customBody: { actiune: "inainte" } })],
        template: [comp("INPUT", "cnp", "@@CNP")],
      },
      c2: {
        actions: [action("saveData", "ua-c2-next", { keys: ["actiune", "ASIST_PUBLIC.CODCATEG", "ASIST_PUBLIC.CODSUBCATEG"], customBody: { actiune: "inainte" } })],
        template: [comp("SELECT", "ASIST_PUBLIC.CODCATEG", "@@Categorie"), comp("SELECT", "ASIST_PUBLIC.CODSUBCATEG", "@@Subcategorie")],
      },
      c3: {
        actions: [
          action("uploadFile", "ua-c3-upload", { type: "UPLOAD", keys: null }),
          action("removeFile", "ua-c3-remove"),
          action("saveData", "ua-c3-next", { keys: ["actiune", "ASIST_PUBLIC.solicitare.intrebare"], customBody: { actiune: "inainte" } }),
        ],
        template: [comp("TEXTAREA", "ASIST_PUBLIC.solicitare.intrebare", "@@Intrebare"), comp("FILE_UPLOAD", "uploadedFile", "@@Fisier")],
      },
      c4: {
        actions: [action("saveData", "ua-c4-send", { keys: ["actiune"], customBody: { actiune: "inainte" } }), action("saveData", "ua-c4-back", { keys: ["actiune"], customBody: { actiune: "inapoi" } })],
        template: [comp("BUTTON", "", "@@Inapoi"), comp("BUTTON", "", "@@COMUNE_Trimite")],
      },
      c5: { actions: [], template: [comp("TEXT", "", "@@Confirmare")] },
    };
    const v = views[p.node] ?? { actions: [], template: [] };
    return { actions: v.actions, data: p.data, templateConfig: [{ componentIdentifier: "PAGE", templateConfig: v.template }], mappings: {}, navigationTree: [] };
  };

  const deep = (o: unknown, path: string): unknown => path.split(".").reduce<unknown>((x, k) => (typeof x === "object" && x !== null ? (x as Json)[k] : undefined), o);

  /** Run a node's action, as the process does. */
  const execute = (p: Proc, uuid: string, ua: string, body: Json): void => {
    const data = p.data;
    switch (ua) {
      case "ua-r1-next":
        moveTo(p, uuid, "r2", { solicitare: { contribuabil: deep(body, "solicitare.contribuabil") } });
        return;
      case "ua-r2-next": {
        const type = String(deep(body, "solicitare.detaliiSolicitare.tipDocument") ?? "");
        if (options.refuse?.type === type) {
          state.refusals += 1;
          refuse(p, uuid, options.refuse.message);
          return;
        }
        data["pending"] = body;
        moveTo(p, uuid, "r3", { solicitare: { ...(data["solicitare"] as Json), detaliiSolicitare: { tipDocument: type } } });
        state.tamper?.(p.data);
        return;
      }
      case "ua-r3-send": {
        const id = String(192000000 + state.requests.length + 1);
        state.requests.push({ ...(data["pending"] as Json), contribuabil: deep(data, "solicitare.contribuabil") });
        confirm(p, uuid, "r4", { solicitare: { idSolicitare: id, stare: "inregistrata" } });
        return;
      }
      case "ua-c1-save":
        data["cif"] = body["cif"];
        return;
      case "ua-c1-next":
        moveTo(p, uuid, "c2", { ASIST_PUBLIC: { CODCATEG: "" }, validareDate: {}, linkuri: {}, categoriiCuSubcategorii: ["1", "2", "5", "7"] });
        return;
      case "ua-c2-next":
        data["chosen"] = body["ASIST_PUBLIC"];
        moveTo(p, uuid, "c3", { uploadedFile: {} });
        return;
      case "ua-c3-upload": {
        const temp = temps.get(String(body["uploadFileTempFileId"] ?? ""));
        if (temp !== undefined) data["uploadedFile"] = { originalFileName: temp.name, mimeType: temp.type, filePath: `fs/${temp.name}`, error: null };
        data["attached"] = temp;
        return;
      }
      case "ua-c3-next": {
        const intrebare = String(deep(body, "ASIST_PUBLIC.solicitare.intrebare") ?? "");
        if (intrebare.trim() === "") {
          refuse(p, uuid, "Intrebarea este obligatorie");
          return;
        }
        const chosen = data["chosen"] as Json;
        // The summary names the subcategory only in its page's translations, not among the form's values.
        const children = chosen["CODSUBCATEG"] === undefined ? [] : [{ code: chosen["CODSUBCATEG"] }];
        moveTo(p, uuid, "c4", { numeComplet: "POPESCU ANA", ASIST_PUBLIC: { CODCATEG: chosen["CODCATEG"], solicitare: { intrebare } }, translations: { result: { entries: [{ code: chosen["CODCATEG"], children }] } } });
        state.tamper?.(p.data);
        return;
      }
      case "ua-c4-send": {
        const chosen = data["chosen"] as Json;
        const attached = data["attached"] as { name: string; type: string; bytes: Uint8Array } | undefined;
        state.contacts.push({
          cif: String((data["cif"] as string | undefined) || data["cnp"]),
          category: String(chosen["CODCATEG"]),
          subcategory: chosen["CODSUBCATEG"] === undefined ? undefined : String(chosen["CODSUBCATEG"]),
          text: String(deep(data, "ASIST_PUBLIC.solicitare.intrebare")),
          file: attached,
        });
        if (state.contactRefusal !== undefined) {
          refuse(p, uuid, state.contactRefusal);
          return;
        }
        // The new portal's page after the send: the form's id, no named number and no date.
        confirm(p, uuid, "c5", state.contactSilently ? { trimis: true } : { idFormular: 5000000 + state.contacts.length, inrolare: {}, linkuri: { linkFormular: "", linkPaginaPrincipala: "" } });
        return;
      }
      default:
        return;
    }
  };

  /** A workflow's answer, computed when it starts. */
  const runWorkflow = (rdi: string, session: string, body: Json): { event: string; data: unknown } => {
    const ok = (data: unknown) => ({ event: "workflowSuccess", data: { data, outputDelivery: "ok" } });
    switch (rdi) {
      case "rdi-list": {
        state.pageLoads += 1;
        const page = body["actionType"] === "load" ? 1 : Number(body["pageNumber"]) + 1;
        flowPages.set(session, page);
        const answer = listAnswer(page);
        rows.unshift(...state.arriving.splice(0));
        return ok(answer);
      }
      case "rdi-dl": {
        const page = flowPages.get(session) ?? 1;
        const asked = body["downloadMessage"] as Json;
        const listed = pageRows(page).map((r) => {
          if (r.id !== asked["id"]) return rowJson(r);
          state.downloads.push(r.fileName);
          if (!state.pluginDownloads) return { ...rowJson(r), numeFisier: r.fileName, dataDescarcare: "12.10.2026", downloadBaseURL: `data:application/pdf;base64,${Buffer.from(r.bytes).toString("base64")}` };
          const doc = next("doc-");
          documents.set(doc, r);
          return { ...rowJson(r), numeFisier: "document.pdf", dataDescarcare: "12.10.2026", downloadBaseURL: `${API}/document/files/${doc}` };
        });
        return ok({ ...listAnswer(page), listaMesaje: listed });
      }
      case "rdi-init":
        return ok({ acceptFisier: ".pdf", cui: CNP, limitaFisierMb: 25, linkuri: {} });
      case "rdi-meta": {
        const unreadable = state.unreadablePdf;
        state.unreadablePdf = false;
        return ok(unreadable ? { fileConfig: { disabled: true, buttonLabel: "x" }, metadate: { hZipLength: 0, hXmlLength: 0, name: "" } } : { fileConfig: { disabled: false, buttonLabel: "Depune" }, metadate: { hZipLength: 1200, hXmlLength: 3400, name: "d212.xml" } });
      }
      case "rdi-drop":
        return ok({});
      case "rdi-file": {
        const path = String(body["filePath"] ?? "");
        const file = temps.get(path.replace(/^fs\//, ""));
        state.uploads.push({ file: { name: file?.name ?? "", bytes: file?.bytes ?? new Uint8Array() } });
        if (state.uploadRefusal !== undefined) {
          const said = state.uploadRefusal;
          state.uploadRefusal = undefined;
          return ok({ validareDate: { mesaj: said } });
        }
        state.sent = true;
        const index = String(16000000 + state.uploads.length);
        const registration = String(1200000000 + state.uploads.length);
        // SPV posts the declaration and its receipt within seconds.
        rows.unshift(
          { id: next("90"), type: "RECIPISA", posted: "12.10.2026, 23:00", archived: "12.12.2026, 23:00", details: `recipisa pentru CIF ${CNP}, tip D212, numar_inregistrare INTERNT-${registration}-2026/12-10-2026, perioada raportare 12.2025`, fileName: `${registration}.pdf`, bytes: pdf(`recipisa ${registration}`) },
          { id: next("91"), type: "DECLARATIE", posted: "12.10.2026, 23:00", archived: "12.12.2026, 23:00", details: `depunere declaratie unica pentru CIF ${CNP} pentru anul 2025 si luna 12`, fileName: `${index}_depunere.pdf`, bytes: pdf(`declaratie ${index}`) },
        );
        return ok({ numarDepunere: index });
      }
      default:
        return { event: "workflowError", data: { message: `no workflow ${rdi}` } };
    }
  };

  const FLOWS: Record<string, () => Json> = {
    MESAGERIE: () => ({ actions: [wf("[MESAGERIE]initConstanteInfoDoc", "ua-m0", "rdi-m0"), wf("toateMesajele", "ua-list", "rdi-list"), wf("descarcaMesaj_workflow", "ua-dl", "rdi-dl")], templateConfig: [] }),
    SOLICITARI_INFORMATII: () => ({ actions: [], templateConfig: [{ componentIdentifier: "PROCESS_RENDERER", displayOptions: { flowxProps: { process: { resDefId: "rdi-req" } } } }] }),
    SPV_FORMULAR_CONTACT: () => ({ actions: [{ name: "Formular_Contact_SPV", type: "START_PROCESS", uiActionFlowxUuid: "ua-contact", params: { process: { resDefId: "rdi-contact", startParams: "" } } }], templateConfig: [] }),
    DEPUNERE_DECLARATII_PF: () => ({
      actions: [
        wf("[DEPUNERE_DECLARATII_PF] initConstante", "ua-d0", "rdi-init"),
        wf("[PF_DD] nrDepunere", "ua-d1", "rdi-file"),
        wf("[PF_DD] stergeFisier", "ua-d2", "rdi-drop"),
        { name: "uploadFile", type: "UPLOAD", uiActionFlowxUuid: "ua-d3", params: { responseKey: "file" } },
        wf("getMetadata", "ua-d4", "rdi-meta"),
      ],
      templateConfig: [],
    }),
  };

  const signInHandler = async (url: URL, method: string, body: URLSearchParams | undefined): Promise<Response> => {
    if (url.pathname === "/spv/env-config.js") {
      return new Response(
        `window._env_ = {\n  "BASE_API_URL": "${API}",\n  "PROCESS_API_PATH": "/onboarding",\n  "WORKSPACE_ID": "${WKS}",\n  "APP_ID": "${APP}",\n  "KEYCLOAK_ISSUER": "${ISSUER}",\n  "KEYCLOAK_CLIENT_ID": "${CLIENT}",\n  "KEYCLOAK_REDIRECT_URI": "${REDIRECT}",\n  "KEYCLOAK_SCOPES": "openid profile email offline_access",\n  "IDLE_TIMEOUT_MINUTES": "15"\n};\n`,
        { status: 200, headers: { "content-type": "application/javascript" } },
      );
    }
    if (url.pathname === `${new URL(ISSUER).pathname}/protocol/openid-connect/auth`) {
      const q = url.searchParams;
      if (q.get("kc_idp_hint") !== "oidc" || q.get("code_challenge_method") !== "S256" || q.get("client_id") !== CLIENT || q.get("redirect_uri") !== REDIRECT) return new Response("bad authorization", { status: 400 });
      const id = next("as-");
      authorizations.set(id, { state: q.get("state") ?? "", challenge: q.get("code_challenge") ?? "", stage: "password" });
      return redirect(`${AUTH}/uid/sps/authsvc/policy/userpassotp?StateId=${id}`, [`KC_RESTART=${id}; Path=${new URL(ISSUER).pathname}/; HttpOnly`]);
    }
    if (url.pathname === `${new URL(ISSUER).pathname}/broker/oidc/endpoint`) {
      const a = authorizations.get(url.searchParams.get("StateId") ?? "");
      if (a === undefined || a.stage !== "done" || a.user === undefined) return new Response("expired", { status: 400 });
      const code = next("code-");
      codes.set(code, { challenge: a.challenge, user: a.user, used: false });
      return redirect(`${REDIRECT}?state=${encodeURIComponent(a.state)}&session_state=x&code=${code}`);
    }
    if (url.pathname === `${new URL(ISSUER).pathname}/protocol/openid-connect/token` && method === "POST") {
      const grant = body?.get("grant_type");
      if (body?.get("client_id") !== CLIENT) return json({ error: "invalid_client" }, 401);
      if (grant === "authorization_code") {
        const c = codes.get(body?.get("code") ?? "");
        const verifier = body?.get("code_verifier") ?? "";
        if (c === undefined || c.used || createHash("sha256").update(verifier).digest("base64url") !== c.challenge || body?.get("redirect_uri") !== REDIRECT) return json({ error: "invalid_grant", error_description: "Code not valid" }, 400);
        c.used = true;
        return json(issue());
      }
      if (grant === "refresh_token") {
        const token = body?.get("refresh_token") ?? "";
        const g = grants.find((x) => x.refresh === token);
        if (g === undefined) {
          if (grants.some((x) => x.refresh !== token)) state.staleRefreshes += 1;
          return json({ error: "invalid_grant", error_description: "Invalid refresh token" }, 400);
        }
        if (!g.alive || g.refreshUntil <= options.now()) return json({ error: "invalid_grant", error_description: "Session not active" }, 400);
        state.refreshes += 1;
        g.access = next("at-");
        g.accessUntil = options.now() + 300_000;
        g.refresh = next("rt-");
        g.refreshUntil = options.now() + 900_000;
        return json({ access_token: g.access, expires_in: 300, refresh_token: g.refresh, refresh_expires_in: 900, token_type: "Bearer" });
      }
      return json({ error: "unsupported_grant_type" }, 400);
    }
    if (url.pathname === `${new URL(ISSUER).pathname}/protocol/openid-connect/logout` && method === "POST") {
      const g = grants.find((x) => x.refresh === body?.get("refresh_token"));
      if (g !== undefined) g.alive = false;
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  };

  const isamHandler = (url: URL, method: string, body: URLSearchParams | undefined, cookie: string): Response => {
    const plainForm = state.plain === "form" ? AUTH.replace("https:", "http:") : "";
    const id = url.searchParams.get("StateId") ?? "";
    const a = authorizations.get(id);
    const action = `${plainForm}/uid/sps/authsvc?StateId=${id}`;
    if (a === undefined) return html("<html><body>Sesiune expirata</body></html>");
    if (method === "GET") return html(passwordPage(action), { "set-cookie": `PD-S-SESSION-ID=${id}; Domain=.anaf.ro; Path=/; Secure` });
    if (!cookie.includes(`PD-S-SESSION-ID=${id}`)) return html(passwordPage(action, "Sesiunea a expirat"));
    if (a.stage === "password") {
      state.passwordPosts += 1;
      if (body?.get("operation") !== "verify" || body.get("username") !== USERNAME || body.get("password") !== PASSWORD) return html(passwordPage(action, "Autentificare esuata. Utilizator sau parola incorecte."));
      a.stage = "code";
      a.user = USERNAME;
      a.code = String(100000 + ((state.passwordPosts * 7919 + 13) % 900000));
      state.codes.push(a.code);
      options.mail(a.code);
      return html(codePage(action));
    }
    if (a.stage === "code") {
      state.codePosts += 1;
      if (body?.get("operation") !== "verify" || body.get("otp.user.otp-hint") !== "hint-1") return html(codePage(action, "Cerere invalida"));
      if (body.get("otp.user.otp") !== a.code) {
        authorizations.delete(id);
        return html(passwordPage(action, "Codul de siguranta este incorect."));
      }
      a.stage = "done";
      const issuer = state.plain === "redirect" ? ISSUER.replace("https:", "http:") : ISSUER;
      return redirect(`${issuer}/broker/oidc/endpoint?StateId=${id}`);
    }
    return html("<html><body>Gata</body></html>");
  };

  const apiHandler = async (url: URL, method: string, headers: Headers, init: RequestInit | undefined): Promise<Response> => {
    if (url.pathname === `/rtm/api/runtime/wks/${WKS}/app/${APP}/build/info`) return json({ buildId: BUILD });
    // Every opening of the messages page counts, answered or not.
    if (url.pathname.endsWith("/ui-flows/MESAGERIE") && method === "POST") state.messageOpens += 1;
    const grant = grantFor(headers.get("authorization"));
    if (grant === undefined) return json({ message: "Unauthorized" }, 401);
    if (headers.get("flowx-platform") !== "web" && !url.pathname.startsWith("/api/events/") && !url.pathname.startsWith("/document/files/")) return json({ message: "missing flowx-platform" }, 400);
    const body = async (): Promise<Json> => JSON.parse(typeof init?.body === "string" ? init.body : new TextDecoder().decode(init?.body as Uint8Array)) as Json;
    let m: RegExpExecArray | null;
    if ((m = new RegExp(`^/rtm/api/runtime/app/${APP}/build/${BUILD}/ui-flows/([A-Z_]+)$`).exec(url.pathname)) !== null && method === "POST") {
      const flow = FLOWS[m[1] ?? ""];
      if (flow === undefined) return json({ message: "no such flow" }, 404);
      return json({ ...flow(), id: 1, name: m[1], session: { id: next("flow-session-"), status: "STARTED" }, data: {}, type: "FLOW_BASED" });
    }
    if ((m = new RegExp(`^/rtm/api/runtime/wks/${WKS}/app/${APP}/rdi/([a-z0-9-]+)/start-workflow$`).exec(url.pathname)) !== null && method === "POST") {
      const b = await body();
      const session = url.searchParams.get("uiFlowSessionUuid") ?? "";
      if (b["uiFlowSessionUuid"] !== session || session === "") return json({ message: "no session" }, 400);
      if (m[1] === "rdi-dl" && state.expireBeforeDownload) {
        state.expireBeforeDownload = false;
        for (const g of grants) g.alive = false;
        return json({ message: "Unauthorized" }, 401);
      }
      const uuid = next("wf-");
      workflows.set(uuid, runWorkflow(m[1] ?? "", session, b));
      return json({ workflowInstanceUuid: uuid });
    }
    if (url.pathname.startsWith("/api/events/")) {
      if (state.resetStreams) throw new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
      if (state.cutAfterSend && state.sent) return cutStream();
    }
    if ((m = /^\/api\/events\/generic\/([a-z0-9-]+)$/.exec(url.pathname)) !== null) {
      const done = url.searchParams.get("type") === "UI_FLOW_FILE_UPLOAD" ? uploads.get(m[1] ?? "") : workflows.get(m[1] ?? "");
      return sse([{ event: "heartbeat", data: "" }, ...(done === undefined ? [] : [done])]);
    }
    if ((m = new RegExp(`^/rtm/api/runtime/app/${APP}/build/${BUILD}/process-rdi/([a-z0-9-]+)/start$`).exec(url.pathname)) !== null && method === "POST") {
      const uuid = next("proc-");
      const request = m[1] === "rdi-req";
      const p: Proc = {
        kind: request ? "request" : "contact",
        node: request ? "r1" : "c1",
        token: 1,
        events: [],
        flow: url.searchParams.get("uiFlowSessionUuid") ?? "",
        data: request
          ? {
              metodaAutentificare: "parola",
              vizualizareTipuri: false,
              listaCnp: [{ value: CNP, label: `${CNP} - POPESCU ANA`, estePui: false, rolFiducii: false }],
              listaCif: [{ value: COMPANY, label: `${COMPANY} - EXEMPLU S.R.L.` }],
              solicitare: { contribuabil: { cif: "", cnp: CNP } },
              solicitariDisponibile: { pf: PERSON_TYPES.map((tip) => ({ tip, explicatie: "", observatie: "", perioada: "" })), pj: COMPANY_TYPES.map((tip) => ({ tip, explicatie: "", observatie: "", perioada: "" })) },
            }
          : { cif: COMPANY, cnp: CNP, tipAutentificare: "parola", listaCnp: [{ value: CNP, label: `${CNP} -- POPESCU ANA` }], listaCif: [{ value: COMPANY, label: `${COMPANY} -- EXEMPLU S.R.L.` }] },
      };
      p.events.push({ event: "processMetadata", data: { progressUpdateDTO: { processInstanceUuid: uuid, tokenUuid: "tok-0", currentNodeId: "start", currentContext: "main" } } });
      p.events.push({ event: "data", data: { metadata: { targetProcessUuid: uuid }, data: p.data } });
      progress(p, uuid);
      procs.set(uuid, p);
      return json({ uuid, processDefinitionName: request ? "Solicitari_Informatii" : "Formular_Contact_SPV", state: "STARTED", tokens: [{ uuid: "tok-0", currentNodeId: "start", currentContext: "main", state: "ACTIVE" }] });
    }
    if ((m = /^\/api\/events\/process-instance\/([a-z0-9-]+)$/.exec(url.pathname)) !== null) {
      const p = procs.get(m[1] ?? "");
      if (p === undefined) return json({ message: "no such process" }, 404);
      if (state.cutStreams > 0) {
        state.cutStreams -= 1;
        return cutStream();
      }
      return sse([{ event: "heartbeat", data: "" }, ...p.events]);
    }
    if ((m = /^\/onboarding\/api\/runtime\/process\/([a-z0-9-]+)\/node\/([a-z0-9-]+)\/context\/main\/details$/.exec(url.pathname)) !== null) {
      const p = procs.get(m[1] ?? "");
      if (p === undefined || p.node !== m[2]) return json({ message: "not the current node" }, 400);
      const answer = json(nodeView(p));
      p.later?.();
      p.later = undefined;
      return answer;
    }
    if ((m = /^\/onboarding\/api\/runtime\/process\/([a-z0-9-]+)\/token\/([a-z0-9-]+)\/ui-action\/([a-z0-9-]+)\/context\/main\/execute$/.exec(url.pathname)) !== null && method === "POST") {
      const p = procs.get(m[1] ?? "");
      if (p === undefined || m[2] !== `tok-${p.token}`) return json({ message: "stale token" }, 400);
      const ua = m[3] ?? "";
      state.steps.push(ua);
      if (state.failStep === ua) return json({ message: "boom" }, 500);
      execute(p, m[1] ?? "", ua, await body());
      if (state.cutSendAnswer && SENDS.includes(ua)) return cut("application/json", "{");
      return json({ tokenUuid: `tok-${p.token}` });
    }
    if ((m = new RegExp(`^/rtm/api/runtime/app/${APP}/build/${BUILD}/rt/enumeration/rn/([A-Za-z]+)$`).exec(url.pathname)) !== null) {
      const ro = headers.get("accept-language") === "ro";
      const child = url.searchParams.get("childEnumName");
      const list = m[1] === "luni" ? MONTHS : m[1] === "tipSolicitareFCLogat" ? (child === null ? CATEGORIES : (SUBCATEGORIES[child] ?? []).map((s, i) => ({ ...s, order: i + 1 }))) : [];
      return json(list.map((e) => ({ code: e.code, content: ro ? e.content : null, order: e.order, childContentDescription: "child" in e ? { name: e.child } : null })));
    }
    if (url.pathname === `/document/internal/wks/${WKS}/temp-files/upload` && method === "POST") {
      const form = await new Request(url, { method, body: init?.body ?? null, headers }).formData();
      const file = form.get("file");
      if (file === null || typeof file === "string") return json({ message: "no file" }, 400);
      const id = next("temp-");
      temps.set(id, { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
      return json({ id });
    }
    if ((m = new RegExp(`^/onboarding/api/runtime/wks/${WKS}/appId/${APP}/ui-flow/([a-z0-9-]+)/upload$`).exec(url.pathname)) !== null && method === "POST") {
      const id = String((await body())["tempFileId"] ?? "");
      const temp = temps.get(id);
      if (temp === undefined) return json({ message: "no temp file" }, 400);
      temps.set(`${temp.name}`, temp);
      uploads.set(id, { event: "uploadSuccess", data: { data: { filePath: `fs/${temp.name}`, downloadPath: `dl/${temp.name}`, originalFileName: temp.name, mimeType: temp.type, error: null } } });
      return json({});
    }
    if ((m = /^\/document\/files\/([a-z0-9-]+)$/.exec(url.pathname)) !== null) {
      const r = documents.get(m[1] ?? "");
      if (r !== undefined && state.cutDocuments) return cut("application/pdf", "%PDF");
      return r === undefined ? json({ message: "gone" }, 404) : new Response(r.bytes, { status: 200, headers: { "content-type": "application/pdf", "content-disposition": `attachment; filename="${r.fileName}"` } });
    }
    return json({ message: "not found" }, 404);
  };

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "https:") state.plainRequests += 1;
    if (state.down) throw new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ECONNREFUSED ${url.host}`), { code: "ECONNREFUSED" }) });
    if (state.latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, state.latencyMs));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const form = init?.body instanceof URLSearchParams ? init.body : typeof init?.body === "string" && (headers.get("content-type") ?? "").includes("x-www-form-urlencoded") ? new URLSearchParams(init.body) : undefined;
    if (url.origin === PORTAL) return signInHandler(url, method, form);
    if (url.origin === AUTH) return isamHandler(url, method, form, headers.get("cookie") ?? "");
    if (url.origin === API) return apiHandler(url, method, headers, init);
    return new Response("not this fake", { status: 404 });
  };

  return {
    fetch: fetch as typeof globalThis.fetch,
    state,
    rows,
    /** SPV ends every session (an idle timeout, a sign-out elsewhere). */
    expireAll: () => {
      for (const g of grants) g.alive = false;
    },
    /** SPV posts the answer to a registered request. */
    reply: (requestId: string, at: string) => {
      state.replies += 1;
      rows.unshift(replyRow(requestId, at));
    },
  };
};
