import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  CommandReceipt,
  HostProject,
  HostSession,
  HostSessionSummary,
  RemoteProvider,
  SessionSync,
} from "../src/features/connections/model/protocol";
import {
  sessionNeedsInput,
  withLinkedWorkItems,
  type LinkedWorkItem,
} from "../src/features/sessions/model/session";

export type DeviceKind = "desktop" | "mobile";

export const CHATS_PROJECT_ID = "~";
export const CHATS_PROJECT_CWD = "~";
export const CHATS_PROJECT_NAME = "Chats";

export function isChatsProjectId(id: string): boolean {
  return id === CHATS_PROJECT_ID;
}

export type OrchestrationLeadRecord = {
  sessionId: string;
  enabled: boolean;
  wakeups: number;
  fullContextSent: boolean;
  seenTurns?: number;
  updatedAt: number;
};

export type OrchestrationAgentRecord = {
  leadSessionId: string;
  name: string;
  agentSessionId: string;
  title: string;
  harness: RemoteProvider;
  model?: string;
  status: string;
  outcome?: "completed" | "failed" | "stopped";
  checkout?: string;
  branch?: string;
  /** Started read-only: MonoCode denies every approval it asks for. */
  readOnly?: boolean;
  /** Follow-ups queued for it (agents.prompt mode queue), as JSON. */
  queue?: string;
  createdAt: number;
  updatedAt: number;
};

const CACHED_SESSIONS = 32;

export class HostStore {
  readonly db: DatabaseSync;
  readonly environmentId: string;
  readonly attachmentDir: string;
  // This process is the only session writer, so recently used snapshots are
  // served from memory instead of re-parsing whole transcripts. Callers must
  // treat returned values as immutable.
  private cache = new Map<string, HostSession>();
  /** Each session's size when it was last written, which sets how often
   *  streamed output is written. */
  private sizes = new Map<string, number>();
  /** Told the ID of each session saved or deleted, once its write commits. */
  private listeners = new Set<(id: string) => void>();
  private closed = false;

  constructor(path: string) {
    this.attachmentDir = join(dirname(path), "attachments");
    this.db = new DatabaseSync(path);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, signature TEXT NOT NULL, receipt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (session_id TEXT NOT NULL REFERENCES sessions(id), revision INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(session_id, revision));
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'desktop');
      CREATE TABLE IF NOT EXISTS phone_push (device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, token TEXT NOT NULL, disabled TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS phone_invites (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL, paired TEXT);
      CREATE TABLE IF NOT EXISTS orchestration_leads (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 1, wakeups INTEGER NOT NULL DEFAULT 0, full_context_sent INTEGER NOT NULL DEFAULT 0, seen_turns INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS orchestration_agents (lead_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, agent_session_id TEXT NOT NULL, title TEXT NOT NULL, harness TEXT NOT NULL, model TEXT, status TEXT NOT NULL, outcome TEXT, checkout TEXT, branch TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(lead_session_id, name));
      CREATE TABLE IF NOT EXISTS orchestration_closed_agents (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, agent_session_id TEXT NOT NULL, title TEXT NOT NULL, harness TEXT NOT NULL, model TEXT, outcome TEXT, checkout TEXT, branch TEXT, created_at INTEGER NOT NULL, closed_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS orchestration_receipts (lead_session_id TEXT NOT NULL, request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(lead_session_id, request_id));
      CREATE TABLE IF NOT EXISTS phone_owned_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, device_id TEXT, created_at INTEGER NOT NULL);`);
    const columns = this.db.prepare("PRAGMA table_info(sessions)").all();
    if (!columns.some((column) => column.name === "summary"))
      this.db.exec("ALTER TABLE sessions ADD COLUMN summary TEXT");
    const deviceColumns = this.db.prepare("PRAGMA table_info(devices)").all();
    if (!deviceColumns.some((column) => column.name === "kind")) {
      this.db.exec(
        "ALTER TABLE devices ADD COLUMN kind TEXT NOT NULL DEFAULT 'desktop'",
      );
      this.db.exec(
        "UPDATE devices SET kind = 'mobile' WHERE id IN (SELECT device_id FROM phone_push)",
      );
    }
    const leadColumns = this.db
      .prepare("PRAGMA table_info(orchestration_leads)")
      .all();
    if (!leadColumns.some((column) => column.name === "full_context_sent"))
      this.db.exec(
        "ALTER TABLE orchestration_leads ADD COLUMN full_context_sent INTEGER NOT NULL DEFAULT 0",
      );
    const agentColumns = this.db
      .prepare("PRAGMA table_info(orchestration_agents)")
      .all();
    if (!agentColumns.some((column) => column.name === "read_only"))
      this.db.exec(
        "ALTER TABLE orchestration_agents ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0",
      );
    if (!agentColumns.some((column) => column.name === "queue"))
      this.db.exec("ALTER TABLE orchestration_agents ADD COLUMN queue TEXT");
    if (!leadColumns.some((column) => column.name === "mailbox"))
      this.db.exec("ALTER TABLE orchestration_leads ADD COLUMN mailbox TEXT");
    if (!leadColumns.some((column) => column.name === "held_wakeups"))
      this.db.exec(
        "ALTER TABLE orchestration_leads ADD COLUMN held_wakeups INTEGER NOT NULL DEFAULT 0",
      );
    if (!leadColumns.some((column) => column.name === "seen_turns"))
      this.db.exec(
        "ALTER TABLE orchestration_leads ADD COLUMN seen_turns INTEGER NOT NULL DEFAULT 0",
      );
    this.db
      .prepare("INSERT OR IGNORE INTO metadata VALUES ('environmentId', ?)")
      .run(randomUUID());
    this.environmentId = String(
      this.db
        .prepare("SELECT value FROM metadata WHERE key='environmentId'")
        .get()!.value,
    );
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.cache.clear();
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        console.error("Could not roll back host transaction:", rollbackError);
      }
      throw error;
    }
  }

  ensureChatsProject(): HostProject {
    this.db
      .prepare("INSERT OR IGNORE INTO projects (id, cwd, name) VALUES (?, ?, ?)")
      .run(CHATS_PROJECT_ID, CHATS_PROJECT_CWD, CHATS_PROJECT_NAME);
    const home = homedir();
    let cwd = home;
    try {
      cwd = realpathSync(home);
    } catch {
      /* fall back to homedir() if it cannot be canonicalized */
    }
    return {
      id: CHATS_PROJECT_ID,
      cwd,
      name: CHATS_PROJECT_NAME,
    };
  }

  project(id: string): HostProject {
    if (isChatsProjectId(id)) return this.ensureChatsProject();
    const row = this.db.prepare("SELECT * FROM projects WHERE id=?").get(id);
    if (!row) throw new Error("Project is not registered on this machine");
    return row as unknown as HostProject;
  }

  projects(): HostProject[] {
    return this.db
      .prepare("SELECT * FROM projects WHERE id != ? ORDER BY name")
      .all(CHATS_PROJECT_ID) as unknown as HostProject[];
  }

  addProject(cwd: string, name: string): HostProject {
    if (cwd === CHATS_PROJECT_CWD)
      throw new Error("Choose an absolute directory path on the host");
    this.db
      .prepare("INSERT OR IGNORE INTO projects VALUES (?, ?, ?)")
      .run(randomUUID(), cwd, name);
    return this.db
      .prepare("SELECT * FROM projects WHERE cwd=? AND id != ?")
      .get(cwd, CHATS_PROJECT_ID) as unknown as HostProject;
  }

  private remember(value: HostSession): HostSession {
    this.cache.delete(value.session.id);
    this.cache.set(value.session.id, value);
    if (this.cache.size > CACHED_SESSIONS)
      this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  private find(id: string): HostSession | undefined {
    const cached = this.cache.get(id);
    if (cached) return this.remember(cached);
    const row = this.db
      .prepare("SELECT snapshot FROM sessions WHERE id=?")
      .get(id);
    return row
      ? this.remember(JSON.parse(String(row.snapshot)) as HostSession)
      : undefined;
  }

  session(id: string): HostSession {
    const value = this.find(id);
    if (!value) throw new Error("Session not found on this machine");
    return value;
  }

  summaries(projectId: string): HostSessionSummary[] {
    return this.db
      .prepare("SELECT id, summary FROM sessions WHERE project_id=?")
      .all(projectId)
      .map((row) => {
        const cached = row.summary
          ? (JSON.parse(String(row.summary)) as HostSessionSummary)
          : undefined;
        if (
          cached?.model &&
          cached.needsInput !== undefined &&
          cached.providerSessionId !== undefined
        )
          return cached;
        const fresh = summary(this.session(String(row.id)));
        this.db.prepare("UPDATE sessions SET summary=? WHERE id=?").run(
          JSON.stringify(fresh),
          String(row.id),
        );
        return fresh;
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  sync(id: string, revision?: number): SessionSync {
    const value = this.session(id);
    const { blockRevisions, ...snapshot } = value;
    if (revision === value.revision) return { kind: "unchanged", revision };
    if (revision === undefined || revision > value.revision || !blockRevisions)
      return { kind: "snapshot", value: snapshot };
    const {
      session: { blocks, ...session },
      ...rest
    } = snapshot;
    return {
      kind: "delta",
      base: revision,
      value: { ...rest, session },
      blockIds: blocks.map((block) => block.id),
      blocks: blocks.filter(
        (block) => (blockRevisions[block.id] ?? value.revision) > revision,
      ),
    };
  }

  sessions(projectId?: string): HostSession[] {
    const rows = projectId
      ? this.db
          .prepare("SELECT snapshot FROM sessions WHERE project_id=?")
          .all(projectId)
      : this.db.prepare("SELECT snapshot FROM sessions").all();
    return rows
      .map((row) => JSON.parse(String(row.snapshot)) as HostSession)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Returns the saved value, stamped with per-block change revisions. */
  save(input: HostSession, event: unknown): HostSession {
    const previous = this.find(input.session.id);
    const value = {
      ...input,
      // Older snapshots have no creation time. Preserve their last recorded
      // timestamp when they are first written by this version of the host.
      createdAt:
        input.createdAt ?? previous?.createdAt ?? previous?.updatedAt ?? input.updatedAt,
      blockRevisions: blockRevisions(previous, input),
    };
    const snapshot = JSON.stringify(value);
    this.sizes.set(value.session.id, snapshot.length);
    this.db
      .prepare(
        "INSERT INTO sessions (id, project_id, snapshot, summary) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot, summary=excluded.summary",
      )
      .run(
        value.session.id,
        value.projectId,
        snapshot,
        JSON.stringify(summary(value)),
      );
    this.db
      .prepare("INSERT INTO events VALUES (?, ?, ?)")
      .run(value.session.id, value.revision, JSON.stringify(event));
    this.db
      .prepare("DELETE FROM events WHERE session_id=? AND revision<?")
      .run(value.session.id, value.revision - 2_000);
    this.changed(value.session.id);
    return this.remember(value);
  }

  /** UTF-16 length of the session's last written snapshot; 0 before any write
   *  by this process. */
  savedBytes(id: string): number {
    return this.sizes.get(id) ?? 0;
  }

  /** Calls `listener` with each session's ID after it is saved or deleted;
   *  returns a function that stops it. */
  onSessionChange(listener: (id: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Writes run inside synchronous transactions; listeners hear of them on
   *  the next microtask, after the commit. */
  private changed(id: string): void {
    if (!this.listeners.size) return;
    queueMicrotask(() => {
      for (const listener of this.listeners) {
        try {
          listener(id);
        } catch (error) {
          console.error("Session listener failed:", error);
        }
      }
    });
  }

  updateSession(
    id: string,
    patch: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      linkedWorkItem?: LinkedWorkItem | null;
      /** Every link, newest first; replaces `linkedWorkItem` when both are sent. */
      linkedWorkItems?: LinkedWorkItem[];
    },
  ): HostSessionSummary {
    return this.transaction(() => {
      const current = this.session(id);
      if (patch.title !== undefined && (!patch.title.trim() || patch.title.length > 200))
        throw new Error("Invalid session title");
      const links =
        patch.linkedWorkItems ??
        (patch.linkedWorkItem === undefined
          ? undefined
          : patch.linkedWorkItem
            ? [patch.linkedWorkItem]
            : []);
      const session = {
        ...current.session,
        ...(patch.title === undefined ? {} : { title: patch.title.trim() }),
      };
      const next = this.save(
        {
          ...current,
          revision: current.revision + 1,
          archived: patch.archived ?? current.archived,
          pinned: patch.pinned ?? current.pinned,
          session: links ? withLinkedWorkItems(session, links) : session,
        },
        { type: "session.metadata", patch },
      );
      return summary(next);
    });
  }

  deleteSession(id: string): void {
    this.transaction(() => {
      const current = this.session(id);
      if (current.status === "running")
        throw new Error("Stop this session before deleting it");
      this.db.prepare("DELETE FROM events WHERE session_id=?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE id=?").run(id);
      this.cache.delete(id);
      this.sizes.delete(id);
      this.changed(id);
    });
  }

  receipt(id: string, signature: string): CommandReceipt | undefined {
    const row = this.db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
    if (!row) return undefined;
    if (row.signature !== signature)
      throw new Error("Command ID was already used with a different payload");
    return JSON.parse(String(row.receipt)) as CommandReceipt;
  }

  recordReceipt(signature: string, receipt: CommandReceipt): void {
    this.db
      .prepare("INSERT INTO receipts VALUES (?, ?, ?)")
      .run(receipt.commandId, signature, JSON.stringify(receipt));
  }

  events(
    id: string,
    after: number,
  ): { snapshot?: HostSession; events?: unknown[]; revision: number } {
    const snapshot = this.session(id);
    const rows = this.db
      .prepare(
        "SELECT revision, payload FROM events WHERE session_id=? AND revision>? ORDER BY revision",
      )
      .all(id, after);
    if (
      after > snapshot.revision ||
      (after < snapshot.revision && Number(rows[0]?.revision) !== after + 1)
    ) {
      return { snapshot, revision: snapshot.revision };
    }
    return {
      events: rows.map((row) => ({
        revision: row.revision,
        event: JSON.parse(String(row.payload)),
      })),
      revision: snapshot.revision,
    };
  }

  issueDevice(
    name: string,
    kind: DeviceKind = "desktop",
  ): { id: string; token: string; kind: DeviceKind } {
    const id = randomUUID();
    const token = randomBytes(32).toString("base64url");
    this.db
      .prepare("INSERT INTO devices (id, name, hash, kind) VALUES (?, ?, ?, ?)")
      .run(id, name, this.hash(token), kind);
    return { id, token, kind };
  }

  revokeDevice(id: string): boolean {
    return (
      Number(
        this.db.prepare("DELETE FROM devices WHERE id=?").run(id).changes,
      ) > 0
    );
  }

  /** Lets a desktop revoke only the credential it is using. */
  revokeToken(token: string): boolean {
    return (
      Number(
        this.db
          .prepare("DELETE FROM devices WHERE hash=?")
          .run(this.hash(token)).changes,
      ) > 0
    );
  }

  authenticated(token: string): boolean {
    return !!this.db
      .prepare("SELECT id FROM devices WHERE hash=?")
      .get(this.hash(token));
  }

  /** The device a credential belongs to, while it is valid. */
  deviceId(token: string): string | undefined {
    const row = this.db
      .prepare("SELECT id FROM devices WHERE hash=?")
      .get(this.hash(token));
    return row ? String(row.id) : undefined;
  }

  /** The authenticated device record including its kind (`desktop` | `mobile`). */
  device(
    token: string,
  ): { id: string; name: string; kind: DeviceKind } | undefined {
    const row = this.db
      .prepare("SELECT id, name, kind FROM devices WHERE hash=?")
      .get(this.hash(token));
    if (!row) return undefined;
    const kind: DeviceKind =
      String(row.kind) === "mobile" ? "mobile" : "desktop";
    return { id: String(row.id), name: String(row.name), kind };
  }

  // MARK: durable phone ownership

  markPhoneOwned(sessionId: string, deviceId?: string): void {
    this.db
      .prepare(
        "INSERT INTO phone_owned_sessions (session_id, device_id, created_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET device_id=COALESCE(excluded.device_id, phone_owned_sessions.device_id)",
      )
      .run(sessionId, deviceId ?? null, Date.now());
  }

  clearPhoneOwned(sessionId: string): void {
    this.db
      .prepare("DELETE FROM phone_owned_sessions WHERE session_id=?")
      .run(sessionId);
  }

  isPhoneOwned(sessionId: string): boolean {
    return !!this.db
      .prepare("SELECT session_id FROM phone_owned_sessions WHERE session_id=?")
      .get(sessionId);
  }

  phoneOwnedSessions(): string[] {
    return this.db
      .prepare("SELECT session_id FROM phone_owned_sessions")
      .all()
      .map((row) => String(row.session_id));
  }

  // MARK: orchestration persistence

  orchestrationLead(sessionId: string): OrchestrationLeadRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT session_id, enabled, wakeups, full_context_sent, seen_turns, updated_at FROM orchestration_leads WHERE session_id=?",
      )
      .get(sessionId);
    if (!row) return undefined;
    return {
      sessionId: String(row.session_id),
      enabled: Number(row.enabled) !== 0,
      wakeups: Number(row.wakeups) || 0,
      fullContextSent: Number(row.full_context_sent) !== 0,
      seenTurns: Number(row.seen_turns) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  orchestrationLeads(): OrchestrationLeadRecord[] {
    return this.db
      .prepare(
        "SELECT session_id, enabled, wakeups, full_context_sent, seen_turns, updated_at FROM orchestration_leads",
      )
      .all()
      .map((row) => ({
        sessionId: String(row.session_id),
        enabled: Number(row.enabled) !== 0,
        wakeups: Number(row.wakeups) || 0,
        fullContextSent: Number(row.full_context_sent) !== 0,
        seenTurns: Number(row.seen_turns) || 0,
        updatedAt: Number(row.updated_at) || 0,
      }));
  }

  /** A lead's undelivered agent events (JSON) and whether its wake-ups wait
   *  for the user, kept so a host restart loses neither. */
  orchestrationRuntime(
    sessionId: string,
  ): { mailbox?: string; heldWakeups: boolean } | undefined {
    const row = this.db
      .prepare(
        "SELECT mailbox, held_wakeups FROM orchestration_leads WHERE session_id=?",
      )
      .get(sessionId);
    if (!row) return undefined;
    return {
      ...(row.mailbox == null ? {} : { mailbox: String(row.mailbox) }),
      heldWakeups: Number(row.held_wakeups) !== 0,
    };
  }

  saveOrchestrationRuntime(
    sessionId: string,
    mailbox: string | null,
    heldWakeups: boolean,
  ): void {
    this.db
      .prepare(
        "UPDATE orchestration_leads SET mailbox=?, held_wakeups=? WHERE session_id=?",
      )
      .run(mailbox, heldWakeups ? 1 : 0, sessionId);
  }

  saveOrchestrationQueue(agentSessionId: string, queue: string | null): void {
    this.db
      .prepare(
        "UPDATE orchestration_agents SET queue=? WHERE agent_session_id=? AND status<>'closed'",
      )
      .run(queue, agentSessionId);
  }

  upsertOrchestrationLead(
    sessionId: string,
    patch: {
      enabled?: boolean;
      wakeups?: number;
      fullContextSent?: boolean;
      seenTurns?: number;
    },
  ): OrchestrationLeadRecord {
    const current = this.orchestrationLead(sessionId);
    const next: OrchestrationLeadRecord = {
      sessionId,
      enabled: patch.enabled ?? current?.enabled ?? true,
      wakeups: patch.wakeups ?? current?.wakeups ?? 0,
      fullContextSent:
        patch.fullContextSent ?? current?.fullContextSent ?? false,
      seenTurns: patch.seenTurns ?? current?.seenTurns ?? 0,
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        "INSERT INTO orchestration_leads (session_id, enabled, wakeups, full_context_sent, seen_turns, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET enabled=excluded.enabled, wakeups=excluded.wakeups, full_context_sent=excluded.full_context_sent, seen_turns=excluded.seen_turns, updated_at=excluded.updated_at",
      )
      .run(
        next.sessionId,
        next.enabled ? 1 : 0,
        next.wakeups,
        next.fullContextSent ? 1 : 0,
        next.seenTurns ?? 0,
        next.updatedAt,
      );
    return next;
  }

  orchestrationAgents(leadSessionId?: string): OrchestrationAgentRecord[] {
    const rows = leadSessionId
      ? this.db
          .prepare(
            "SELECT * FROM orchestration_agents WHERE lead_session_id=? ORDER BY created_at ASC",
          )
          .all(leadSessionId)
      : this.db
          .prepare("SELECT * FROM orchestration_agents ORDER BY created_at ASC")
          .all();
    return rows.map(toAgentRecord);
  }

  orchestrationAgentBySession(
    agentSessionId: string,
  ): OrchestrationAgentRecord | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM orchestration_agents WHERE agent_session_id=? ORDER BY updated_at DESC LIMIT 1",
      )
      .get(agentSessionId);
    return row ? toAgentRecord(row) : undefined;
  }

  upsertOrchestrationAgent(record: OrchestrationAgentRecord): void {
    const existing = this.db
      .prepare(
        "SELECT * FROM orchestration_agents WHERE lead_session_id=? AND name=?",
      )
      .get(record.leadSessionId, record.name);
    if (
      existing &&
      String(existing.status) === "closed" &&
      String(existing.agent_session_id) !== record.agentSessionId
    ) {
      // Preserve closed history when a lead reuses a freed agent name.
      this.db
        .prepare(
          "INSERT INTO orchestration_closed_agents (lead_session_id, name, agent_session_id, title, harness, model, outcome, checkout, branch, created_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          String(existing.lead_session_id),
          String(existing.name),
          String(existing.agent_session_id),
          String(existing.title),
          String(existing.harness),
          existing.model == null ? null : String(existing.model),
          existing.outcome == null ? null : String(existing.outcome),
          existing.checkout == null ? null : String(existing.checkout),
          existing.branch == null ? null : String(existing.branch),
          Number(existing.created_at) || 0,
          Number(existing.updated_at) || Date.now(),
        );
    }
    this.db
      .prepare(
        "INSERT INTO orchestration_agents (lead_session_id, name, agent_session_id, title, harness, model, status, outcome, checkout, branch, read_only, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(lead_session_id, name) DO UPDATE SET agent_session_id=excluded.agent_session_id, title=excluded.title, harness=excluded.harness, model=excluded.model, status=excluded.status, outcome=excluded.outcome, checkout=excluded.checkout, branch=excluded.branch, read_only=excluded.read_only, queue=CASE WHEN orchestration_agents.agent_session_id=excluded.agent_session_id THEN orchestration_agents.queue ELSE NULL END, created_at=excluded.created_at, updated_at=excluded.updated_at",
      )
      .run(
        record.leadSessionId,
        record.name,
        record.agentSessionId,
        record.title,
        record.harness,
        record.model ?? null,
        record.status,
        record.outcome ?? null,
        record.checkout ?? null,
        record.branch ?? null,
        record.readOnly ? 1 : 0,
        record.createdAt,
        record.updatedAt,
      );
  }

  closedOrchestrationAgents(leadSessionId: string): OrchestrationAgentRecord[] {
    const activeTableClosed = this.db
      .prepare(
        "SELECT * FROM orchestration_agents WHERE lead_session_id=? AND status='closed' ORDER BY updated_at DESC",
      )
      .all(leadSessionId)
      .map(toAgentRecord);
    const archivedClosed = this.db
      .prepare(
        "SELECT * FROM orchestration_closed_agents WHERE lead_session_id=? ORDER BY closed_at DESC, id DESC",
      )
      .all(leadSessionId)
      .map(
        (row): OrchestrationAgentRecord => ({
          leadSessionId: String(row.lead_session_id),
          name: String(row.name),
          agentSessionId: String(row.agent_session_id),
          title: String(row.title),
          harness: String(row.harness) as RemoteProvider,
          model: row.model == null ? undefined : String(row.model),
          status: "closed",
          outcome:
            row.outcome == null
              ? undefined
              : (String(row.outcome) as "completed" | "failed" | "stopped"),
          checkout: row.checkout == null ? undefined : String(row.checkout),
          branch: row.branch == null ? undefined : String(row.branch),
          createdAt: Number(row.created_at) || 0,
          updatedAt: Number(row.closed_at) || 0,
        }),
      );
    return [...activeTableClosed, ...archivedClosed].sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
  }

  orchestrationReceipt(
    leadSessionId: string,
    requestId: string,
    fingerprint: string,
  ): unknown | undefined {
    const row = this.db
      .prepare(
        "SELECT fingerprint, response FROM orchestration_receipts WHERE lead_session_id=? AND request_id=?",
      )
      .get(leadSessionId, requestId);
    if (!row) return undefined;
    if (String(row.fingerprint) !== fingerprint)
      throw new Error("Request ID was already used with different input");
    return JSON.parse(String(row.response));
  }

  recordOrchestrationReceipt(
    leadSessionId: string,
    requestId: string,
    fingerprint: string,
    response: unknown,
  ): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO orchestration_receipts (lead_session_id, request_id, fingerprint, response, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        leadSessionId,
        requestId,
        fingerprint,
        JSON.stringify(response),
        Date.now(),
      );
  }

  /** Where a paired phone is notified, and the categories it turned off;
   *  no token forgets it. Revoking the device forgets it too. */
  setPhonePush(deviceId: string, token: string | null, disabled: string[]): void {
    if (token === null) {
      this.db.prepare("DELETE FROM phone_push WHERE device_id=?").run(deviceId);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO phone_push VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET token=excluded.token, disabled=excluded.disabled",
      )
      .run(deviceId, token, JSON.stringify(disabled));
  }

  phonePushTargets(): { deviceId: string; token: string; disabled: string[] }[] {
    return this.db
      .prepare("SELECT device_id, token, disabled FROM phone_push")
      .all()
      .map((row) => ({
        deviceId: String(row.device_id),
        token: String(row.token),
        disabled: JSON.parse(String(row.disabled)) as string[],
      }));
  }

  /** Expo says the app is gone from the phone holding `token`. */
  forgetPushToken(token: string): void {
    this.db.prepare("DELETE FROM phone_push WHERE token=?").run(token);
  }

  /** A one-use phone pairing code, by its hash, until `expires` (ms). Kept
   *  here so the CLI can make one beside the running host. */
  addPhoneInvite(hash: string, expires: number, limit: number): void {
    this.transaction(() => {
      this.db
        .prepare("DELETE FROM phone_invites WHERE expires<? AND paired IS NULL")
        .run(Date.now());
      // Used codes are kept a day, for the desktop to see who paired.
      this.db
        .prepare("DELETE FROM phone_invites WHERE expires<?")
        .run(Date.now() - 24 * 60 * 60_000);
      this.db
        .prepare(
          "DELETE FROM phone_invites WHERE hash IN (SELECT hash FROM phone_invites WHERE paired IS NULL ORDER BY expires DESC LIMIT -1 OFFSET ?)",
        )
        .run(limit - 1);
      this.db.prepare("INSERT INTO phone_invites VALUES (?, ?, NULL)").run(hash, expires);
    });
  }

  phoneInvite(hash: string): { expires: number; paired: string | null } | undefined {
    const row = this.db
      .prepare("SELECT expires, paired FROM phone_invites WHERE hash=?")
      .get(hash);
    return row
      ? { expires: Number(row.expires), paired: row.paired == null ? null : String(row.paired) }
      : undefined;
  }

  /** Uses a code once: true when it was valid and unused. */
  usePhoneInvite(hash: string, name: string): boolean {
    return (
      Number(
        this.db
          .prepare(
            "UPDATE phone_invites SET paired=? WHERE hash=? AND paired IS NULL AND expires>?",
          )
          .run(name, hash, Date.now()).changes,
      ) > 0
    );
  }

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

function toAgentRecord(row: Record<string, unknown>): OrchestrationAgentRecord {
  return {
    leadSessionId: String(row.lead_session_id),
    name: String(row.name),
    agentSessionId: String(row.agent_session_id),
    title: String(row.title),
    harness: String(row.harness) as RemoteProvider,
    model: row.model == null ? undefined : String(row.model),
    status: String(row.status),
    outcome:
      row.outcome == null
        ? undefined
        : (String(row.outcome) as "completed" | "failed" | "stopped"),
    checkout: row.checkout == null ? undefined : String(row.checkout),
    branch: row.branch == null ? undefined : String(row.branch),
    ...(Number(row.read_only) ? { readOnly: true } : {}),
    ...(row.queue == null ? {} : { queue: String(row.queue) }),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export function summary(value: HostSession): HostSessionSummary {
  return {
    projectId: value.projectId,
    revision: value.revision,
    runId: value.runId,
    status: value.status,
    updatedAt: value.updatedAt,
    id: value.session.id,
    cwd: value.session.cwd,
    title: value.session.title,
    harness: value.session.harness as RemoteProvider,
    model: value.session.model,
    runtimeMode: value.session.runtimeMode,
    providerSessionId: value.session.providerSessionId ?? null,
    createdAt: value.createdAt ?? value.updatedAt,
    archived: value.archived,
    pinned: value.pinned,
    ...(value.agentOf ? { agentOf: value.agentOf } : {}),
    ...(value.orchestrator ? { orchestrator: true } : {}),
    linkedWorkItem: value.session.linkedWorkItem,
    linkedWorkItems: value.session.linkedWorkItems,
    needsInput: sessionNeedsInput(value.session),
    draft: value.session.blocks.some((block) => block.role === "user" && block.draft),
  };
}

/** Unchanged blocks keep their previous stamp. Identity is the fast path;
 * values re-read from disk fall back to a structural comparison. */
export function blockRevisions(
  previous: HostSession | undefined,
  next: HostSession,
): Record<string, number> {
  const before = new Map(
    previous?.session.blocks.map((block) => [block.id, block]),
  );
  const revisions: Record<string, number> = {};
  for (const block of next.session.blocks) {
    const old = before.get(block.id);
    const stamp = previous?.blockRevisions?.[block.id];
    revisions[block.id] =
      old &&
      stamp !== undefined &&
      (old === block || JSON.stringify(old) === JSON.stringify(block))
        ? stamp
        : next.revision;
  }
  return revisions;
}
