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

/** Seal a credential with AES-256-GCM. Output is URL-safe. */
export function sealCredential(cred: AgentCredential, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(cred), "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function openCredential(token: string, key: Buffer): AgentCredential {
  try {
    if (!token.startsWith(PREFIX)) throw new Error();
    const raw = Buffer.from(token.slice(PREFIX.length), "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const text = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const cred = JSON.parse(text) as AgentCredential;
    if (cred.v !== 1 || !cred.agent || !cred.storage) throw new Error();
    return cred;
  } catch {
    throw new InvalidCredentialError();
  }
}
