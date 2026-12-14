/**
 * The parts of Deps about who may do what, for tests that build Deps by hand: every client may do everything
 * (as a server without RAG_RIGHTS_FILE), writes take turns two at a time, and exports go to a temp folder.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Deps } from "../src/app/ports.js";
import { makeWriteSlots } from "../src/app/writeSlots.js";
import { scopeFor, type Rights } from "../src/domain/rights.js";
import { makeOutbox } from "../src/infra/outbox.js";

export const accessDeps = (options: { readonly rights?: Rights; readonly writeConcurrency?: number } = {}): Pick<Deps, "scopeOf" | "rights" | "writeSlots" | "outbox"> => ({
  scopeOf: (client) => scopeFor(options.rights, client),
  ...(options.rights === undefined ? {} : { rights: options.rights }),
  writeSlots: makeWriteSlots(options.writeConcurrency ?? 2),
  outbox: makeOutbox({ RAG_OUTBOX_DIR: mkdtempSync(join(tmpdir(), "rag-outbox-")) }),
});
