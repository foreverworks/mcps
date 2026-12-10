import type { OutputOf } from "@foreverworks/mcp-kit";

import { buildInvoice } from "../../app/usecases/build.js";
import { type BuildArgs, buildInput, toDraft } from "../buildArgs.js";
import { handled } from "../envelope.js";
import { BUILD_OUTPUT } from "../outputs.js";
import type { Registrar } from "./types.js";

/**
 * With no outbox (a server with no grant, run for anyone) there is no folder to
 * choose and the file comes back attached to the answer, so the folder
 * argument is not offered and the description says where the file goes.
 */
export const registerBuild: Registrar = (server, deps) => {
  const { save_dir: _folder, ...withoutFolder } = buildInput;
  const outbox = deps.mode.outbox;
  server.registerTool(
    "build_invoice",
    {
      title: "Build a CIUS-RO invoice",
      description:
        "Write a Romanian e-Factura invoice (UBL 2.1, CIUS-RO) from fields: seller and buyer, lines with their net " +
        "price, quantity and VAT category, the currency, the payment terms. Totals are computed exactly (each line " +
        "rounded to 2 decimals, VAT once per category and rate), and the draft is checked first: CIF, CNP and IBAN " +
        "check digits, the county and Bucharest sector, the VAT rules per category, CIUS-RO's lengths, every problem " +
        "named at once. " +
        (outbox
          ? "The file goes to the outbox; the answer gives its path, sha256 and totals. Nothing is sent " +
            "to ANAF: next, validate_invoice with xml: { path }, then upload_invoice with the same path to file it. "
          : "The XML is attached to the answer as a file, with its sha256 and the totals in the answer; this server keeps no copy. " +
            "Nothing is sent to ANAF. ") +
        "An invoice in another currency needs vat_exchange_rate (RON per unit), so its VAT is stated in RON too, " +
        "converted from the total unless vat_in_ron gives the figure your books hold. " +
        "Goods sold to a VAT-registered buyer in another EU country are category K: give both VAT ids, delivery_address " +
        "(its country, and the street, city and county CIUS-RO asks for) and the delivery_date or invoice_period; the " +
        "exemption defaults to VATEX-EU-IC. A final invoice that deducts several advances names each in " +
        "preceding_invoices, one reference per item, in order (preceding_invoice stays for a single one; not both).",
      inputSchema: outbox ? buildInput : withoutFolder,
      outputSchema: BUILD_OUTPUT,
    },
    handled(
      (args: Omit<BuildArgs, "save_dir"> & { readonly save_dir?: string }): Promise<OutputOf<typeof BUILD_OUTPUT>> =>
        buildInvoice(deps, { draft: toDraft(args), fileName: args.file_name, saveDir: args.save_dir ?? "" }),
    ),
  );
};
