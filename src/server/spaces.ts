import { ulid } from "ulid";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel, ValidationError } from "../core/satchel.js";
import type { MemberRole, SpaceLink } from "../core/types.js";
import { openTarget, sealTarget, type KeyRing, type StorageTarget } from "./credentials.js";

/**
 * Creating, joining and leaving shared spaces. Used by the web connect flow
 * (Google Sheets) and by scripts/space.ts (Postgres, or by hand).
 *
 * A shared space is its own store. Each member keeps a link to it in their
 * PRIVATE manifest, holding their own access sealed with the server key, so
 * agents reach new spaces without a new connector.
 */

export interface SpaceAccess {
  adapter: StorageAdapter;
  /** This member's own way into the space's storage. */
  target: StorageTarget;
}

/** Create a shared space in an empty store, owned by the person whose private Satchel is `priv`. */
export async function createSpace(opts: {
  priv: Satchel;
  key: KeyRing;
  spaceName: string;
  yourName?: string;
  space: SpaceAccess;
  clock?: () => string;
}): Promise<SpaceLink> {
  const name = opts.spaceName.trim();
  if (!name) throw new ValidationError("Give the space a name");
  const owner = await opts.priv.owner(opts.yourName?.trim() || undefined);
  const shared = new Satchel(opts.space.adapter);
  const manifest = await shared.initShared({ id: `spc_${ulid()}`, name }, owner);
  const link: SpaceLink = {
    id: manifest.space!.id,
    name,
    target: sealTarget(opts.space.target, opts.key),
    joinedAt: (opts.clock ?? (() => new Date().toISOString()))(),
  };
  await opts.priv.linkSpace(link);
  return link;
}

/** Join an existing shared space. Joining again updates your name and keeps your history. */
export async function joinSpace(opts: {
  priv: Satchel;
  key: KeyRing;
  yourName?: string;
  space: SpaceAccess;
  role?: Exclude<MemberRole, "owner">;
  clock?: () => string;
}): Promise<SpaceLink> {
  const shared = new Satchel(opts.space.adapter);
  const manifest = await opts.space.adapter.getManifest();
  if (manifest?.space?.kind !== "shared") throw new ValidationError("That isn't a Satchel shared space");
  const me = await opts.priv.owner(opts.yourName?.trim() || undefined);
  const existing = manifest.members?.find((m) => m.memberId === me.memberId);
  await shared.addMember(me, existing?.role ?? opts.role ?? "editor");
  const link: SpaceLink = {
    id: manifest.space.id,
    name: manifest.space.name,
    target: sealTarget(opts.space.target, opts.key),
    joinedAt: (opts.clock ?? (() => new Date().toISOString()))(),
  };
  await opts.priv.linkSpace(link);
  return link;
}

/**
 * Leave a space: you're removed from its members (when it can be reached)
 * and it's dropped from your Satchel. Nothing in your private context changes.
 */
export async function leaveSpace(opts: {
  priv: Satchel;
  spaceId: string;
  openSpace?: (target: StorageTarget) => Promise<StorageAdapter>;
  key: KeyRing;
}): Promise<void> {
  const manifest = await opts.priv.manifest();
  const link = manifest.spaces?.find((s) => s.id === opts.spaceId || s.name.toLowerCase() === opts.spaceId.toLowerCase());
  if (!link) throw new ValidationError(`You aren't in a space "${opts.spaceId}"`);
  const target = openTarget(link.target, opts.key);
  if (target && opts.openSpace && manifest.owner) {
    const shared = new Satchel(await opts.openSpace(target));
    const members = (await shared.manifest()).members ?? [];
    const me = members.find((m) => m.memberId === manifest.owner!.memberId);
    if (me?.role === "owner") throw new ValidationError("You own this space: remove the others or delete it instead of leaving");
    if (me) await shared.removeMember(me.memberId);
  }
  await opts.priv.unlinkSpace(link.id);
}

/**
 * Postgres shared spaces: each member gets their own database login that can
 * use only the space's schema, so removing them is a database-level REVOKE,
 * independent of Satchel. Returns the member's connection URL (a secret).
 */
export async function createPostgresMember(opts: {
  /** The owner's connection URL; needs permission to create roles. */
  ownerUrl: string;
  schema: string;
  query: (sql: string) => Promise<unknown>;
}): Promise<{ role: string; url: string }> {
  if (!/^[a-z_][a-z0-9_]*$/.test(opts.schema)) throw new ValidationError(`Invalid schema name: ${opts.schema}`);
  const { randomBytes } = await import("node:crypto");
  const role = `satchel_m_${randomBytes(5).toString("hex")}`;
  const password = randomBytes(24).toString("base64url");
  const s = `"${opts.schema}"`;
  await opts.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await opts.query(`GRANT USAGE ON SCHEMA ${s} TO ${role}`);
  await opts.query(`GRANT SELECT, INSERT, UPDATE ON ${s}.manifest TO ${role}`);
  await opts.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${s}.records TO ${role}`);
  // The log is append-only for members: no UPDATE or DELETE.
  await opts.query(`GRANT SELECT, INSERT ON ${s}.log TO ${role}`);
  await opts.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${s} TO ${role}`);
  const url = new URL(opts.ownerUrl);
  url.username = role;
  url.password = password;
  return { role, url: url.toString() };
}

/** Remove a member's database login from a Postgres space. */
export async function dropPostgresMember(opts: { schema: string; role: string; query: (sql: string) => Promise<unknown> }): Promise<void> {
  if (!/^satchel_m_[a-f0-9]{10}$/.test(opts.role)) throw new ValidationError(`Not a Satchel member login: ${opts.role}`);
  const s = `"${opts.schema}"`;
  await opts.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`REVOKE USAGE ON SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`DROP ROLE ${opts.role}`);
}
