/**
 * A seal in ANAF's own shape, made with the test certificates in
 * test/fixtures/seal: shared by the seal tests and the Worker smoke
 * (scripts/workers-smoke-anaf-efactura.ts), which sends one to the Worker.
 */
import { createHash, sign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const FIXTURES = join(import.meta.dirname, "fixtures", "seal");
export const pem = (name: string): string => readFileSync(join(FIXTURES, name), "utf8");

export const DS = "http://www.w3.org/2000/09/xmldsig#";
export const C14N = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315";
const RSA_SHA1 = "http://www.w3.org/2000/09/xmldsig#rsa-sha1";
const SHA256 = "http://www.w3.org/2001/04/xmlenc#sha256";

/** Base64 the way Apache Santuario writes it: 76 columns, each break an escaped CR and a newline. */
const wrapped = (bytes: Buffer): string => (bytes.toString("base64").match(/.{1,76}/g) ?? []).join("&#13;\n");

export type SealOptions = {
  readonly leaf?: string;
  readonly c14n?: string;
  /** The DigestValue written into the seal; the one signed is always the true one. */
  readonly writtenDigest?: string;
  readonly reference?: string;
  readonly prefix?: boolean;
};

/**
 * A seal over `invoice`. `signed` is what the key signs: SignedInfo in its
 * canonical form, written out here as the spec says it must come out
 * (namespace on the apex, empty elements as start and end tags).
 */
export const sealFor = (invoice: Buffer, o: SealOptions = {}): Buffer => {
  const leaf = o.leaf ?? "seal-ok";
  const digest = createHash("sha256").update(invoice).digest("base64");
  const c14n = o.c14n ?? C14N;
  const p = o.prefix === true ? "ds:" : "";
  const decl = o.prefix === true ? `xmlns:ds="${DS}"` : `xmlns="${DS}"`;
  const inner = (d: string, closing: (tag: string, attrs: string) => string) =>
    `${closing("CanonicalizationMethod", ` Algorithm="${c14n}"`)}${closing("SignatureMethod", ` Algorithm="${RSA_SHA1}"`)}` +
    `<${p}Reference URI="">${o.reference ?? ""}${closing("DigestMethod", ` Algorithm="${SHA256}"`)}<${p}DigestValue>${d}</${p}DigestValue></${p}Reference>`;
  const signed = `<${p}SignedInfo ${decl}>${inner(digest, (t, a) => `<${p}${t}${a}></${p}${t}>`)}</${p}SignedInfo>`;
  const signature = sign("sha1", Buffer.from(signed, "utf8"), pem(`${leaf}.key`));
  const der = new X509Certificate(pem(`${leaf}.crt`)).raw;
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="no"?><${p}Signature ${decl}>` +
      `<${p}SignedInfo>${inner(o.writtenDigest ?? digest, (t, a) => `<${p}${t}${a}/>`)}</${p}SignedInfo>` +
      `<${p}SignatureValue>${wrapped(signature)}</${p}SignatureValue>` +
      `<${p}KeyInfo><${p}X509Data><${p}X509SubjectName>CN=Ministerul Finantelor</${p}X509SubjectName>` +
      `<${p}X509Certificate>${wrapped(der)}</${p}X509Certificate></${p}X509Data></${p}KeyInfo></${p}Signature>`,
    "utf8",
  );
};
