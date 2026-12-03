/** Format version written into every manifest and export. */
export const FORMAT_VERSION = 1;

export type RecordType = "preference" | "memory" | "thread";
export const RECORD_TYPES: readonly RecordType[] = ["preference", "memory", "thread"];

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
}

export type ContextRecord = PreferenceRecord | MemoryRecord | ThreadRecord;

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

export interface Manifest {
  format: "satchel";
  formatVersion: number;
  createdAt: string;
  grants: AgentGrant[];
}
