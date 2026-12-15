import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type EditOperations,
  type LsOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { SandboxInstance } from "../sandbox/types.js";
import type { AppDatabase } from "../storage/database.js";
import type { MemoryStore } from "../storage/memory-store.js";
import { assessCommandRisk, type ApprovalManager } from "./approval-manager.js";

export interface SandboxToolsContext {
  sessionId?: string;
  approvalManager?: ApprovalManager;
  requireApproval?: boolean;
  memoryStore?: MemoryStore;
  db?: AppDatabase;
}

/**
 * Convert an absolute path passed by Pi's tool wrappers back into a sandbox-relative POSIX path,
 * enforcing that the path does not escape the sandbox root.
 */
function toSandboxRelPath(sandbox: SandboxInstance, inputPath: string): string {
  const root = sandbox.workspaceRoot;
  const trimmed = (inputPath || ".").trim();

  if (!trimmed || trimmed === "." || trimmed === root) {
    return ".";
  }

  // Handle POSIX virtual roots such as "/workspace" for docker/cloud sandboxes
  if (root.startsWith("/")) {
    const posixNorm = path.posix.normalize(trimmed.replace(/\\/g, "/"));
    if (posixNorm === root || posixNorm === `${root}/`) {
      return ".";
    }
    if (posixNorm.startsWith(`${root}/`)) {
      return posixNorm.slice(root.length + 1) || ".";
    }
    if (!posixNorm.startsWith("/")) {
      const joined = path.posix.normalize(path.posix.join(root, posixNorm));
      if (joined === root || joined.startsWith(`${root}/`)) {
        return joined.slice(root.length).replace(/^\/+/, "") || ".";
      }
    }
    throw new Error(`Access denied: path "${inputPath}" is outside sandbox workspace "${root}".`);
  }

  // Handle local OS paths (Windows or POSIX host paths)
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Access denied: path "${inputPath}" is outside sandbox workspace.`);
  }
  return rel ? rel.replace(/\\/g, "/") : ".";
}

/**
 * Build Pi's official coding tools (`read`, `write`, `edit`, `bash`, `ls`) backed by a pluggable SandboxInstance.
 * This ensures every file mutation and shell command executes inside the configured local, Docker, or cloud sandbox.
 */
export function createSandboxTools(
  sandbox: SandboxInstance,
  ctx: SandboxToolsContext = {},
): ToolDefinition<any, any, any>[] {
  const cwd = sandbox.workspaceRoot;

  const readOps: ReadOperations = {
    async readFile(absolutePath: string): Promise<Buffer> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      return sandbox.readFileBuffer(rel);
    },
    async access(absolutePath: string): Promise<void> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      const st = await sandbox.stat(rel);
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, open '${rel}'`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      if (st.type === "directory") {
        const err = new Error(`EISDIR: illegal operation on a directory, read '${rel}'`) as NodeJS.ErrnoException;
        err.code = "EISDIR";
        throw err;
      }
    },
  };

  const writeOps: WriteOperations = {
    async writeFile(absolutePath: string, content: string): Promise<void> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      await sandbox.writeFile(rel, content);
    },
    async mkdir(dir: string): Promise<void> {
      // Validate path is inside sandbox; writeFile creates parent dirs automatically
      toSandboxRelPath(sandbox, dir);
    },
  };

  const editOps: EditOperations = {
    async readFile(absolutePath: string): Promise<Buffer> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      return sandbox.readFileBuffer(rel);
    },
    async writeFile(absolutePath: string, content: string): Promise<void> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      await sandbox.writeFile(rel, content);
    },
    async access(absolutePath: string): Promise<void> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      const st = await sandbox.stat(rel);
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, open '${rel}'`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
    },
  };

  const lsOps: LsOperations = {
    async exists(absolutePath: string): Promise<boolean> {
      try {
        const rel = toSandboxRelPath(sandbox, absolutePath);
        const st = await sandbox.stat(rel);
        return st.exists;
      } catch {
        return false;
      }
    },
    async stat(absolutePath: string) {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      const st = await sandbox.stat(rel);
      if (!st.exists) {
        const err = new Error(`ENOENT: no such file or directory, stat '${rel}'`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return {
        isDirectory: () => st.type === "directory",
      };
    },
    async readdir(absolutePath: string): Promise<string[]> {
      const rel = toSandboxRelPath(sandbox, absolutePath);
      const entries = await sandbox.listDir(rel);
      return entries.map((e) => e.name);
    },
  };

  const bashOps: BashOperations = {
    async exec(command, execCwd, options) {
      if (ctx.requireApproval && ctx.approvalManager) {
        const risk = assessCommandRisk(command);
        if (risk.highRisk) {
          const started = Date.now();
          const decision = await ctx.approvalManager.requestApproval({
            sessionId: ctx.sessionId || sandbox.sessionId,
            toolName: "bash",
            command,
            reason: risk.reason || "High-risk command requires human approval",
            signal: options.signal,
          });
          ctx.db?.recordAudit({
            sessionId: ctx.sessionId || sandbox.sessionId,
            eventType: "approval",
            toolName: "bash.approval",
            summary: `[${decision.approved ? "APPROVED" : `DENIED:${decision.resolvedBy}`}] ${command}`,
            status: decision.approved ? "ok" : "error",
            durationMs: Date.now() - started,
          });
          if (!decision.approved) {
            throw new Error(
              `Command blocked by human-in-the-loop approval (${decision.resolvedBy}): ${risk.reason}`,
            );
          }
        }
      }

      const relCwd = toSandboxRelPath(sandbox, execCwd || cwd);
      const timeoutMs = options.timeout !== undefined ? Math.max(1000, options.timeout * 1000) : undefined;

      const result = await sandbox.exec(command, {
        cwd: relCwd,
        timeoutMs,
        signal: options.signal,
        onData: (chunk) => {
          options.onData(Buffer.from(chunk, "utf8"));
        },
      });

      if (result.aborted) {
        throw new Error("aborted");
      }
      if (result.timedOut) {
        throw new Error(`timeout:${options.timeout ?? Math.round((timeoutMs ?? 60000) / 1000)}`);
      }
      return { exitCode: result.exitCode };
    },
  };

  const tools: ToolDefinition<any, any, any>[] = [
    createReadToolDefinition(cwd, { operations: readOps }),
    createWriteToolDefinition(cwd, { operations: writeOps }),
    createEditToolDefinition(cwd, { operations: editOps }),
    createLsToolDefinition(cwd, { operations: lsOps }),
    createBashToolDefinition(cwd, {
      operations: bashOps,
      exposeSessionEnvironment: false,
    }),
  ];

  if (ctx.memoryStore) {
    const store = ctx.memoryStore;
    const memoryTool: ToolDefinition<any, any, any> = {
      name: "memory_update",
      label: "Long-Term Memory (MEMORY.md)",
      description:
        "Read or update cross-session persistent long-term memory stored in MEMORY.md (user preferences, recurring facts, environment notes).",
      promptSnippet: "Read or update cross-session MEMORY.md",
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["read", "append", "replace"],
            description: "Operation on MEMORY.md: read, append a new bullet note, or replace full content.",
          },
          content: {
            type: "string",
            description: "Note text to append or full Markdown content for replace.",
          },
        },
        required: ["action"],
      },
      async execute(_toolCallId, params: { action: "read" | "append" | "replace"; content?: string }) {
        if (params.action === "read") {
          const text = await store.read();
          return { content: [{ type: "text", text }], details: undefined };
        }
        if (params.action === "append") {
          const updated = await store.append(params.content || "");
          ctx.db?.recordAudit({
            sessionId: ctx.sessionId || sandbox.sessionId,
            eventType: "memory",
            toolName: "memory_update.append",
            summary: (params.content || "").slice(0, 120),
            status: "ok",
            durationMs: 0,
          });
          return {
            content: [{ type: "text", text: `Appended to MEMORY.md.\n\n${updated}` }],
            details: undefined,
          };
        }
        await store.write(params.content || "");
        ctx.db?.recordAudit({
          sessionId: ctx.sessionId || sandbox.sessionId,
          eventType: "memory",
          toolName: "memory_update.replace",
          summary: `Replaced MEMORY.md (${(params.content || "").length} chars)`,
          status: "ok",
          durationMs: 0,
        });
        return { content: [{ type: "text", text: "Updated MEMORY.md successfully." }], details: undefined };
      },
    };
    tools.push(memoryTool);
  }

  return tools;
}
