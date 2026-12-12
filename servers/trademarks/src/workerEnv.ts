/**
 * trademarks' variables on Cloudflare Workers (worker.ts): the public server,
 * so the `search` toolset unless TRADEMARKS_TOOLSETS says otherwise (and
 * `records`, which uses the operator's TSDR key, is refused on a public server
 * anyway), and USPTO's search unless TRADEMARKS_SOURCES says otherwise. EUIPO
 * is searched only with its credentials, as the variables EUIPO_CLIENT_ID and
 * EUIPO_CLIENT_SECRET (the Worker's secrets): a Worker has no files, so the
 * variables that name one are refused, as is a source list that names EUIPO
 * without its credentials.
 */

/** Variables that name a file or a folder, which a Worker does not have. */
export const FILE_VARIABLES = ["EUIPO_CLIENT_ID_FILE", "EUIPO_CLIENT_SECRET_FILE", "USPTO_TSDR_API_KEY_FILE", "TRADEMARKS_OUTBOX_DIR", "TRADEMARKS_STATE_DIR"] as const;

export const workerEnvOf = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const files = FILE_VARIABLES.filter((name) => env[name]?.trim());
  if (files.length > 0) throw new Error(`trademarks: ${files.join(", ")} ${files.length === 1 ? "is" : "are"} set, but a Worker has no files: give EUIPO's credentials as EUIPO_CLIENT_ID and EUIPO_CLIENT_SECRET, or leave them out`);
  const euipo = Boolean(env["EUIPO_CLIENT_ID"]?.trim() && env["EUIPO_CLIENT_SECRET"]?.trim());
  const listed = env["TRADEMARKS_SOURCES"]?.trim();
  const sources = listed ? listed.split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0) : ["uspto", ...(euipo ? ["euipo"] : [])];
  if (sources.includes("euipo") && !euipo) throw new Error("trademarks: TRADEMARKS_SOURCES names euipo, but EUIPO_CLIENT_ID and EUIPO_CLIENT_SECRET are not both set: set both, or leave euipo out");
  return { ...env, TRADEMARKS_TOOLSETS: env["TRADEMARKS_TOOLSETS"]?.trim() || "search", TRADEMARKS_SOURCES: sources.join(",") };
};
