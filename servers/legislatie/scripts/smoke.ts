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
 * inside it; a point of the Normele metodologice by title and number, the points
 * applying an article, a search that finds points, an annex; the whole code
 * exported page by page; and a day before every consolidation, which must be refused. The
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

  const points = await call("read_points", { act: "norme-cod-fiscal", division: "Titlul II", points: "13" });
  check(points.ok === true && points.points?.[0]?.number === "13" && (points.points[0].text ?? "").length > 40, "point 13 of title II of the Normele metodologice is read");
  const applying = await call("read_points", { act: "norme-cod-fiscal", article: "25", notes: false });
  check(applying.ok === true && applying.count > 0 && /art\. 25/.test(applying.points?.[0]?.applies_to ?? ""), `${applying.count} norms points apply art. 25 of the code`);

  const normsFound = await call("search_in_act", { act: "norme-cod-fiscal", query: "cheltuieli reclama publicitate", limit: 5 });
  check(normsFound.ok === true && normsFound.hits?.some((h: { kind: string }) => h.kind === "point"), "searching the norms finds points");

  const normsOutline = await call("act_outline", { act: "norme-cod-fiscal" });
  const firstAnnex = normsOutline.annexes?.[0];
  check(firstAnnex !== undefined, `the norms list ${normsOutline.annexes_total ?? 0} annexes`);
  if (firstAnnex !== undefined) {
    const annex = await call("read_annex", { act: "norme-cod-fiscal", annex: String(firstAnnex.index) });
    check(annex.ok === true && annex.annex?.label === firstAnnex.label && (annex.text ?? "").length > 100, `annex ${firstAnnex.index} (${firstAnnex.label}) is read`);
  }

  let cursor: string | undefined;
  let exported = 0;
  let pages = 0;
  let consolidated: string | undefined;
  do {
    const page = await call("export_act", { act: "cod-fiscal", notes: false, ...(cursor === undefined ? {} : { cursor }) });
    if (page.ok !== true) {
      check(false, `export_act page ${pages + 1}: ${JSON.stringify(page.error ?? page).slice(0, 200)}`);
      break;
    }
    consolidated ??= page.consolidated_on;
    check(page.consolidated_on === consolidated, `export page ${pages + 1} reads the same consolidation`);
    exported += (page.items ?? []).filter((item: { kind: string; offset: number }) => item.kind === "article" && item.offset === 0).length;
    pages++;
    cursor = page.next_cursor;
  } while (cursor !== undefined && pages < 200);
  check(exported === outline.article_count, `export_act carries all ${exported} articles of the code in ${pages} pages`);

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
