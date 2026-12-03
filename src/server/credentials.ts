import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Where an agent's credential points. Everything the server needs to reach
 * the user's storage travels inside the sealed credential, so the server
 * keeps no per-user state.
 */
export type StorageTarget =
  | { kind: "google-sheets"; spreadsheetId: string; refreshToken: string }
  | { kind: "postgres"; url: string; schema?: string };

export interface AgentCredential {
  v: 1;
  /** The agent this credential was issued to; must match a grant in the user's manifest. */
  agent: string;
  storage: StorageTarget;
  /** Issued at, ISO 8601. */
  iat: string;
}

const PREFIX = "sat1_";

export class InvalidCredentialError extends Error {
  constructor() {
    super("Invalid or unreadable Satchel credential");
    this.name = "InvalidCredentialError";
  }
}

/** The server key: 32 bytes, given as base64 (SATCHEL_SECRET). */
export function parseKey(secret: string | undefined): Buffer {
  const key = Buffer.from(secret ?? "", "base64");
  if (key.length !== 32) throw new Error("SATCHEL_SECRET must be 32 bytes, base64-encoded");
  return key;
}

/** Seal any JSON value with AES-256-GCM under `prefix`. Output is URL-safe. */
export function sealJson(value: unknown, key: Buffer, prefix: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return prefix + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** Open a value sealed by sealJson; null if the prefix, key or contents are wrong. */
export function openJson<T>(token: string, key: Buffer, prefix: string): T | null {
  try {
    if (!token.startsWith(prefix)) return null;
    const raw = Buffer.from(token.slice(prefix.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** Seal a credential with AES-256-GCM. Output is URL-safe. */
export function sealCredential(cred: AgentCredential, key: Buffer): string {
  return sealJson(cred, key, PREFIX);
}

export function openCredential(token: string, key: Buffer): AgentCredential {
  const cred = openJson<AgentCredential>(token, key, PREFIX);
  if (!cred || cred.v !== 1 || !cred.agent || !cred.storage) throw new InvalidCredentialError();
  return cred;
}
