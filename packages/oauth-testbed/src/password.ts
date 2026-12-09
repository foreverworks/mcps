import { randomBytes, scrypt as scryptCallback, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * The test user's password is configured as a scrypt hash, never as the
 * password itself, so the configuration can sit in a deployment repository
 * without being a secret. The format is
 * `scrypt:<N>:<r>:<p>:<salt, base64url>:<key, base64url>`.
 */

const PREFIX = "scrypt";
const KEY_BYTES = 32;
const DEFAULTS = { N: 2 ** 15, r: 8, p: 1 } as const;
/** Node refuses N=2^15, r=8 under its default 32 MiB; 64 MiB covers it with room. */
const MAX_MEM = 64 * 1024 * 1024;

type Params = { readonly N: number; readonly r: number; readonly p: number };

const scrypt = (password: string, salt: Buffer, params: Params): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const options: ScryptOptions = { ...params, maxmem: MAX_MEM };
    scryptCallback(password, salt, KEY_BYTES, options, (error, key) => (error === null ? resolve(key) : reject(error)));
  });

export const hashPassword = async (password: string): Promise<string> => {
  if (password.length === 0) throw new Error("an empty password cannot be hashed");
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, DEFAULTS);
  return [PREFIX, DEFAULTS.N, DEFAULTS.r, DEFAULTS.p, salt.toString("base64url"), key.toString("base64url")].join(":");
};

export type PasswordHash = Params & { readonly salt: Buffer; readonly key: Buffer };

const positiveInt = (text: string | undefined): number | undefined => (text !== undefined && /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : undefined);

/** Reads a hash written by `hashPassword`; throws with a sentence that says what is wrong. */
export const parsePasswordHash = (text: string): PasswordHash => {
  const parts = text.trim().split(":");
  const [prefix, n, r, p, salt, key] = parts;
  const N = positiveInt(n);
  const R = positiveInt(r);
  const P = positiveInt(p);
  if (parts.length !== 6 || prefix !== PREFIX || N === undefined || R === undefined || P === undefined || salt === undefined || key === undefined) {
    throw new Error("the password hash is not scrypt:<N>:<r>:<p>:<salt>:<key>; make one with `oauth-testbed hash-password`");
  }
  const keyBytes = Buffer.from(key, "base64url");
  if (keyBytes.length !== KEY_BYTES) throw new Error(`the password hash's key is not ${KEY_BYTES} bytes`);
  return { N, r: R, p: P, salt: Buffer.from(salt, "base64url"), key: keyBytes };
};

export const passwordMatches = async (password: string, hash: PasswordHash): Promise<boolean> => {
  const key = await scrypt(password, hash.salt, hash);
  return timingSafeEqual(key, hash.key);
};
