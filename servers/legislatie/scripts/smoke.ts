/**
 * Live smoke test: drives the server as a real MCP client would, against the
 * Portal Legislativ. Reads only.
 *
 *   npm run build -w @foreverworks/mcp-legislatie
 *   npx tsx scripts/smoke.ts
 *   MCP_URL=http://127.0.0.1:<port>/mcp MCP_TOKEN_FILE=<token file> npx tsx scripts/smoke.ts
 *
 * health; the codes; the outline of the Codul fiscal and its consolidations;
 * the first two articles of it, with their path and amendment notes; a search
 * inside it; and a day before every consolidation, which must be refused. The
 * portal refuses some networks: from one of those, health fails and says so.
 */
import { connectSmoke, toolJson } from "@foreverworks/mcp-kit";

const failures: string[] = [];
const check = (ok: boolean, what: string): void => {
  console.log(`  ${ok ? "ok" : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const main = async (): Promise<void> => {
  const client = await connectSmoke({ name: "smoke" });
  const call = async (name: string, args: Record<string, unknown> = {}) => toolJson(await client.callTool({ name, arguments: args }));

  const { tools } = await client.listTools();
  console.log("tools:", tools.map((t) => t.name).join(", "));

  const health = await call("health");
  console.log("health:", JSON.stringify(health));
  check(health.ok === true, `the portal's search service answers${health.took_ms === undefined ? "" : ` in ${health.took_ms} ms`}`);

  const codes = await call("codes");
  check(Array.isArray(codes.codes) && codes.codes.some((c: { key: string }) => c.key === "cod-fiscal"), `${codes.count} codes known, cod-fiscal among them`);

  const outline = await call("act_outline", { act: "cod-fiscal" });
  console.log("act_outline:", outline.title, outline.form, outline.consolidated_on, `${outline.article_count} articles, ${outline.versions_total} consolidations`);
  check(outline.ok === true && outline.form === "consolidated", "the Codul fiscal is read in its consolidated form");
  check(outline.article_count > 400 && outline.first_article === "1", "its articles are listed, from 1");
  check(outline.versions_total > 1 && /^\d{4}-\d{2}-\d{2}$/.test(outline.consolidated_on ?? ""), "its consolidations are listed and the page says which it is");
  check(Array.isArray(outline.outline) && outline.outline.length > 0, "its divisions are listed");

  const articles = await call("read_articles", { act: "cod-fiscal", articles: "1-2" });
  check(articles.count === 2 && articles.articles?.[0]?.number === "1", "articles 1 and 2 are read");
  check(typeof articles.articles?.[0]?.text === "string" && articles.articles[0].text.length > 40, "article 1 has its text");
  check(Array.isArray(articles.articles?.[0]?.path), "article 1 has its path through the code");

  const found = await call("search_in_act", { act: "cod-fiscal", query: "cota de TVA", limit: 5 });
  check(found.ok === true && found.count > 0, `searching inside the code finds ${found.count} articles`);

  const early = await call("act_outline", { act: "cod-fiscal", as_of: "1990-01-01" });
  check(early.error?.kind === "not_found", "a day before every consolidation is refused");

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
