import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AppConfig, SandboxDriverType, ThinkingLevel } from "../config.js";
import type { SandboxManager } from "../sandbox/manager.js";
import type { SandboxInfo, SandboxInstance } from "../sandbox/types.js";
import type { AppDatabase, SessionUsageSummary } from "../storage/database.js";
import type { MemoryStore } from "../storage/memory-store.js";
import type { ApprovalManager } from "./approval-manager.js";
import { createSandboxTools } from "./tools.js";
import { resolveModelOrFallback } from "./models.js";

export interface NormalizedUiEvent {
  type:
    | "agent_start"
    | "agent_end"
    | "thinking_delta"
    | "text_delta"
    | "tool_start"
    | "tool_update"
    | "tool_end"
    | "error";
  delta?: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  output?: string;
  isError?: boolean;
  message?: string;
}

export interface SerializedToolCall {
  id: string;
  name: string;
  args: unknown;
  output?: string;
  isError?: boolean;
}

export interface SerializedMessage {
  role: "user" | "assistant";
  text: string;
  thinking?: string;
  tools?: SerializedToolCall[];
  timestamp?: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  provider: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  isStreaming: boolean;
  sandbox: SandboxInfo;
}

export interface SessionDetail extends SessionSummary {
  messages: SerializedMessage[];
  usage: SessionUsageSummary;
}

export interface CreateSessionInput {
  title?: string;
  driver?: SandboxDriverType;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface UpdateSessionInput {
  title?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

type UiEventListener = (sessionId: string, event: NormalizedUiEvent) => void;

interface ManagedSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  sandbox: SandboxInstance;
  agentSession: AgentSession;
  unsubscribePi: () => void;
  sessionDir: string;
  toolArgsByCallId: Map<string, string>;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") return b.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function serializeMessages(messages: readonly AgentMessage[]): SerializedMessage[] {
  const result: SerializedMessage[] = [];
  const toolResultsById = new Map<string, { output: string; isError: boolean }>();

  for (const m of messages) {
    const rec = m as unknown as Record<string, unknown>;
    if (rec.role === "toolResult" && typeof rec.toolCallId === "string") {
      toolResultsById.set(rec.toolCallId, {
        output: extractTextFromContent(rec.content),
        isError: Boolean(rec.isError),
      });
    }
  }

  for (const m of messages) {
    const rec = m as unknown as Record<string, unknown>;
    const role = rec.role;
    const timestamp = typeof rec.timestamp === "number" ? rec.timestamp : undefined;

    if (role === "user") {
      result.push({
        role: "user",
        text: extractTextFromContent(rec.content),
        timestamp,
      });
    } else if (role === "assistant") {
      const content = Array.isArray(rec.content) ? rec.content : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const tools: SerializedToolCall[] = [];

      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          textParts.push(p.text);
        } else if (p.type === "thinking" && typeof p.thinking === "string") {
          thinkingParts.push(p.thinking);
        } else if (p.type === "toolCall" && typeof p.id === "string" && typeof p.name === "string") {
          const tr = toolResultsById.get(p.id);
          tools.push({
            id: p.id,
            name: p.name,
            args: p.arguments,
            output: tr?.output,
            isError: tr?.isError,
          });
        }
      }

      if (textParts.length || thinkingParts.length || tools.length) {
        result.push({
          role: "assistant",
          text: textParts.join("\n"),
          thinking: thinkingParts.length ? thinkingParts.join("\n") : undefined,
          tools: tools.length ? tools : undefined,
          timestamp,
        });
      }
    }
  }

  return result;
}

export class AgentSessionService {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly listeners = new Set<UiEventListener>();

  constructor(
    private readonly config: AppConfig,
    private readonly sandboxManager: SandboxManager,
    private readonly modelRuntime: ModelRuntime,
    private readonly db?: AppDatabase,
    private readonly memoryStore?: MemoryStore,
    private readonly approvalManager?: ApprovalManager,
  ) {}

  onEvent(listener: UiEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(sessionId: string, event: NormalizedUiEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(sessionId, event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private async buildSandboxSystemPrompt(sandbox: SandboxInstance): Promise<string> {
    const info = sandbox.getInfo();
    const lines = [
      "You are Cloud Pi Agent, a coding and automation agent operating inside an isolated sandbox workspace.",
      `Sandbox driver: ${info.driver}`,
      `Sandbox OS: ${info.os}`,
      `Sandbox shell: ${info.shell}`,
      `Workspace root: ${info.workspaceRoot}`,
      "",
      "Operating rules:",
      "- All file operations (read, write, edit, ls) and shell commands (bash) execute strictly inside this sandbox workspace.",
      "- Always use relative paths inside the workspace (e.g. `src/index.ts`, `README.md`) or paths under the workspace root.",
      "- Write shell commands compatible with the sandbox shell shown above.",
      "- High-risk shell commands may require explicit human approval before running.",
      "- Keep responses concise, accurate, and grounded in actual tool output.",
    ];

    if (this.memoryStore) {
      const memoryText = (await this.memoryStore.read()).trim();
      if (memoryText) {
        lines.push("", "---", "Cross-session Long-Term Memory (MEMORY.md):", memoryText);
      }
    }

    return lines.join("\n");
  }

  async createSession(input: CreateSessionInput = {}): Promise<SessionDetail> {
    const id = `sess-${crypto.randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    const title = (input.title || `Sandbox ${id.slice(-4)}`).trim();
    const driver = input.driver || this.config.sandboxDriver;

    const sandbox = await this.sandboxManager.createForSession(id, driver);
    const sessionDir = path.join(this.config.sessionsDir, id);
    await fs.mkdir(sessionDir, { recursive: true });

    const model = resolveModelOrFallback(this.modelRuntime, this.config, input.provider, input.model);
    const thinkingLevel = input.thinkingLevel || this.config.defaultThinkingLevel;

    try {
      const settingsManager = SettingsManager.inMemory({
        defaultProvider: model?.provider,
        defaultModel: model?.id,
        defaultThinkingLevel: thinkingLevel,
      });

      const sandboxPrompt = await this.buildSandboxSystemPrompt(sandbox);
      const resourceLoader = new DefaultResourceLoader({
        cwd: sandbox.workspaceRoot,
        agentDir: sessionDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        appendSystemPrompt: [sandboxPrompt],
      });
      await resourceLoader.reload();

      const sessionManager = SessionManager.create(sandbox.workspaceRoot, sessionDir);
      const sandboxTools = createSandboxTools(sandbox, {
        sessionId: id,
        approvalManager: this.approvalManager,
        requireApproval: this.config.requireApproval,
        memoryStore: this.memoryStore,
        db: this.db,
      });

      const { session } = await createAgentSession({
        cwd: sandbox.workspaceRoot,
        agentDir: sessionDir,
        modelRuntime: this.modelRuntime,
        model,
        thinkingLevel,
        noTools: "builtin",
        customTools: sandboxTools,
        resourceLoader,
        sessionManager,
        settingsManager,
      });

      const managed: ManagedSession = {
        id,
        title,
        createdAt: now,
        updatedAt: now,
        sandbox,
        agentSession: session,
        unsubscribePi: () => {},
        sessionDir,
        toolArgsByCallId: new Map(),
      };

      managed.unsubscribePi = session.subscribe((piEvent) => {
        managed.updatedAt = new Date().toISOString();
        this.forwardPiEvent(managed, piEvent);
      });

      this.sessions.set(id, managed);
      this.syncSessionRecord(managed, "active");
      return this.toDetail(managed);
    } catch (err) {
      await this.sandboxManager.destroy(id, { removeFiles: true }).catch(() => {});
      throw err;
    }
  }

  private syncSessionRecord(managed: ManagedSession, status: "active" | "deleted"): void {
    if (!this.db) return;
    const summary = this.toSummary(managed);
    this.db.upsertSession({
      id: summary.id,
      title: summary.title,
      driver: summary.sandbox.driver,
      provider: summary.provider,
      model: summary.model,
      thinkingLevel: summary.thinkingLevel,
      sandboxId: summary.sandbox.id,
      status,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    });
  }

  private summarizeToolArgs(args: unknown): string {
    if (!args) return "";
    if (typeof args === "string") return args;
    if (typeof args === "object") {
      const obj = args as Record<string, unknown>;
      if (typeof obj.command === "string") return obj.command;
      if (typeof obj.path === "string") return obj.path;
      try {
        return JSON.stringify(obj);
      } catch {
        return "";
      }
    }
    return String(args);
  }

  private forwardPiEvent(managed: ManagedSession, event: AgentSessionEvent): void {
    const sessionId = managed.id;
    switch (event.type) {
      case "agent_start":
        this.emit(sessionId, { type: "agent_start" });
        break;
      case "message_update": {
        const ame = event.assistantMessageEvent as Record<string, unknown> | undefined;
        if (!ame) break;
        if (ame.type === "text_delta" && typeof ame.delta === "string") {
          this.emit(sessionId, { type: "text_delta", delta: ame.delta });
        } else if (ame.type === "thinking_delta" && typeof ame.delta === "string") {
          this.emit(sessionId, { type: "thinking_delta", delta: ame.delta });
        } else if (ame.type === "error") {
          const errMsg =
            typeof (ame.error as Record<string, unknown> | undefined)?.errorMessage === "string"
              ? String((ame.error as Record<string, unknown>).errorMessage)
              : "Provider stream error";
          this.emit(sessionId, { type: "error", message: errMsg });
        }
        break;
      }
      case "message_end": {
        const msg = event.message as unknown as Record<string, unknown> | undefined;
        if (this.db && msg && msg.role === "assistant" && msg.usage && typeof msg.usage === "object") {
          const u = msg.usage as Record<string, unknown>;
          const cost = (u.cost as Record<string, unknown> | undefined)?.total;
          this.db.recordUsage({
            sessionId,
            provider: String(msg.provider || managed.agentSession.model?.provider || this.config.defaultProvider),
            model: String(msg.model || managed.agentSession.model?.id || this.config.defaultModel),
            inputTokens: Number(u.input || 0),
            outputTokens: Number(u.output || 0),
            cacheReadTokens: Number(u.cacheRead || 0),
            costUsd: Number(cost || 0),
          });
        }
        break;
      }
      case "tool_execution_start":
        managed.toolArgsByCallId.set(event.toolCallId, this.summarizeToolArgs(event.args));
        this.emit(sessionId, {
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      case "tool_execution_update":
        this.emit(sessionId, {
          type: "tool_update",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          output: extractTextFromContent(event.partialResult?.content),
        });
        break;
      case "tool_execution_end": {
        const summary = managed.toolArgsByCallId.get(event.toolCallId) || event.toolName;
        managed.toolArgsByCallId.delete(event.toolCallId);
        this.db?.recordAudit({
          sessionId,
          eventType: "tool_call",
          toolName: event.toolName,
          summary,
          status: event.isError ? "error" : "ok",
          durationMs: event.durationMs ?? 0,
        });
        this.emit(sessionId, {
          type: "tool_end",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          output: extractTextFromContent(event.result?.content),
          isError: Boolean(event.isError),
        });
        break;
      }
      case "agent_end": {
        // Check if last assistant message ended in error
        const last = event.messages[event.messages.length - 1] as unknown as Record<string, unknown> | undefined;
        if (last && last.role === "assistant" && last.stopReason === "error" && typeof last.errorMessage === "string") {
          this.emit(sessionId, { type: "error", message: last.errorMessage });
        }
        this.syncSessionRecord(managed, "active");
        this.emit(sessionId, { type: "agent_end" });
        break;
      }
      default:
        break;
    }
  }

  listSessions(): SessionSummary[] {
    return Array.from(this.sessions.values())
      .map((s) => this.toSummary(s))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getSession(id: string): SessionDetail | undefined {
    const s = this.sessions.get(id);
    return s ? this.toDetail(s) : undefined;
  }

  getSandbox(id: string): SandboxInstance | undefined {
    return this.sessions.get(id)?.sandbox;
  }

  async updateSession(id: string, input: UpdateSessionInput): Promise<SessionDetail> {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new Error(`Session not found: ${id}`);
    }

    if (input.title !== undefined && input.title.trim()) {
      managed.title = input.title.trim();
    }

    if (input.provider && input.model) {
      const target = this.modelRuntime.getModel(input.provider, input.model);
      if (!target) {
        throw new Error(`Unknown model: ${input.provider}/${input.model}`);
      }
      await managed.agentSession.setModel(target);
    }

    if (input.thinkingLevel) {
      managed.agentSession.setThinkingLevel(input.thinkingLevel);
    }

    managed.updatedAt = new Date().toISOString();
    this.syncSessionRecord(managed, "active");
    return this.toDetail(managed);
  }

  async prompt(id: string, text: string): Promise<void> {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new Error(`Session not found: ${id}`);
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("Prompt cannot be empty.");
    }

    if (managed.title.startsWith("Sandbox ")) {
      managed.title = trimmed.slice(0, 36);
    }
    managed.updatedAt = new Date().toISOString();
    this.syncSessionRecord(managed, "active");

    try {
      await managed.agentSession.prompt(trimmed, { expandPromptTemplates: false });
    } catch (err) {
      this.emit(id, { type: "error", message: (err as Error).message });
      this.emit(id, { type: "agent_end" });
      throw err;
    }
  }

  async abort(id: string): Promise<void> {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new Error(`Session not found: ${id}`);
    }
    await managed.agentSession.abort();
  }

  async deleteSession(id: string, options?: { removeFiles?: boolean }): Promise<boolean> {
    const managed = this.sessions.get(id);
    if (!managed) return false;

    this.sessions.delete(id);
    this.db?.markSessionDeleted(id);
    try {
      await managed.agentSession.abort();
    } catch {
      // ignore
    }
    managed.unsubscribePi();
    managed.agentSession.dispose();
    await this.sandboxManager.destroy(id, options);
    if (options?.removeFiles) {
      await fs.rm(managed.sessionDir, { recursive: true, force: true }).catch(() => {});
    }
    return true;
  }

  async shutdown(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    await Promise.allSettled(ids.map((id) => this.deleteSession(id, { removeFiles: false })));
    await this.sandboxManager.destroyAll();
  }

  private toSummary(managed: ManagedSession): SessionSummary {
    const m = managed.agentSession.model;
    return {
      id: managed.id,
      title: managed.title,
      createdAt: managed.createdAt,
      updatedAt: managed.updatedAt,
      provider: m?.provider || this.config.defaultProvider,
      model: m?.id || this.config.defaultModel,
      thinkingLevel: (managed.agentSession.thinkingLevel as ThinkingLevel) || "off",
      isStreaming: managed.agentSession.isStreaming,
      sandbox: managed.sandbox.getInfo(),
    };
  }

  private toDetail(managed: ManagedSession): SessionDetail {
    const usage: SessionUsageSummary = this.db
      ? this.db.getSessionUsage(managed.id)
      : { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0, costUsd: 0 };
    return {
      ...this.toSummary(managed),
      messages: serializeMessages(managed.agentSession.messages),
      usage,
    };
  }
}
