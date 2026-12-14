import { sameAs, type SourceKind } from "./kind.js";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/u;
const REPO = /^[A-Za-z0-9._-]{1,100}$/u;
const NUMBER = /^[1-9]\d{0,9}$/u;

/** A GitHub issue, as a mirror of a repository's issues writes it: `updated` is its version. */
export const GITHUB_ISSUE: SourceKind = {
  name: "github-issue",
  reference: "github-issue:<owner>/<repo>#<number>",
  parse: (identity) => {
    const found = /^([^/#]+)\/([^/#]+)#([^/#]+)$/u.exec(identity);
    if (found === null) return { ok: false, error: "an owner, /, a repository, # and the issue's number" };
    const [, owner = "", repo = "", number = ""] = found;
    if (!OWNER.test(owner)) return { ok: false, error: `"${owner}" is not a GitHub owner` };
    if (!REPO.test(repo) || repo === "." || repo === "..") return { ok: false, error: `"${repo}" is not a repository name` };
    if (!NUMBER.test(number)) return { ok: false, error: `"${number}" is not an issue number` };
    return { ok: true, parts: { owner, repo, number } };
  },
  format: (parts) => `github-issue:${parts["owner"] ?? ""}/${parts["repo"] ?? ""}#${parts["number"] ?? ""}`,
  versioning: "latest",
  version: "when the issue was last updated",
  versionType: "datetime",
  versionField: "updated",
  fields: {
    repo: { type: "string", required: true },
    number: { type: "int", required: true },
    state: { type: "enum", required: true, values: ["open", "closed"] },
    created: { type: "datetime", required: true },
    updated: { type: "datetime", required: true },
    labels: { type: "string[]", required: false },
    status: { type: "string", required: false },
  },
  recency: "updated",
  agrees: sameAs([
    ["repo", (p) => `${p["owner"] ?? ""}/${p["repo"] ?? ""}`],
    ["number", (p) => Number(p["number"])],
  ]),
  original: (parts) => ({ url: `https://github.com/${parts["owner"] ?? ""}/${parts["repo"] ?? ""}/issues/${parts["number"] ?? ""}` }),
  staleAfterDays: 2,
};
