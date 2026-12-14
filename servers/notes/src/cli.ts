import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";

import { liveFetch } from "@foreverworks/mcp-kit";

import { parseTopic } from "./domain/events.js";
import { cursorFileOf, stateDirOf } from "./cli/state.js";
import { watch } from "./cli/watch.js";

const USAGE = `mcp-notes watch [topic] [options]

Prints one JSON line for each change to the notes you watch, and keeps its place between runs.

  topic             shared (a layer), shared:notes/ (a folder) or shared:notes/a.md (one note);
                    omitted: every layer this token may read
  --once            exit after the first batch of changes (run it in the background to be woken)
  --include-self    also print changes made with this token (left out by default)
  --window SECONDS  changes that follow a batch within this window are printed together (default 30)
  --since CURSOR    start after this cursor, or "now"; default: where the last run stopped, else now
  --url URL         the server's MCP address, https://host/mcp (or NOTES_URL)
  --token-file FILE a file holding the bearer token (or NOTES_TOKEN_FILE; NOTES_TOKEN holds it directly)

Exit status: 0 done, 2 refused or misused, 3 the saved cursor is older than the changes the server keeps
(read the notes again in full, then run again with --since now).
`;

/** The commands of `mcp-notes` that are not the server. */
export const COMMANDS: readonly string[] = ["watch"];

/** `mcp-notes watch ...`: the arguments after the program name, and the exit status. */
export const runCli = async (args: readonly string[]): Promise<number> => {
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return command === undefined ? 2 : 0;
  }
  if (command !== "watch") {
    process.stderr.write(`mcp-notes: unknown command "${command}"\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      once: { type: "boolean", default: false },
      "include-self": { type: "boolean", default: false },
      window: { type: "string" },
      since: { type: "string" },
      url: { type: "string" },
      "token-file": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const topic = positionals[0] ?? "";
  const parsed = topic === "" ? undefined : parseTopic(topic);
  if (parsed !== undefined && "problem" in parsed) {
    process.stderr.write(`mcp-notes: ${parsed.problem}\n`);
    return 2;
  }
  const url = values.url ?? process.env["NOTES_URL"]?.trim();
  if (!url) {
    process.stderr.write("mcp-notes: give the server's address with --url or NOTES_URL, such as https://notes.example.com/mcp\n");
    return 2;
  }
  const tokenFile = values["token-file"] ?? process.env["NOTES_TOKEN_FILE"]?.trim();
  const token = tokenFile ? (await readFile(tokenFile, "utf8")).trim() : process.env["NOTES_TOKEN"]?.trim();
  if (!token) {
    process.stderr.write("mcp-notes: give the bearer token with --token-file, NOTES_TOKEN_FILE or NOTES_TOKEN\n");
    return 2;
  }
  const windowSeconds = values.window === undefined ? 30 : Number(values.window);
  if (!Number.isFinite(windowSeconds) || windowSeconds < 0) {
    process.stderr.write(`mcp-notes: --window is a number of seconds, 0 or more: ${values.window}\n`);
    return 2;
  }
  const since = values.since === undefined ? undefined : values.since === "now" ? "now" : Number(values.since);
  if (typeof since === "number" && (!Number.isInteger(since) || since < 0)) {
    process.stderr.write(`mcp-notes: --since is a cursor (a whole number) or "now": ${values.since}\n`);
    return 2;
  }
  const abort = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => abort.abort());
  return watch(
    { url, token, topic, includeSelf: values["include-self"], once: values.once, windowSeconds, ...(since === undefined ? {} : { since }), cursorFile: cursorFileOf(stateDirOf(process.env), url, topic, { token, includeSelf: values["include-self"] }) },
    {
      fetch: liveFetch,
      out: (line) => void process.stdout.write(`${line}\n`),
      err: (line) => void process.stderr.write(`${line}\n`),
      timers: { set: (run, ms) => setTimeout(run, ms), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
      sleep: (ms, signal) => delay(ms, undefined, { signal }),
      signal: abort.signal,
    },
  );
};
