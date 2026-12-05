/**
 * Live smoke test: drives the server as a real MCP client would, against
 * data.gov.ro and ANAF. Reads only.
 *
 *   npm run build -w @foreverworks/mcp-romania-companies
 *   npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * Waits (SMOKE_WAIT_MINUTES, 60 by default) until health says the register
 * and the statements are loaded, printing the build's progress, then: a
 * lookup by fiscal code (a large retailer, public since 2002) with its people,
 * statuses and balance sheets; the same company by its register number in
 * both forms; a name search; a search by county and authorised CAEN class; a
 * person search by a common surname; the financial history with
 * year-over-year change, whose money must be text; the VAT registry; a CAEN
 * class by words; and a fiscal code with a wrong check digit, which must be
 * refused.
 */
import { connectSmoke, toolJson } from "@foreverworks/mcp-kit";

const CUI = "14399840";
const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const main = async (): Promise<void> => {
  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));

  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));

  const deadline = Date.now() + Number(process.env["SMOKE_WAIT_MINUTES"] ?? 60) * 60_000;
  let health = await call("health");
  while (!(health.register?.loaded && health.financial_statements?.loaded) && Date.now() < deadline) {
    console.log("  building:", JSON.stringify({ register: health.register?.building ?? health.register?.last_error, statements: health.financial_statements?.building ?? health.financial_statements?.last_error }));
    await pause(60_000);
    health = await call("health");
  }
  console.log("health:", JSON.stringify(health));
  check(health.register?.loaded === true && health.register.companies > 1_000_000, `register loaded: ${health.register?.companies} companies, ${health.register?.people} people, snapshot ${health.register?.snapshot}`);
  check(health.financial_statements?.loaded === true, `statements loaded: ${health.financial_statements?.years}, ${health.financial_statements?.statements} statements`);

  const c = await call("company", { company: CUI });
  console.log(`company ${CUI}:`, c.name, "|", c.registration, "|", (c.statuses ?? []).map((s: { name: string }) => s.name).join("; "), "|", c.people?.length, "people |", c.balance_sheets?.length, "balance sheets");
  check(typeof c.name === "string" && c.name.length > 0 && String(c.cui) === CUI, "a lookup by fiscal code answers with the company");
  check((c.people?.length ?? 0) > 0 && (c.statuses?.length ?? 0) > 0, "the lookup lists the people who run it and its statuses");
  check((c.balance_sheets?.length ?? 0) >= 10, "the lookup has its balance sheets since 2008");
  check(c.anaf !== undefined && c.anaf.vatPayer === true, "the lookup carries ANAF's live VAT status");

  for (const reg of ["J40/372/2002", "J2002000372404"]) {
    const r = await call("company", { company: reg, live: false });
    check(String(r.cui) === CUI, `${reg} finds the same company`);
  }

  const byName = await call("search_companies", { name: "dante international" });
  check(byName.companies?.some((x: { cui?: number }) => String(x.cui) === CUI) === true, `a name search finds it: ${byName.companies?.map((x: { name: string }) => x.name).join("; ")}`);

  const byPlace = await call("search_companies", { county: "Cluj", caen: "6201", activity: "authorised", limit: 3 });
  check((byPlace.companies?.length ?? 0) > 0, `companies in Cluj authorised for 6201: ${byPlace.companies?.map((x: { name: string }) => x.name).join("; ")}`);

  const people = await call("find_person", { name: "popescu", limit: 5 });
  check((people.people?.length ?? 0) > 0 && people.people.every((p: { company?: unknown; role?: string }) => p.company !== undefined), `a person search answers with companies and roles: ${people.people?.length} shown, more: ${people.more}`);
  check(!JSON.stringify(people).match(/born|birth|nastere/i), "a person search shows no birth date");

  const f = await call("financials", { company: CUI });
  const last = f.year_over_year?.at(-1);
  console.log(`financials: ${f.years?.length} years, ${last?.year} against ${last?.against}:`, JSON.stringify(last?.changes?.turnover));
  check((f.years?.length ?? 0) >= 10 && typeof f.years[0].turnover === "string", "the financial history has every year, money as text");
  check(typeof last?.changes?.turnover?.change === "string", "year-over-year change is exact text");

  const vat = await call("vat_status", { cuis: [CUI, `RO${CUI}`] });
  check(vat.found?.length === 1 && vat.found[0].cui === Number(CUI), "the VAT registry answers, once per company");

  const caen = await call("find_caen", { query: "software" });
  check((caen.classes?.length ?? 0) > 0, `CAEN classes for "software": ${caen.classes?.map((x: { code: string; revision: string }) => `${x.code} ${x.revision}`).join("; ")}`);

  const wrong = await call("company", { company: "14399841" });
  check(wrong.error?.kind === "input", "a fiscal code with a wrong check digit is refused");

  await client.close();
  if (failures.length > 0) {
    console.error(`\n${failures.length} check(s) failed:\n  ${failures.join("\n  ")}`);
    process.exit(1);
  }
  console.log("\nsmoke: every check passed");
};

main().catch((error: unknown) => {
  console.error("smoke failed:", error);
  process.exit(1);
});
