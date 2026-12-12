/**
 * The page for the servers anyone can use by their address, with nothing to
 * install: where a person lands who saw an address such as
 * `https://mcp.foreverworks.com/bnr` and opened the host itself. It says what
 * the addresses are, how to add one to an AI app, and, for each hosted server,
 * its address and what to ask it. Which servers are hosted is each
 * package.json's `mcp.remote`; their names, taglines and maturity are the
 * `mcp` block's; the questions are the ones each README's "Use it hosted"
 * section suggests. A hosted server whose README has no such questions stops
 * the build, so the page never shows a server with nothing to try.
 */
import { AUDIENCE, AUDIENCES, HOSTED_ORIGIN, HOSTED_PATH, PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../packaging.js";
import { relativeUrl } from "./links.js";
import { escapeHtml as esc, githubSlug, renderInline, sectionsOf } from "./markdown.js";
import { frame, type Page, type Repository, type Server } from "./pages.js";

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

const PATH = HOSTED_PATH;
const FROM = PATH.slice(0, -1);

/** One hosted server: its icon and name, how settled it is, what it does, its address, and what to ask it. */
const card = (s: Server): string => {
  const m = s.manifest;
  const remote = m.remote ?? "";
  return `<li class="card hosted-card">
<img src="${relativeUrl(FROM, `servers/${m.server}/icons/icon.svg`)}" alt="" width="40" height="40">
<h3><a href="${relativeUrl(FROM, `servers/${m.server}/`)}#${githubSlug(HOSTED_SECTION)}">${esc(m.title)}</a></h3>
<p class="meta"><span class="maturity maturity-${m.maturity}">${esc(m.maturity.charAt(0).toUpperCase() + m.maturity.slice(1))}</span></p>
<p class="tagline">${esc(m.tagline)}</p>
<p class="address"><span>Address</span><code>${esc(remote)}</code></p>
<div class="asks">
<p>Try asking</p>
<ul>
${questionsOf(s)
  .map((q) => `<li>${renderInline(q)}</li>`)
  .join("\n")}
</ul>
</div>
</li>`;
};

export const hostedPage = (servers: readonly Server[], repository: Repository, site: string): Page => {
  const hosted = servers.filter((s) => s.manifest.remote !== undefined);
  // The shortest address makes the tidiest example line.
  const example = [...hosted].sort((a, b) => (a.manifest.remote ?? "").length - (b.manifest.remote ?? "").length)[0]?.manifest;
  const groups = AUDIENCES.map((a) => ({ a, members: hosted.filter((s) => s.manifest.audience === a) }))
    .filter((g) => g.members.length > 0)
    .map(
      ({ a, members }) => `<section class="hosted-group" aria-labelledby="hosted-${a}">
<h2 id="hosted-${a}">${esc(AUDIENCE[a].heading)}</h2>
<ul class="cards">
${members.map(card).join("\n")}
</ul>
</section>`,
    )
    .join("\n");
  const to = (target: string): string => relativeUrl(FROM, target);
  const lede = `Each address on this page is an MCP server: add it to an AI app such as Claude, and the app can look things up for you while you talk to it. They are free, with no account and no key, and every tool on them only reads.`;
  const body = `<nav class="crumbs wrap" aria-label="Breadcrumb"><ol><li><a href="${to("")}">${esc(repository.name)}</a></li><li><span aria-current="page">Hosted servers</span></li></ol></nav>
<header class="page-head wrap">
<h1>Servers you can use by their address</h1>
<p class="lede">${lede}</p>
</header>
<section class="band" aria-labelledby="hosted-add">
<div class="wrap">
<div>
<h2 id="hosted-add">Add one in a minute</h2>
<p>Copy a server's address from below, then add it where your app takes MCP servers. Nothing to install, and nothing to sign in to.</p>
<p>Opened in a browser, an address shows nothing: it answers MCP clients, not web pages. That is why you landed here.</p>
</div>
<div>
<ol class="steps">
<li><strong>Claude</strong> (web, desktop and mobile): Settings, Connectors, Add custom connector. Give it a name, paste the address and add it.</li>
<li><strong>Claude Code</strong>:${example === undefined ? " <code>claude mcp add --transport http &lt;name&gt; &lt;address&gt;</code>" : `<pre><code>claude mcp add --transport http ${esc(example.server)} ${esc(example.remote ?? "")}</code></pre>`}</li>
<li><strong>Any other client</strong> that takes a remote MCP server: add the address as a Streamable HTTP server, with no authentication.</li>
</ol>
</div>
</div>
</section>
<div class="wrap hosted">
${groups}
<section class="prose-section pair" aria-label="Limits and the rest of the servers">
<section>
<h2>Fair use</h2>
<p>Each server is rate-limited for every caller, so it suits a person working with an assistant, not bulk lookups: a call over the limit is refused with the seconds to wait. The <a href="${to(TERMS_PATH)}">terms</a> are short, the <a href="${to(PRIVACY_PATH)}">privacy page</a> says what each server sends where and what is logged, and <a href="${to(SUPPORT_PATH)}">support</a> says where to ask.</p>
</section>
<section>
<h2>More servers</h2>
<p>These are ${hosted.length} of the ${servers.length} servers in ${esc(repository.name)}. The others work in your own accounts (Google Workspace, Notion, your bank, ANAF's filings and more), so they run on your computer with your sign-in: <a href="${to("")}">see them all</a>. Every server here can also run that way, from npm or as <a href="${esc(repository.url)}">source on GitHub</a>.</p>
</section>
</section>
</div>`;
  return {
    path: PATH,
    html: frame({ path: PATH, title: `Hosted servers at ${new URL(HOSTED_ORIGIN).host} · ${repository.name}`, description: lede, body, repository, site, here: PATH }),
  };
};
