import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { AppConfig } from "../config.js";
import {
  buildSafeEnv,
  toPosixRelPath,
  type SandboxDriver,
  type SandboxExecOptions,
  type SandboxExecResult,
  type SandboxFileEntry,
  type SandboxInfo,
  type SandboxInstance,
  type SandboxStatResult,
} from "./types.js";

const MAX_OUTPUT_BYTES = 256 * 1024;

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      // ignore
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

export class LocalSandboxInstance implements SandboxInstance {
  readonly id: string;
  readonly sessionId: string;
  readonly driver = "local" as const;
  readonly workspaceRoot: string;
  readonly createdAt: string;

  private readonly defaultTimeoutMs: number;
  private readonly shellOverride?: string;
  private realWorkspaceRoot?: string;

  constructor(
    sessionId: string,
    workspaceRoot: string,
    defaultTimeoutMs: number,
    shellOverride?: string,
  ) {
    this.id = `local-${crypto.randomBytes(4).toString("hex")}`;
    this.sessionId = sessionId;
    this.workspaceRoot = path.resolve(workspaceRoot);
    this.createdAt = new Date().toISOString();
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.shellOverride = shellOverride;
  }

  private async getRealRoot(): Promise<string> {
    if (!this.realWorkspaceRoot) {
      await fs.mkdir(this.workspaceRoot, { recursive: true });
      this.realWorkspaceRoot = await fs.realpath(this.workspaceRoot);
    }
    return this.realWorkspaceRoot;
  }

  /**
   * Resolves a user/agent supplied path and guarantees it stays within workspaceRoot,
   * even across symlinks or mixed POSIX/Windows separators.
   */
  async resolveSafePath(inputPath = "."): Promise<string> {
    const realRoot = await this.getRealRoot();
    const trimmed = (inputPath || ".").trim();

    let candidate: string;
    if (trimmed === "" || trimmed === "." || trimmed === "/") {
      candidate = realRoot;
    } else if (trimmed === "/workspace" || trimmed.startsWith("/workspace/")) {
      const sub = trimmed.slice("/workspace".length).replace(/^\/+/, "");
      candidate = path.resolve(realRoot, sub || ".");
    } else if (path.isAbsolute(trimmed)) {
      const normalizedAbs = path.resolve(trimmed);
      if (!isInsideRoot(realRoot, normalizedAbs) && !isInsideRoot(this.workspaceRoot, normalizedAbs)) {
        throw new Error(`Access denied: path "${inputPath}" escapes sandbox workspace.`);
      }
      candidate = normalizedAbs;
    } else {
      candidate = path.resolve(realRoot, trimmed);
    }

    if (!isInsideRoot(realRoot, candidate) && !isInsideRoot(this.workspaceRoot, candidate)) {
      throw new Error(`Access denied: path "${inputPath}" escapes sandbox workspace.`);
    }

    // Verify existing ancestor realpath to prevent symlink escape
    let cursor = candidate;
    while (true) {
      try {
        const realCursor = await fs.realpath(cursor);
        if (!isInsideRoot(realRoot, realCursor)) {
          throw new Error(`Access denied: symlink target for "${inputPath}" escapes sandbox workspace.`);
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          const parent = path.dirname(cursor);
          if (parent === cursor) break;
          cursor = parent;
        } else {
          throw err;
        }
      }
    }

    return candidate;
  }

  async readFile(relPath: string): Promise<string> {
    const full = await this.resolveSafePath(relPath);
    return fs.readFile(full, "utf8");
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    const full = await this.resolveSafePath(relPath);
    return fs.readFile(full);
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    const full = await this.resolveSafePath(relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }

  async deletePath(relPath: string): Promise<void> {
    const realRoot = await this.getRealRoot();
    const full = await this.resolveSafePath(relPath);
    if (full === realRoot || full === this.workspaceRoot) {
      throw new Error("Refusing to delete the sandbox root directory.");
    }
    await fs.rm(full, { recursive: true, force: true });
  }

  async stat(relPath: string): Promise<SandboxStatResult> {
    const full = await this.resolveSafePath(relPath);
    try {
      const s = await fs.stat(full);
      return {
        exists: true,
        type: s.isDirectory() ? "directory" : "file",
        size: s.size,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { exists: false };
      }
      throw err;
    }
  }

  async listDir(relPath = "."): Promise<SandboxFileEntry[]> {
    const realRoot = await this.getRealRoot();
    const full = await this.resolveSafePath(relPath);
    const entries = await fs.readdir(full, { withFileTypes: true });
    const results: SandboxFileEntry[] = [];

    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules") {
        // Still show them at top level as directories, just don't fail
      }
      const entryFull = path.join(full, entry.name);
      try {
        const s = await fs.stat(entryFull);
        const rel = toPosixRelPath(path.relative(realRoot, entryFull));
        results.push({
          name: entry.name,
          path: rel,
          type: s.isDirectory() ? "directory" : "file",
          size: s.isDirectory() ? 0 : s.size,
          modifiedAt: s.mtime.toISOString(),
        });
      } catch {
        // Skip broken symlinks
      }
    }

    return results.sort((a, b) => {
      if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }

  private getShellCommand(command: string): { file: string; args: string[]; label: string } {
    if (this.shellOverride) {
      return { file: this.shellOverride, args: ["-c", command], label: this.shellOverride };
    }
    if (process.platform === "win32") {
      return {
        file: "powershell.exe",
        args: ["-NoProfile", "-NonInteractive", "-Command", command],
        label: "powershell.exe",
      };
    }
    return {
      file: "/bin/bash",
      args: ["-lc", command],
      label: "/bin/bash",
    };
  }

  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    const start = Date.now();
    const cwd = await this.resolveSafePath(options.cwd || ".");
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const { file, args } = this.getShellCommand(command);

    const env = buildSafeEnv({
      SANDBOX_WORKSPACE: this.workspaceRoot,
      ...options.env,
    });

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(file, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let combined = "";
      let totalBytes = 0;
      let truncated = false;
      let timedOut = false;
      let aborted = false;

      const appendChunk = (target: "stdout" | "stderr", chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (totalBytes + chunk.length <= MAX_OUTPUT_BYTES) {
          totalBytes += chunk.length;
          if (target === "stdout") stdout += text;
          else stderr += text;
          combined += text;
          options.onData?.(text);
        } else if (!truncated) {
          truncated = true;
          const notice = "\n... [output truncated at 256KB] ...\n";
          combined += notice;
          options.onData?.(notice);
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
      }, timeoutMs);

      const onAbort = () => {
        aborted = true;
        killProcessTree(child.pid);
      };

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.on("error", (err) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({
          stdout,
          stderr,
          combined,
          exitCode: code,
          timedOut,
          aborted,
          durationMs: Date.now() - start,
        });
      });
    });
  }

  async destroy(options?: { removeFiles?: boolean }): Promise<void> {
    if (options?.removeFiles) {
      await fs.rm(this.workspaceRoot, { recursive: true, force: true });
    }
  }

  getInfo(): SandboxInfo {
    const shell = this.shellOverride || (process.platform === "win32" ? "powershell.exe" : "/bin/bash");
    return {
      id: this.id,
      sessionId: this.sessionId,
      driver: this.driver,
      workspaceRoot: this.workspaceRoot,
      os: process.platform,
      shell,
      createdAt: this.createdAt,
      metadata: {
        isolation: "workspace-path-jail + scrubbed-env",
      },
    };
  }
}

export class LocalSandboxDriver implements SandboxDriver {
  readonly type = "local" as const;

  constructor(private readonly config: AppConfig) {}

  async create(sessionId: string): Promise<SandboxInstance> {
    const safeSessionDir = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const workspaceRoot = path.join(this.config.sandboxesDir, safeSessionDir);
    await fs.mkdir(workspaceRoot, { recursive: true });
    return new LocalSandboxInstance(
      sessionId,
      workspaceRoot,
      this.config.sandboxCmdTimeoutMs,
      this.config.sandboxShell,
    );
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    await fs.mkdir(this.config.sandboxesDir, { recursive: true });
    return {
      ok: true,
      details: `Local workspace jail ready at ${this.config.sandboxesDir}`,
    };
  }
}
