#!/usr/bin/env node
import { createInterface } from "node:readline";

import { packageVersion } from "@foreverworks/mcp-kit";

import { startIssuer } from "./issuer.js";
import { hashPassword } from "./password.js";
import { issuerSettingsFrom } from "./settings.js";
import { startWhoami } from "./whoami.js";

const USAGE = `Usage: oauth-testbed <command>, or the command in OAUTH_TESTBED_COMMAND

  issuer          the test authorization server (OAUTH_TESTBED_* variables)
  whoami          the whoami MCP server (MCP_HTTP_* variables, OAuth mode with MCP_HTTP_OAUTH_*)
  hash-password   reads a password on stdin, prints the hash for OAUTH_TESTBED_PASSWORD_SCRYPT`;

const firstLine = async (): Promise<string> => {
  const lines = createInterface({ input: process.stdin, terminal: false });
  for await (const line of lines) {
    lines.close();
    return line;
  }
  return "";
};

const main = async (command: string | undefined): Promise<void> => {
  switch (command) {
    case "issuer":
      await startIssuer(issuerSettingsFrom(process.env));
      return;
    case "whoami":
      await startWhoami(packageVersion(import.meta.url));
      return;
    case "hash-password":
      process.stdout.write(`${await hashPassword(await firstLine())}\n`);
      return;
    default:
      console.error(USAGE);
      process.exit(64);
  }
};

main(process.argv[2] ?? process.env.OAUTH_TESTBED_COMMAND).catch((error: unknown) => {
  console.error("oauth-testbed failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
