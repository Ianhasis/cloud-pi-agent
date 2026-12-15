import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import type { AppConfig } from "../config.js";
import { LocalSandboxInstance } from "./local-driver.js";
import type {
  SandboxDriver,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxFileEntry,
  SandboxInfo,
  SandboxInstance,
  SandboxStatResult,
} from "./types.js";

const MAX_OUTPUT_BYTES = 256 * 1024;

function runDockerCli(
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; onData?: (chunk: string) => void } = {},
): Promise<SandboxExecResult> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, {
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

    const append = (target: "stdout" | "stderr", chunk: Buffer) => {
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

    child.stdout?.on("data", (d: Buffer) => append("stdout", d));
    child.stderr?.on("data", (d: Buffer) => append("stderr", d));

    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, options.timeoutMs)
      : undefined;

    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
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

/**
 * Docker container sandbox:
 * - Mounts a dedicated host directory to /workspace inside a hardened container.
 * - File operations use the path-jailed host mount for speed and safety.
 * - All shell commands run inside the isolated Docker container via `docker exec`.
 */
export class DockerSandboxInstance implements SandboxInstance {
  readonly id: string;
  readonly sessionId: string;
  readonly driver = "docker" as const;
  readonly workspaceRoot = "/workspace";
  readonly createdAt: string;

  private readonly containerName: string;
  private readonly hostBridge: LocalSandboxInstance;
  private readonly config: AppConfig;
  private started = false;

  constructor(sessionId: string, hostWorkspaceDir: string, config: AppConfig) {
    const suffix = crypto.randomBytes(4).toString("hex");
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
    this.id = `docker-${suffix}`;
    this.containerName = `cloud-pi-${safeSession}-${suffix}`.toLowerCase();
    this.sessionId = sessionId;
    this.createdAt = new Date().toISOString();
    this.config = config;
    this.hostBridge = new LocalSandboxInstance(sessionId, hostWorkspaceDir, config.sandboxCmdTimeoutMs);
  }

  async start(): Promise<void> {
    if (this.started) return;
    await fs.mkdir(this.hostBridge.workspaceRoot, { recursive: true });

    const args = [
      "run",
      "-d",
      "--rm",
      "--name",
      this.containerName,
      "--memory",
      this.config.docker.memoryLimit,
      "--cpus",
      this.config.docker.cpuLimit,
      "--pids-limit",
      String(this.config.docker.pidsLimit),
      "--network",
      this.config.docker.networkMode,
      "--cap-drop=ALL",
      "--security-opt",
      "no-new-privileges",
      "-w",
      "/workspace",
      "-v",
      `${this.hostBridge.workspaceRoot}:/workspace`,
      this.config.docker.image,
      "sleep",
      "infinity",
    ];

    const res = await runDockerCli(args, { timeoutMs: 30000 });
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to start Docker sandbox container (${this.config.docker.image}): ${res.stderr || res.stdout}`,
      );
    }
    this.started = true;
  }

  readFile(relPath: string): Promise<string> {
    return this.hostBridge.readFile(relPath);
  }

  readFileBuffer(relPath: string): Promise<Buffer> {
    return this.hostBridge.readFileBuffer(relPath);
  }

  writeFile(relPath: string, content: string): Promise<void> {
    return this.hostBridge.writeFile(relPath, content);
  }

  deletePath(relPath: string): Promise<void> {
    return this.hostBridge.deletePath(relPath);
  }

  listDir(relPath?: string): Promise<SandboxFileEntry[]> {
    return this.hostBridge.listDir(relPath);
  }

  stat(relPath: string): Promise<SandboxStatResult> {
    return this.hostBridge.stat(relPath);
  }

  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    if (!this.started) {
      await this.start();
    }

    let containerCwd = "/workspace";
    if (options.cwd && options.cwd !== "." && options.cwd !== "/workspace") {
      // Validate relative cwd via hostBridge path jail first
      const resolvedHost = await this.hostBridge.resolveSafePath(options.cwd);
      const rel = path.relative(this.hostBridge.workspaceRoot, resolvedHost).replace(/\\/g, "/");
      containerCwd = rel ? `/workspace/${rel}` : "/workspace";
    }

    const args = ["exec", "-w", containerCwd];
    if (options.env) {
      for (const [k, v] of Object.entries(options.env)) {
        args.push("-e", `${k}=${v}`);
      }
    }
    args.push(this.containerName, "/bin/bash", "-lc", command);

    return runDockerCli(args, {
      timeoutMs: options.timeoutMs ?? this.config.sandboxCmdTimeoutMs,
      signal: options.signal,
      onData: options.onData,
    });
  }

  async destroy(options?: { removeFiles?: boolean }): Promise<void> {
    if (this.started) {
      try {
        await runDockerCli(["rm", "-f", this.containerName], { timeoutMs: 15000 });
      } catch {
        // Ignore if already removed
      }
      this.started = false;
    }
    await this.hostBridge.destroy(options);
  }

  getInfo(): SandboxInfo {
    return {
      id: this.id,
      sessionId: this.sessionId,
      driver: this.driver,
      workspaceRoot: this.workspaceRoot,
      os: "linux",
      shell: "/bin/bash",
      createdAt: this.createdAt,
      metadata: {
        containerName: this.containerName,
        image: this.config.docker.image,
        memoryLimit: this.config.docker.memoryLimit,
        cpuLimit: this.config.docker.cpuLimit,
        networkMode: this.config.docker.networkMode,
      },
    };
  }
}

export class DockerSandboxDriver implements SandboxDriver {
  readonly type = "docker" as const;

  constructor(private readonly config: AppConfig) {}

  async create(sessionId: string): Promise<SandboxInstance> {
    const safeSessionDir = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const hostWorkspace = path.join(this.config.sandboxesDir, safeSessionDir);
    const instance = new DockerSandboxInstance(sessionId, hostWorkspace, this.config);
    await instance.start();
    return instance;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const res = await runDockerCli(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 5000 });
      if (res.exitCode === 0) {
        return {
          ok: true,
          details: `Docker Engine ${res.stdout.trim()} ready (image: ${this.config.docker.image})`,
        };
      }
      return {
        ok: false,
        details: `Docker daemon unavailable: ${res.stderr.trim() || res.stdout.trim()}`,
      };
    } catch (err) {
      return {
        ok: false,
        details: `Docker CLI not found or not running: ${(err as Error).message}`,
      };
    }
  }
}
