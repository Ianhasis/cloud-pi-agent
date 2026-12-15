import type { SandboxDriverType } from "../config.js";

export interface SandboxExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  onData?: (chunk: string) => void;
}

export interface SandboxExecResult {
  stdout: string;
  stderr: string;
  combined: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

export interface SandboxFileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size: number;
  modifiedAt: string;
}

export interface SandboxStatResult {
  exists: boolean;
  type?: "file" | "directory";
  size?: number;
}

export interface SandboxInfo {
  id: string;
  sessionId: string;
  driver: SandboxDriverType;
  workspaceRoot: string;
  os: string;
  shell: string;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface SandboxInstance {
  readonly id: string;
  readonly sessionId: string;
  readonly driver: SandboxDriverType;
  readonly workspaceRoot: string;
  readonly createdAt: string;

  readFile(relPath: string): Promise<string>;
  readFileBuffer(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string): Promise<void>;
  deletePath(relPath: string): Promise<void>;
  listDir(relPath?: string): Promise<SandboxFileEntry[]>;
  stat(relPath: string): Promise<SandboxStatResult>;
  exec(command: string, options?: SandboxExecOptions): Promise<SandboxExecResult>;
  destroy(options?: { removeFiles?: boolean }): Promise<void>;
  getInfo(): SandboxInfo;
}

export interface SandboxDriver {
  readonly type: SandboxDriverType;
  create(sessionId: string): Promise<SandboxInstance>;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
}

/**
 * Environment variables that must NEVER be forwarded into sandboxed commands
 * (keeps host control-plane secrets out of untrusted code execution).
 */
export const SCRUBBED_ENV_KEYS = new Set([
  "ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "CUSTOM_OPENAI_API_KEY",
  "CLOUD_SANDBOX_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_PROFILE",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
]);

export function buildSafeEnv(extra?: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SCRUBBED_ENV_KEYS.has(upper)) continue;
    if (upper.startsWith("AWS_") || upper.endsWith("_API_KEY") || upper.endsWith("_SECRET")) continue;
    safe[key] = value;
  }
  if (extra) {
    Object.assign(safe, extra);
  }
  return safe;
}

export function toPosixRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^\.\//, "");
}
