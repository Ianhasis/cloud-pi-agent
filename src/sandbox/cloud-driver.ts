import type { AppConfig } from "../config.js";
import type {
  SandboxDriver,
  SandboxExecOptions,
  SandboxExecResult,
  SandboxFileEntry,
  SandboxInfo,
  SandboxInstance,
  SandboxStatResult,
} from "./types.js";

/**
 * Remote Cloud Sandbox HTTP Adapter.
 *
 * Designed to plug into any remote cloud sandbox provider or your own sandbox gateway:
 * - E2B (@e2b/code-interpreter): map create/readFile/writeFile/exec/destroy to `Sandbox.create()`
 * - Daytona SDK: map to `daytona.create()` / `sandbox.fs.*` / `sandbox.process.executeCommand()`
 * - Modal / Fly Machines / Kubernetes Pod Exec: implement the same 7 methods below.
 *
 * Out of the box, this driver talks to a simple REST gateway at CLOUD_SANDBOX_API_URL:
 *   POST   /sandboxes                 -> { id, workspaceRoot? }
 *   GET    /sandboxes/:id/files?path= -> { contentBase64 }
 *   PUT    /sandboxes/:id/files       -> body: { path, content }
 *   DELETE /sandboxes/:id/files?path=
 *   GET    /sandboxes/:id/list?path=  -> { entries: SandboxFileEntry[] }
 *   GET    /sandboxes/:id/stat?path=  -> SandboxStatResult
 *   POST   /sandboxes/:id/exec        -> body: { command, cwd, timeoutMs, env } -> SandboxExecResult
 *   DELETE /sandboxes/:id
 */
export class CloudSandboxInstance implements SandboxInstance {
  readonly id: string;
  readonly sessionId: string;
  readonly driver = "cloud" as const;
  readonly workspaceRoot: string;
  readonly createdAt: string;

  constructor(
    id: string,
    sessionId: string,
    workspaceRoot: string,
    private readonly apiUrl: string,
    private readonly apiKey: string,
    private readonly defaultTimeoutMs: number,
  ) {
    this.id = id;
    this.sessionId = sessionId;
    this.workspaceRoot = workspaceRoot;
    this.createdAt = new Date().toISOString();
  }

  private async request<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.apiUrl}${route}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Cloud sandbox API ${method} ${route} failed (${res.status}): ${text}`);
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  async readFile(relPath: string): Promise<string> {
    const buf = await this.readFileBuffer(relPath);
    return buf.toString("utf8");
  }

  async readFileBuffer(relPath: string): Promise<Buffer> {
    const data = await this.request<{ contentBase64: string }>(
      "GET",
      `/sandboxes/${encodeURIComponent(this.id)}/files?path=${encodeURIComponent(relPath)}`,
    );
    return Buffer.from(data.contentBase64, "base64");
  }

  async writeFile(relPath: string, content: string): Promise<void> {
    await this.request("PUT", `/sandboxes/${encodeURIComponent(this.id)}/files`, {
      path: relPath,
      content,
    });
  }

  async deletePath(relPath: string): Promise<void> {
    await this.request(
      "DELETE",
      `/sandboxes/${encodeURIComponent(this.id)}/files?path=${encodeURIComponent(relPath)}`,
    );
  }

  async listDir(relPath = "."): Promise<SandboxFileEntry[]> {
    const data = await this.request<{ entries: SandboxFileEntry[] }>(
      "GET",
      `/sandboxes/${encodeURIComponent(this.id)}/list?path=${encodeURIComponent(relPath)}`,
    );
    return data.entries;
  }

  async stat(relPath: string): Promise<SandboxStatResult> {
    return this.request<SandboxStatResult>(
      "GET",
      `/sandboxes/${encodeURIComponent(this.id)}/stat?path=${encodeURIComponent(relPath)}`,
    );
  }

  async exec(command: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    const res = await this.request<SandboxExecResult>(
      "POST",
      `/sandboxes/${encodeURIComponent(this.id)}/exec`,
      {
        command,
        cwd: options.cwd || ".",
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        env: options.env,
      },
      options.signal,
    );
    if (res.combined && options.onData) {
      options.onData(res.combined);
    }
    return res;
  }

  async destroy(): Promise<void> {
    await this.request("DELETE", `/sandboxes/${encodeURIComponent(this.id)}`);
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
        apiUrl: this.apiUrl,
      },
    };
  }
}

export class CloudSandboxDriver implements SandboxDriver {
  readonly type = "cloud" as const;

  constructor(private readonly config: AppConfig) {}

  async create(sessionId: string): Promise<SandboxInstance> {
    if (!this.config.cloud.apiUrl) {
      throw new Error(
        "CLOUD_SANDBOX_API_URL is not configured. Set CLOUD_SANDBOX_API_URL in .env or switch SANDBOX_DRIVER to 'local' or 'docker'.",
      );
    }

    const res = await fetch(`${this.config.cloud.apiUrl}/sandboxes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.config.cloud.apiKey ? { Authorization: `Bearer ${this.config.cloud.apiKey}` } : {}),
      },
      body: JSON.stringify({ sessionId }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Failed to provision cloud sandbox (${res.status}): ${text}`);
    }

    const payload = (await res.json()) as { id: string; workspaceRoot?: string };
    return new CloudSandboxInstance(
      payload.id,
      sessionId,
      payload.workspaceRoot || "/workspace",
      this.config.cloud.apiUrl,
      this.config.cloud.apiKey,
      this.config.sandboxCmdTimeoutMs,
    );
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    if (!this.config.cloud.apiUrl) {
      return {
        ok: false,
        details: "CLOUD_SANDBOX_API_URL not configured",
      };
    }
    try {
      const res = await fetch(`${this.config.cloud.apiUrl}/health`, {
        headers: this.config.cloud.apiKey
          ? { Authorization: `Bearer ${this.config.cloud.apiKey}` }
          : undefined,
      });
      return {
        ok: res.ok,
        details: res.ok
          ? `Cloud sandbox gateway healthy at ${this.config.cloud.apiUrl}`
          : `Cloud sandbox gateway returned HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        details: `Cloud sandbox gateway unreachable: ${(err as Error).message}`,
      };
    }
  }
}
