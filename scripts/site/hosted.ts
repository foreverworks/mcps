/**
 * The page for the servers anyone can use by their address, with nothing to
 * install: what a person sees at the hosted servers' address itself
 * (HOSTED_ORIGIN), having seen an address such as `<origin>/bnr` and opened
 * the host. It says what the addresses are, how to add one to an AI app, and,
 * for each hosted server, its address and what to ask it.
 *
 * Which servers are hosted is each package.json's `mcp.remote`; their names,
 * taglines and maturity are the `mcp` block's; the questions are the ones each
 * README's "Use it hosted" section suggests. A hosted server whose README has
 * no such questions stops the build, so the page never shows a server with
 * nothing to try.
 *
 * It wears the publisher's identity like the rest of the site (site/publisher.ts,
 * brand.css), in a sheet of its own (hosted.css), and it stands alone: every
 * address in it is absolute, because the hosted origin serves this page at its
 * root while the site keeps the files.
 */
import { GLYPHS } from "../icons.js";
import { AUDIENCE, AUDIENCES, HOSTED_ORIGIN, HOSTED_PATH, PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../packaging.js";
import { escapeHtml as esc, githubSlug, renderInline, sectionsOf } from "./markdown.js";
import type { Page, Repository, Server } from "./pages.js";
import { logoSvg, PUBLISHER } from "./publisher.js";

/** The README section a hosted server is introduced in, and the line its suggested questions follow. */
export const HOSTED_SECTION = "Use it hosted";
const ASK = /things to ask it there:\s*$/;

/** The questions a README suggests asking the hosted server, as Markdown, or a failure naming the README. */
export const questionsOf = (s: Server): readonly string[] => {
  const where = `${s.manifest.repository.directory}/README.md`;
  const section = sectionsOf(s.readme).sections.get(HOSTED_SECTION);
  if (section === undefined) throw new Error(`${where} has no "## ${HOSTED_SECTION}" section, and its server is hosted (mcp.remote): the hosted page shows what to ask it from there`);
  const lines = section.split("\n");
  const at = lines.findIndex((line) => ASK.test(line));
  const after = at === -1 ? [] : lines.slice(at + 1);
  const start = after.findIndex((line) => line.trim() !== "");
  const run = start === -1 ? [] : after.slice(start);
  const end = run.findIndex((line) => !line.startsWith("- "));
  const questions = (end === -1 ? run : run.slice(0, end)).map((line) => line.slice(2).trim());
  if (questions.length === 0) throw new Error(`${where}'s "${HOSTED_SECTION}" has no list after a line ending "things to ask it there:", which the hosted page shows`);
  return questions;
};

/** A server's glyph in the text's colour, or nothing for a server that has none. */
const glyph = (server: string): string => {
  const g = GLYPHS[server];
  if (g === undefined) return "";
  return `<svg class="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d="${g.d}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>${g.fill === undefined ? "" : `<path d="${g.fill}" fill="currentColor"/>`}</svg>`;
};

const capitalised = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** One hosted server as a record: its name and maturity over a rule, what it does, its address, and what to ask it. */
const plate = (s: Server, site: string): string => {
  const m = s.manifest;
  return `<li class="plate">
<div class="plate-head">
${glyph(m.server)}<h3>${esc(m.title)}</h3>
<span class="maturity">${capitalised(m.maturity)}</span>
</div>
<p class="tagline">${esc(m.tagline)}</p>
<dl>
<div><dt>Address</dt><dd><code class="address">${esc(m.remote ?? "")}</code></dd></div>
<div><dt>Try asking</dt><dd><ul>
${questionsOf(s)
  .map((q) => `<li>${renderInline(q)}</li>`)
  .join("\n")}
</ul></dd></div>
</dl>
<a class="more" href="${esc(`${site}servers/${m.server}/#${githubSlug(HOSTED_SECTION)}`)}">Tools and limits of the hosted ${esc(m.title)}</a>
</li>`;
};

export const hostedPage = (servers: readonly Server[], repository: Repository, site: string, publisher: string): Page => {
  if (publisher !== PUBLISHER.name) throw new Error(`the servers' author is ${publisher} and site/publisher.ts is ${PUBLISHER.name}'s: the hosted page wears its publisher's identity, so the two must agree`);
  const hosted = servers.filter((s) => s.manifest.remote !== undefined);
  // The shortest address makes the tidiest example line.
  const example = [...hosted].sort((a, b) => (a.manifest.remote ?? "").length - (b.manifest.remote ?? "").length)[0]?.manifest;
  const host = new URL(HOSTED_ORIGIN).host;
  const asset = (path: string): string => esc(`${site}assets/${path}`);
  const groups = AUDIENCES.map((a) => ({ a, members: hosted.filter((s) => s.manifest.audience === a) }))
    .filter((g) => g.members.length > 0)
    .map(
      ({ a, members }) => `<section class="group" aria-labelledby="group-${a}">
<h2 id="group-${a}">${esc(AUDIENCE[a].heading)}</h2>
<ul class="plates">
${members.map((s) => plate(s, site)).join("\n")}
</ul>
</section>`,
    )
    .join("\n");
  const title = `MCP servers anyone can use, by ${PUBLISHER.name}`;
  const lede = `Each address below is an MCP server. Add one to Claude or another AI app, and the app answers from the public source behind it while you talk to it. Free, with no account and no key, and every tool on them only reads.`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(lede)}">
<meta name="color-scheme" content="light">
<link rel="canonical" href="${esc(`${HOSTED_ORIGIN}/`)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(lede)}">
<meta property="og:url" content="${esc(`${HOSTED_ORIGIN}/`)}">
<link rel="icon" href="${asset("favicon.svg")}" type="image/svg+xml">
<link rel="preload" href="${asset("fonts/instrument-sans-latin-wdth-normal.woff2")}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${asset("hosted.css")}">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
<div class="wrap">
<a class="home" href="${esc(PUBLISHER.url)}">${logoSvg()}</a>
<nav aria-label="Site"><ul><li><a href="${esc(site)}">All servers</a></li><li><a href="${esc(repository.url)}">Source on GitHub</a></li></ul></nav>
</div>
</header>
<main id="main">
<section class="hero wrap">
<p class="label">${esc(host)}</p>
<h1>MCP servers anyone can use, by their address</h1>
<p class="lede">${esc(lede)}</p>
</section>
<section class="night" aria-labelledby="add">
<div class="wrap">
<div>
<h2 id="add">Add one in a minute</h2>
<p>Copy a server's address from below and add it where your app takes MCP servers. There is nothing to install and nothing to sign in to.</p>
<p>An address opened in a browser has nothing to show: it answers MCP clients. That is how you got here.</p>
</div>
<ol class="steps">
<li><div><strong>Claude</strong>, on the web, the desktop or a phone: Settings, Connectors, Add custom connector. Give it a name, paste the address and add it.</div></li>
<li><div><strong>Claude Code</strong>:${example === undefined ? " <code>claude mcp add --transport http &lt;name&gt; &lt;address&gt;</code>" : `<pre><code>claude mcp add --transport http ${esc(example.server)} ${esc(example.remote ?? "")}</code></pre>`}</div></li>
<li><div><strong>Any other client</strong> that takes a remote MCP server: add the address as a Streamable HTTP server, with no authentication.</div></li>
</ol>
</div>
</section>
<div class="wrap">
${groups}
<section class="closing" aria-label="Fair use and the other servers">
<div>
<h2>Fair use</h2>
<p>Each server is rate-limited for every caller, which suits a person working with an assistant. A call over the limit is refused with the seconds to wait. The <a href="${esc(`${site}${TERMS_PATH}`)}">terms</a> are short, the <a href="${esc(`${site}${PRIVACY_PATH}`)}">privacy page</a> says what each server sends where and what is logged, and <a href="${esc(`${site}${SUPPORT_PATH}`)}">support</a> says where to ask.</p>
</div>
<div>
<h2>More servers</h2>
<p>These are ${hosted.length} of the ${servers.length} servers in <a href="${esc(site)}">${esc(repository.name)}</a>, the open-source collection ${esc(PUBLISHER.name)} builds and runs. The others work inside your own accounts (Google Workspace, Notion, your bank, filings with ANAF), so they run on your computer with your sign-in. Every server on this page runs that way too.</p>
</div>
</section>
</div>
</main>
<footer class="foot">
<div class="wrap">
<a class="home" href="${esc(PUBLISHER.url)}">${logoSvg()}</a>
<ul>
<li><a href="${esc(`${site}${TERMS_PATH}`)}">Terms</a></li>
<li><a href="${esc(`${site}${PRIVACY_PATH}`)}">Privacy</a></li>
<li><a href="${esc(`${site}${SUPPORT_PATH}`)}">Support</a></li>
<li><a href="${esc(repository.url)}">Source on GitHub</a></li>
</ul>
</div>
</footer>
</body>
</html>
`;
  return { path: HOSTED_PATH, html };
};
