/** Format version written into every manifest and export. */
export const FORMAT_VERSION = 3;

export type RecordType = "preference" | "memory" | "thread" | "message";
export const RECORD_TYPES: readonly RecordType[] = ["preference", "memory", "thread", "message"];

/**
 * How settled a record is. Only a user statement or evidence may make a record
 * `confirmed`; agents propose `suggested` or `preferred`.
 */
export type Status = "suggested" | "preferred" | "confirmed";

/** `private` records are never returned to agents or included in handoffs. */
export type Sensitivity = "normal" | "private";

export type MemoryKind = "episodic" | "semantic" | "procedural";

export interface Source {
  /** Which agent (or "user") wrote this. */
  agent: string;
  url?: string;
}

interface BaseRecord {
  /** ULID: unique and sortable by creation time. */
  id: string;
  type: RecordType;
  title: string;
  /** Free text. Markdown is fine. */
  body: string;
  /** Starts at 1 and increments on every write. */
  version: number;
  status: Status;
  sensitivity: Sensitivity;
  source: Source;
  /** When a price or fact was observed, so stale values can be flagged. ISO 8601. */
  observedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PreferenceRecord extends BaseRecord {
  type: "preference";
}

export interface MemoryRecord extends BaseRecord {
  type: "memory";
  kind: MemoryKind;
}

/** An active goal, in three parts. Generalizes the Relay trip card. */
export interface ThreadRecord extends BaseRecord {
  type: "thread";
  decided: string[];
  open: string[];
  next: string;
  /** In a shared space: the memberId who owns the next step. */
  assignee?: string;
}

/**
 * A note one agent leaves in another agent's inbox. Agents can't be reached
 * from outside, so a message waits in the user's own storage until the
 * recipient next calls Satchel. The sender is `source.agent`.
 *
 * The text never changes after sending; only `readBy` grows.
 */
export interface MessageRecord extends BaseRecord {
  type: "message";
  /**
   * Recipient: an agent name, "user" for the person, or "*" for every agent.
   * In a shared space also a memberId (all of that member's agents), a full
   * writer name such as "mem_B/muse", or "all" (everyone in the space).
   */
  to: string;
  /** The message this answers, if any. */
  replyTo?: string;
  /** A thread this message is about, if any. */
  threadId?: string;
  /** After this the message drops out of inboxes and handoffs. ISO 8601. */
  expiresAt: string;
  /** Agents that have marked it read. A set: merged by union, never shrinks. */
  readBy: string[];
}

export type ContextRecord = PreferenceRecord | MemoryRecord | ThreadRecord | MessageRecord;

export type LogAction = "create" | "update" | "delete" | "conflict";

/** One line of the append-only change log. Never rewritten. */
export interface LogEvent {
  at: string;
  action: LogAction;
  recordId: string;
  recordType: RecordType;
  agent: string;
  /** Version after the change (for conflict: the version that was current). */
  version: number;
  idempotencyKey: string;
  /** Full record after the change; for conflict, the rejected proposal. */
  record?: ContextRecord;
}

export interface AgentGrant {
  agent: string;
  /** Record types the agent may read. */
  read: RecordType[];
  /** Record types the agent may write. */
  write: RecordType[];
}

export type SpaceKind = "private" | "shared";
export type MemberRole = "owner" | "editor" | "reader";

/** A person in a shared space. No email is stored in the space. */
export interface Member {
  /** Stable random id, e.g. mem_01J…. Agents of this member write as `${memberId}/${agent}`. */
  memberId: string;
  name: string;
  role: MemberRole;
  joinedAt: string;
}

/**
 * A shared space this user belongs to, kept in their PRIVATE manifest so
 * joining a space never needs a new connector. `target` is this member's own
 * storage access for that space, sealed with the server key.
 */
export interface SpaceLink {
  id: string;
  name: string;
  target: string;
  joinedAt: string;
}

export interface Manifest {
  format: "satchel";
  formatVersion: number;
  createdAt: string;
  grants: AgentGrant[];
  /** Absent in older manifests, which read as a private space. */
  space?: { id: string; name: string; kind: SpaceKind };
  /** Private space: who this Satchel belongs to. */
  owner?: { memberId: string; name: string };
  /** Shared space: its members. */
  members?: Member[];
  /** Private space: the shared spaces this user has joined. */
  spaces?: SpaceLink[];
}
