import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SessionRecord {
  id: string;
  title: string;
  driver: string;
  provider: string;
  model: string;
  thinkingLevel: string;
  sandboxId: string;
  status: "active" | "deleted";
  createdAt: string;
  updatedAt: string;
}

export interface AuditLogRecord {
  id?: number;
  sessionId: string;
  eventType:
    | "tool_call"
    | "exec"
    | "file_write"
    | "file_delete"
    | "snapshot"
    | "scenario"
    | "approval"
    | "schedule"
    | "memory";
  toolName: string;
  summary: string;
  status: "ok" | "error";
  durationMs: number;
  createdAt: string;
}

export interface ScheduledTaskRecord {
  id: string;
  name: string;
  sessionId: string | null;
  prompt: string;
  intervalSeconds: number;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: "idle" | "ok" | "error";
  lastError: string | null;
  createdAt: string;
}

export interface UsageRecordInput {
  sessionId: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  createdAt?: string;
}

export interface SessionUsageSummary {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface GlobalMetrics {
  sessionsTotal: number;
  sessionsActive: number;
  auditEventsTotal: number;
  auditErrorsTotal: number;
  turnsTotal: number;
  inputTokensTotal: number;
  outputTokensTotal: number;
  cacheReadTokensTotal: number;
  costUsdTotal: number;
}

/**
 * Lightweight SQLite persistence layer using Node.js built-in `node:sqlite`.
 * Stores session metadata, tool/sandbox audit trails, and LLM token/cost accounting.
 * Designed with clean relational tables that map 1:1 to Amazon RDS (PostgreSQL) in cloud deployments.
 */
export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        driver TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking_level TEXT NOT NULL,
        sandbox_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_session_time
        ON audit_logs (session_id, id DESC);

      CREATE TABLE IF NOT EXISTS usage_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_session
        ON usage_records (session_id);

      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        session_id TEXT,
        prompt TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'idle',
        last_error TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  upsertSession(record: SessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, driver, provider, model, thinking_level, sandbox_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           provider = excluded.provider,
           model = excluded.model,
           thinking_level = excluded.thinking_level,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.title,
        record.driver,
        record.provider,
        record.model,
        record.thinkingLevel,
        record.sandboxId,
        record.status,
        record.createdAt,
        record.updatedAt,
      );
  }

  markSessionDeleted(sessionId: string): void {
    this.db
      .prepare("UPDATE sessions SET status = 'deleted', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), sessionId);
  }

  recordAudit(entry: Omit<AuditLogRecord, "id" | "createdAt"> & { createdAt?: string }): void {
    const createdAt = entry.createdAt || new Date().toISOString();
    const summary = entry.summary.length > 300 ? `${entry.summary.slice(0, 297)}...` : entry.summary;
    this.db
      .prepare(
        `INSERT INTO audit_logs (session_id, event_type, tool_name, summary, status, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.sessionId,
        entry.eventType,
        entry.toolName,
        summary,
        entry.status,
        Math.max(0, Math.round(entry.durationMs || 0)),
        createdAt,
      );
  }

  listAuditLogs(sessionId: string, limit = 50): AuditLogRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, session_id, event_type, tool_name, summary, status, duration_ms, created_at
         FROM audit_logs
         WHERE session_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(sessionId, Math.max(1, Math.min(limit, 200))) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      sessionId: String(r.session_id),
      eventType: String(r.event_type) as AuditLogRecord["eventType"],
      toolName: String(r.tool_name),
      summary: String(r.summary),
      status: String(r.status) as "ok" | "error",
      durationMs: Number(r.duration_ms),
      createdAt: String(r.created_at),
    }));
  }

  recordUsage(input: UsageRecordInput): void {
    this.db
      .prepare(
        `INSERT INTO usage_records (session_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sessionId,
        input.provider,
        input.model,
        Math.max(0, Math.round(input.inputTokens || 0)),
        Math.max(0, Math.round(input.outputTokens || 0)),
        Math.max(0, Math.round(input.cacheReadTokens || 0)),
        Number(input.costUsd || 0),
        input.createdAt || new Date().toISOString(),
      );
  }

  getSessionUsage(sessionId: string): SessionUsageSummary {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_records
         WHERE session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;

    const inputTokens = Number(row?.input_tokens || 0);
    const outputTokens = Number(row?.output_tokens || 0);
    const cacheReadTokens = Number(row?.cache_read_tokens || 0);
    return {
      turns: Number(row?.turns || 0),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd: Number(Number(row?.cost_usd || 0).toFixed(6)),
    };
  }

  getGlobalMetrics(): GlobalMetrics {
    const sess = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active
         FROM sessions`,
      )
      .get() as Record<string, unknown>;

    const audit = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS errors
         FROM audit_logs`,
      )
      .get() as Record<string, unknown>;

    const usage = this.db
      .prepare(
        `SELECT
           COUNT(*) AS turns,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cost_usd), 0) AS cost_usd
         FROM usage_records`,
      )
      .get() as Record<string, unknown>;

    return {
      sessionsTotal: Number(sess?.total || 0),
      sessionsActive: Number(sess?.active || 0),
      auditEventsTotal: Number(audit?.total || 0),
      auditErrorsTotal: Number(audit?.errors || 0),
      turnsTotal: Number(usage?.turns || 0),
      inputTokensTotal: Number(usage?.input_tokens || 0),
      outputTokensTotal: Number(usage?.output_tokens || 0),
      cacheReadTokensTotal: Number(usage?.cache_read_tokens || 0),
      costUsdTotal: Number(Number(usage?.cost_usd || 0).toFixed(6)),
    };
  }

  insertScheduledTask(task: ScheduledTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO scheduled_tasks (id, name, session_id, prompt, interval_seconds, enabled, last_run_at, last_status, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.id,
        task.name,
        task.sessionId,
        task.prompt,
        task.intervalSeconds,
        task.enabled ? 1 : 0,
        task.lastRunAt,
        task.lastStatus,
        task.lastError,
        task.createdAt,
      );
  }

  private mapTaskRow(r: Record<string, unknown>): ScheduledTaskRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      sessionId: r.session_id ? String(r.session_id) : null,
      prompt: String(r.prompt),
      intervalSeconds: Number(r.interval_seconds),
      enabled: Number(r.enabled) === 1,
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastStatus: String(r.last_status || "idle") as ScheduledTaskRecord["lastStatus"],
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at),
    };
  }

  listScheduledTasks(): ScheduledTaskRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM scheduled_tasks ORDER BY created_at DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskRow(r));
  }

  getScheduledTask(id: string): ScheduledTaskRecord | undefined {
    const row = this.db.prepare("SELECT * FROM scheduled_tasks WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTaskRow(row) : undefined;
  }

  updateScheduledTaskEnabled(id: string, enabled: boolean): void {
    this.db.prepare("UPDATE scheduled_tasks SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  updateScheduledTaskSession(id: string, sessionId: string): void {
    this.db.prepare("UPDATE scheduled_tasks SET session_id = ? WHERE id = ?").run(sessionId, id);
  }

  updateScheduledTaskRun(
    id: string,
    lastRunAt: string,
    lastStatus: "ok" | "error",
    lastError: string | null,
  ): void {
    this.db
      .prepare("UPDATE scheduled_tasks SET last_run_at = ?, last_status = ?, last_error = ? WHERE id = ?")
      .run(lastRunAt, lastStatus, lastError, id);
  }

  deleteScheduledTask(id: string): boolean {
    const res = this.db.prepare("DELETE FROM scheduled_tasks WHERE id = ?").run(id);
    return Number(res.changes || 0) > 0;
  }

  close(): void {
    this.db.close();
  }
}
