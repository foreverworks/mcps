/**
 * The pure readers of spv.anaf.ro's answers: its settings script, ANAF's
 * sign-in pages, the cookie jar, FlowX's actions and events, and the
 * shapes of a list row, a request, a contact message and a filing.
 * Invented data only.
 */
import { describe, expect, it } from "vitest";

import { identitiesIn, registrationIn } from "../src/infra/portal/contact.js";
import { filedIn, metadataIn } from "../src/infra/portal/declarations.js";
import { actionNamed, actionsIn, bodyFor, progressIn, validationIn } from "../src/infra/portal/flowx.js";
import { tokensFrom } from "../src/infra/portal/keycloak.js";
import { dataUrl, pageIn, rowIn, servedFileName } from "../src/infra/portal/messages.js";
import { detailValues, requestFormIn, requestIdIn, withArchiveNote } from "../src/infra/portal/requests.js";
import { settingsIn } from "../src/infra/portal/settings.js";
import { absorb, codeFieldOf, codeFormIn, cookieHeader, formsIn, passwordFormIn, refusalIn } from "../src/infra/portal/signin.js";
import { errorOf } from "./helpers.js";

const SCRIPT = `window._env_ = {
  "BASE_API_URL": "https://api.example.test/",
  "PROCESS_API_PATH": "onboarding",
  "WORKSPACE_ID": "wks-1",
  "APP_ID": "app-1",
  "KEYCLOAK_ISSUER": "https://auth.example.test/auth/realms/test",
  "KEYCLOAK_CLIENT_ID": "web-test",
  "KEYCLOAK_REDIRECT_URI": "https://portal.example.test/spv/",
  "KEYCLOAK_SCOPES": "openid  offline_access",
};`;

describe("SPV's settings script", () => {
  it("reads its pairs without running it", () => {
    expect(settingsIn(SCRIPT)).toEqual({
      api: "https://api.example.test",
      processPath: "/onboarding",
      workspace: "wks-1",
      app: "app-1",
      issuer: "https://auth.example.test/auth/realms/test",
      clientId: "web-test",
      redirectUri: "https://portal.example.test/spv/",
      scopes: ["openid", "offline_access"],
    });
  });

  it("names the keys it lacks", async () => {
    const error = await errorOf(() => settingsIn(SCRIPT.replace(/"APP_ID": "app-1",/, "").replace("web-test", "")));
    expect(error).toMatchObject({ kind: "drift", message: expect.stringContaining("APP_ID, KEYCLOAK_CLIENT_ID") });
  });
});

describe("ANAF's sign-in pages", () => {
  const page = new URL("https://auth.example.test/uid/sps/authsvc/policy/userpassotp?StateId=s1");
  const password = `<form method="post" action="/uid/sps/authsvc?StateId=s1"><input type="text" name="username"><input type="password" name="password">
    <input type="hidden" name="operation" value="verify"><input type="submit" value="Autentificare"></form>`;
  const code = `<form action="/uid/sps/authsvc?StateId=s1"><input type="hidden" name="otp.user.otp-hint" value="hint-1"><input type="hidden" name="operation" value="verify">
    <input name="otp.user.otp" type="text"></form><form action="/uid/sps/authsvc?StateId=s1"><input type="hidden" name="operation" value="generate"><input type="submit" value="Retrimite"></form>`;

  it("finds the password form and the form that verifies a code, not the one that sends another", () => {
    const forms = formsIn(password, page);
    expect(passwordFormIn(forms)).toEqual({
      action: "https://auth.example.test/uid/sps/authsvc?StateId=s1",
      fields: [["username", ""], ["password", ""], ["operation", "verify"]],
      visible: ["username", "password"],
    });
    const codeForms = formsIn(code, page);
    expect(passwordFormIn(codeForms)).toBeUndefined();
    const verify = codeFormIn(codeForms);
    expect(verify?.fields).toEqual([["otp.user.otp-hint", "hint-1"], ["operation", "verify"], ["otp.user.otp", ""]]);
    expect(verify === undefined ? "" : codeFieldOf(verify)).toBe("otp.user.otp");
  });

  it("reads a refusal from the elements marked as errors, else from the page's text", () => {
    expect(refusalIn(`<html><body><div class="alert alert-danger">Autentificare esuata.</div>${password}</body></html>`)).toBe("Autentificare esuata.");
    expect(refusalIn("<html><body><p>Sesiune expirata</p></body></html>")).toBe("Sesiune expirata");
  });
});

describe("the cookie jar", () => {
  const auth = new URL("https://auth.example.test/uid/sps/authsvc");
  it("keeps a cookie per host, honours Domain and Path, and drops a deleted one", () => {
    const jar = absorb([], ["S=1; Path=/; Secure", "W=2; Domain=.example.test; Path=/", "X=3; Domain=other.test", "P=4; Path=/uid"], auth, 0);
    expect(jar.map((c) => c.name)).toEqual(["S", "W", "P"]);
    expect(cookieHeader(jar, auth)).toBe("S=1; W=2; P=4");
    expect(cookieHeader(jar, new URL("https://api.example.test/x"))).toBe("W=2");
    expect(cookieHeader(jar, new URL("https://auth.example.test/other"))).toBe("S=1; W=2");
    expect(cookieHeader(absorb(jar, ["S=; Max-Age=0; Path=/"], auth, 0), auth)).toBe("W=2; P=4");
  });
});

describe("Keycloak's token answer", () => {
  it("keeps the expiries, and an offline token until SPV refuses it", () => {
    expect(tokensFrom({ access_token: "a", refresh_token: "r", expires_in: 300, refresh_expires_in: 900 }, 1_000)).toEqual({ access: "a", refresh: "r", accessExpiresAtMs: 301_000, refreshExpiresAtMs: 901_000 });
    expect(tokensFrom({ access_token: "a", refresh_token: "r", expires_in: 300, refresh_expires_in: 0 }, 0).refreshExpiresAtMs).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("names the keys of an answer it does not know", async () => {
    expect(await errorOf(() => tokensFrom({ token: "a" }, 0))).toMatchObject({ kind: "drift", message: expect.stringContaining("carries token") });
  });
});

describe("FlowX's actions and events", () => {
  const answer = {
    actions: [{ name: "saveData", uiActionFlowxUuid: "ua-1", type: "ACTION", keys: ["actiune", "a.b"], customBody: { actiune: "inainte" } }],
    nested: { more: [{ name: "saveData", uiActionFlowxUuid: "ua-2", keys: ["actiune"], customBody: { actiune: "inapoi" } }, { name: "saveData", uiActionFlowxUuid: "ua-1" }] },
  };

  it("finds every action once, by name and body", () => {
    const actions = actionsIn(answer);
    expect(actions.map((a) => a.uuid)).toEqual(["ua-1", "ua-2"]);
    expect(actionNamed(actions, "a step", "saveData", { actiune: "inapoi" }).uuid).toBe("ua-2");
  });

  it("builds a body from the paths an action lists, and refuses one it does not list", async () => {
    const [next] = actionsIn(answer);
    if (next === undefined) throw new Error("no action");
    expect(bodyFor(next, { "a.b": 7 })).toEqual({ a: { b: 7 }, actiune: "inainte" });
    expect(await errorOf(() => bodyFor(next, { "a.c": 7 }))).toMatchObject({ kind: "drift", message: expect.stringContaining("no longer takes a.c") });
    expect(await errorOf(() => actionNamed(actionsIn(answer), "a step", "submit"))).toMatchObject({ kind: "drift", message: expect.stringContaining("has no action submit (it has saveData)") });
  });

  it("follows the process's token and reads the data events after those already seen, and a form's validation words", () => {
    const meta = (node: string) => ({ id: undefined, event: "processMetadata", data: JSON.stringify({ progressUpdateDTO: { currentNodeId: node, tokenUuid: "t1" } }) });
    const data = (n: number) => ({ id: undefined, event: "data", data: JSON.stringify({ data: { n } }) });
    expect(progressIn([meta("n1"), data(1), meta("n2"), data(2)], 2)).toEqual({ last: { node: "n2", token: "t1", context: "main" }, data: [{ n: 2 }] });
    expect(validationIn({ validareDate: { campuri: ["Anul este obligatoriu", " "], mesaj: "Verificati datele" } })).toEqual(["Anul este obligatoriu", "Verificati datele"]);
  });
});

describe("the message list", () => {
  const row = { id: 7000001, tipDocument: " PLATA ", dataPrimirii: "15.01.2021, 08:00", termenSPV: "15.01.2031, 08:00", idSolicitare: "0", cif: "2990101999999", detalii: "Plati  pentru\\nCNP" };

  it("reads a page and its rows", () => {
    expect(pageIn({ pageNumber: 2, isLastPage: true, listaMesaje: [row] })).toEqual({ page: 2, last: true, rows: [row] });
    expect(rowIn(row, 2)).toMatchObject({ id: "7000001", type: "PLATA", requestId: undefined, postedAtMs: Date.UTC(2021, 0, 15, 6, 0), page: 2, asked: { id: 7000001, idSolicitare: "0" } });
  });

  it("names the keys of a page or row it does not know", async () => {
    expect(await errorOf(() => pageIn({ mesaje: [] }))).toMatchObject({ kind: "drift", message: expect.stringContaining("carries mesaje") });
    expect(await errorOf(() => rowIn({ tip: "PLATA" }, 1))).toMatchObject({ kind: "drift", message: expect.stringContaining("carries tip") });
  });

  it("reads a download's bytes from a data URL, and a served name from its header", () => {
    expect(dataUrl(`data:application/pdf;base64,${Buffer.from("%PDF").toString("base64")}`)).toEqual({ bytes: new Uint8Array(Buffer.from("%PDF")), contentType: "application/pdf" });
    expect(dataUrl("https://example.test/x")).toBeUndefined();
    expect(servedFileName(new Headers({ "content-disposition": 'attachment; filename="44000001_spv_plati.pdf"' }))).toBe("44000001_spv_plati.pdf");
    expect(servedFileName(new Headers({ "content-disposition": "attachment; filename*=UTF-8''decizie%20D256.pdf" }))).toBe("decizie D256.pdf");
  });
});

describe("a request", () => {
  it("reads the identities and the types the form offers", () => {
    const form = requestFormIn({ listaCnp: [{ value: "2990101999999" }], listaCif: [{ value: "12345678" }, { value: " " }], solicitariDisponibile: { pf: [{ tip: "Obligatii de plata" }], pj: [{ tip: "Bilant anual" }] } });
    expect(form).toEqual({ identities: ["2990101999999", "12345678"], personTypes: ["Obligatii de plata"], companyTypes: ["Bilant anual"] });
  });

  it("sends the details at the form's paths, months as its codes", () => {
    expect(detailValues("Neconcordante D394", { year: 2024, monthFrom: 2, monthTo: 11 }, (m) => String(m).padStart(2, "0"))).toEqual({
      "solicitare.detaliiSolicitare.tipDocument": "Neconcordante D394",
      "solicitare.detaliiSolicitare.anRaportare": "2024",
      "solicitare.detaliiSolicitare.lunaInceput": "02",
      "solicitare.detaliiSolicitare.lunaSfarsit": "11",
    });
  });

  it("says so when SPV asks for a supporting archive", () => {
    expect(withArchiveNote("Arhiva justificativă este obligatorie")).toContain("which this server does not send");
    expect(withArchiveNote("Nu exista date pentru perioada selectata.")).toBe("Nu exista date pentru perioada selectata.");
  });

  it("finds the request's id where SPV puts it", () => {
    expect(requestIdIn({ solicitare: { idSolicitare: 192000001 } })).toBe("192000001");
    expect(requestIdIn({ numarSolicitare: "192000002" })).toBe("192000002");
    expect(requestIdIn({ confirmare: { nrCerere: "x" } })).toBeUndefined();
    expect(requestIdIn({ id: 5, confirmare: { id: "6" } })).toBeUndefined();
    expect(requestIdIn({ solicitare: { id: 7 } })).toBe("7");
    expect(requestIdIn({ solicitare: { id: 7 }, numarSolicitare: "192000003" })).toBe("192000003");
  });
});

describe("a contact message", () => {
  it("reads the identities and the one preselected", () => {
    expect(identitiesIn({ cnp: "2990101999999", cif: "", listaCnp: [{ value: "2990101999999", label: "2990101999999 -- POPESCU ANA" }] })).toEqual({
      identities: [{ value: "2990101999999", label: "2990101999999 -- POPESCU ANA" }],
      preselected: "2990101999999",
    });
  });

  it("reads the registration number and its day, else the day it was sent", () => {
    const shown = { cif: "2990101999999", text: "Buna ziua" };
    expect(registrationIn({ confirmare: { numarInregistrare: "50000000001", dataInregistrare: "2026-10-12T10:00:00" } }, shown, "13.10.2026")).toEqual({ registrationNumber: "50000000001", registeredOn: "12.10.2026", shownCif: shown.cif, shownText: shown.text });
    expect(registrationIn({ nrInregistrare: "50000000002" }, shown, "13.10.2026")?.registeredOn).toBe("13.10.2026");
    expect(registrationIn({ trimis: true }, shown, "13.10.2026")).toBeUndefined();
  });

  it("takes the new portal's idFormular as the number once it is set, never before", () => {
    const shown = { cif: "2990101999999", text: "Buna ziua" };
    const linkuri = { linkFormular: "https://spv.example/formular", linkPaginaPrincipala: "https://spv.example/" };
    expect(registrationIn({ idFormular: 5000123, inrolare: {}, linkuri }, shown, "25.12.2026")).toEqual({ registrationNumber: "5000123", registeredOn: "25.12.2026", shownCif: shown.cif, shownText: shown.text });
    expect(registrationIn({ idFormular: "5000124", linkuri }, shown, "25.12.2026")?.registrationNumber).toBe("5000124");
    expect(registrationIn({ idFormular: null, inrolare: {}, linkuri }, shown, "25.12.2026")).toBeUndefined();
    expect(registrationIn({ idFormular: 0, linkuri }, shown, "25.12.2026")).toBeUndefined();
    expect(registrationIn({ nrInregistrare: "50000000002", idFormular: 5000125 }, shown, "25.12.2026")?.registrationNumber).toBe("50000000002");
  });
});

describe("a filing", () => {
  it("tells a PDF SPV read from one it did not", () => {
    expect(metadataIn({ fileConfig: { disabled: false }, metadate: { hZipLength: 1200, hXmlLength: 3400 } })).toEqual({ kind: "readable", zip: 1200, xml: 3400 });
    expect(metadataIn({ fileConfig: { disabled: true }, metadate: { hZipLength: 0, hXmlLength: 0 } })).toEqual({ kind: "unreadable" });
  });

  it("reads the index de depunere, or SPV's words for why not", () => {
    expect(filedIn({ numarDepunere: "16000001" })).toEqual({ kind: "accepted", index: "16000001" });
    expect(filedIn({ validareDate: { mesaj: "Declaratia nu a putut fi preluata." } })).toEqual({ kind: "refused", message: "Declaratia nu a putut fi preluata." });
    expect(filedIn({ altceva: 1 })).toBeUndefined();
  });
});
