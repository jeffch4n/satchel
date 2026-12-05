import type { Manifest } from "../core/types.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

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
  /** Key id; must match the grant's tokenId when the grant has one. */
  kid?: string;
}

const PREFIX = "sat1_";

export class InvalidCredentialError extends Error {
  constructor() {
    super("Invalid or unreadable Satchel credential");
    this.name = "InvalidCredentialError";
  }
}

/**
 * The server key from SATCHEL_SECRET: either 32 bytes as base64, or any
 * passphrase of at least 32 characters (hashed to 32 bytes with SHA-256), so a
 * password manager's generated password works without a terminal.
 */
export function parseKey(secret: string | undefined): Buffer {
  const value = (secret ?? "").trim();
  const raw = Buffer.from(value, "base64");
  if (raw.length === 32 && /^[A-Za-z0-9+/]{43}=$/.test(value)) return raw;
  if (value.length >= 32) return createHash("sha256").update(value, "utf8").digest();
  throw new Error("SATCHEL_SECRET must be 32 bytes in base64, or a random passphrase of at least 32 characters");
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

const TARGET_PREFIX = "spc1_";

/**
 * Seal one member's storage access for a shared space, to keep in their
 * private manifest. Only the server key can open it, so the token or
 * database password isn't readable in the user's sheet.
 */
export function sealTarget(target: StorageTarget, key: Buffer): string {
  return sealJson(target, key, TARGET_PREFIX);
}

export function openTarget(sealed: string, key: Buffer): StorageTarget | null {
  return openJson<StorageTarget>(sealed, key, TARGET_PREFIX);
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

/**
 * Why a credential no longer works against this manifest, or null if it
 * does: the agent was disconnected, or its key was replaced.
 */
export function credentialProblem(cred: AgentCredential, manifest: Manifest | null): string | null {
  // Shared-space manifests carry member grants; only a private Satchel lists agents by name.
  if (!manifest || manifest.space?.kind === "shared") return null;
  const grant = manifest.grants.find((g) => g.agent === cred.agent);
  if (!grant) return `"${cred.agent}" was disconnected from this Satchel. Reconnect it from your Satchel page.`;
  if (grant.tokenId && grant.tokenId !== cred.kid) {
    return `This key for "${cred.agent}" was replaced. Copy the new one from your Satchel page.`;
  }
  return null;
}
