import crypto from "node:crypto";
import type { AgentSessionService } from "../agent/session-service.js";
import type { AppDatabase, ScheduledTaskRecord } from "../storage/database.js";

export interface CreateScheduledTaskInput {
  name: string;
  sessionId?: string;
  prompt: string;
  intervalSeconds: number;
  enabled?: boolean;
}

/**
 * Lightweight SQLite-backed background task scheduler.
 * Periodically executes prompts inside an isolated sandbox session so Cloud Pi Agent can act as a 24/7 personal daemon.
 */
export class TaskScheduler {
  private timer?: NodeJS.Timeout;
  private readonly runningIds = new Set<string>();

  constructor(
    private readonly db: AppDatabase,
    private readonly sessionService: AgentSessionService,
    private readonly pollIntervalMs = 10000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  listTasks(): ScheduledTaskRecord[] {
    return this.db.listScheduledTasks();
  }

  createTask(input: CreateScheduledTaskInput): ScheduledTaskRecord {
    const name = input.name.trim();
    const prompt = input.prompt.trim();
    if (!name) throw new Error("Task 'name' cannot be empty.");
    if (!prompt) throw new Error("Task 'prompt' cannot be empty.");
    const intervalSeconds = Math.max(30, Math.round(Number(input.intervalSeconds || 3600)));

    const record: ScheduledTaskRecord = {
      id: `task-${crypto.randomBytes(5).toString("hex")}`,
      name,
      sessionId: input.sessionId?.trim() || null,
      prompt,
      intervalSeconds,
      enabled: input.enabled !== false,
      lastRunAt: null,
      lastStatus: "idle",
      lastError: null,
      createdAt: new Date().toISOString(),
    };
    this.db.insertScheduledTask(record);
    return record;
  }

  setTaskEnabled(id: string, enabled: boolean): ScheduledTaskRecord | undefined {
    const existing = this.db.getScheduledTask(id);
    if (!existing) return undefined;
    this.db.updateScheduledTaskEnabled(id, enabled);
    return this.db.getScheduledTask(id);
  }

  deleteTask(id: string): boolean {
    return this.db.deleteScheduledTask(id);
  }

  async runTaskNow(id: string): Promise<ScheduledTaskRecord> {
    const task = this.db.getScheduledTask(id);
    if (!task) {
      throw new Error(`Scheduled task not found: ${id}`);
    }
    await this.executeTask(task);
    return this.db.getScheduledTask(id) || task;
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const tasks = this.db.listScheduledTasks();
    for (const task of tasks) {
      if (!task.enabled || this.runningIds.has(task.id)) continue;
      const lastMs = task.lastRunAt ? Date.parse(task.lastRunAt) : 0;
      if (now - lastMs >= task.intervalSeconds * 1000) {
        void this.executeTask(task);
      }
    }
  }

  private async executeTask(task: ScheduledTaskRecord): Promise<void> {
    if (this.runningIds.has(task.id)) return;
    this.runningIds.add(task.id);
    const startedAt = Date.now();
    const runTimestamp = new Date().toISOString();

    try {
      let sessionId = task.sessionId;
      if (!sessionId || !this.sessionService.getSession(sessionId)) {
        const created = await this.sessionService.createSession({
          title: `[定时] ${task.name}`,
        });
        sessionId = created.id;
        this.db.updateScheduledTaskSession(task.id, sessionId);
      }

      await this.sessionService.prompt(sessionId, task.prompt);
      this.db.updateScheduledTaskRun(task.id, runTimestamp, "ok", null);
      this.db.recordAudit({
        sessionId,
        eventType: "schedule",
        toolName: `scheduler.${task.id}`,
        summary: `${task.name}: ${task.prompt}`,
        status: "ok",
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      const msg = (err as Error).message;
      this.db.updateScheduledTaskRun(task.id, runTimestamp, "error", msg);
      if (task.sessionId) {
        this.db.recordAudit({
          sessionId: task.sessionId,
          eventType: "schedule",
          toolName: `scheduler.${task.id}`,
          summary: `${task.name} failed: ${msg}`,
          status: "error",
          durationMs: Date.now() - startedAt,
        });
      }
    } finally {
      this.runningIds.delete(task.id);
    }
  }
}
