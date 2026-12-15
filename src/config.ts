import path from "node:path";
import dotenv from "dotenv";

dotenv.config();

export type SandboxDriverType = "local" | "docker" | "cloud";
export type ArtifactStoreType = "local" | "s3";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high";

export interface CustomOpenAIConfig {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  modelName: string;
}

export interface AppConfig {
  host: string;
  port: number;
  accessToken: string;
  allowNoAuth: boolean;
  dataDir: string;
  sandboxesDir: string;
  sessionsDir: string;
  dbPath: string;
  memoryPath: string;
  artifactsDir: string;
  artifactStore: ArtifactStoreType;
  requireApproval: boolean;
  approvalTimeoutMs: number;
  s3: {
    bucket: string;
    region: string;
    prefix: string;
    endpoint?: string;
  };
  sandboxDriver: SandboxDriverType;
  sandboxCmdTimeoutMs: number;
  sandboxShell?: string;
  docker: {
    image: string;
    memoryLimit: string;
    cpuLimit: string;
    pidsLimit: number;
    networkMode: string;
  };
  cloud: {
    apiUrl: string;
    apiKey: string;
  };
  defaultProvider: string;
  defaultModel: string;
  defaultThinkingLevel: ThinkingLevel;
  customOpenAI?: CustomOpenAIConfig;
}

function parseDriver(raw?: string): SandboxDriverType {
  const value = (raw || "local").trim().toLowerCase();
  if (value === "local" || value === "docker" || value === "cloud") {
    return value;
  }
  throw new Error(`Invalid SANDBOX_DRIVER="${raw}". Expected "local", "docker", or "cloud".`);
}

function parseThinkingLevel(raw?: string): ThinkingLevel {
  const value = (raw || "off").trim().toLowerCase();
  if (
    value === "off" ||
    value === "minimal" ||
    value === "low" ||
    value === "medium" ||
    value === "high"
  ) {
    return value;
  }
  return "off";
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = path.resolve(env.DATA_DIR || "./data");
  const accessToken = (env.ACCESS_TOKEN || "").trim();
  const allowNoAuth = (env.ALLOW_NO_AUTH || "false").toLowerCase() === "true";

  const customBaseUrl = (env.CUSTOM_OPENAI_BASE_URL || "").trim();
  const customModelId = (env.CUSTOM_OPENAI_MODEL_ID || "").trim();
  const customOpenAI =
    customBaseUrl && customModelId
      ? {
          baseUrl: customBaseUrl,
          apiKey: (env.CUSTOM_OPENAI_API_KEY || "sk-no-key").trim(),
          modelId: customModelId,
          modelName: (env.CUSTOM_OPENAI_MODEL_NAME || customModelId).trim(),
        }
      : undefined;

  return {
    host: (env.HOST || "0.0.0.0").trim(),
    port: Number(env.PORT || 8787),
    accessToken,
    allowNoAuth,
    dataDir,
    sandboxesDir: path.join(dataDir, "sandboxes"),
    sessionsDir: path.join(dataDir, "sessions"),
    dbPath: path.join(dataDir, "cloud-agent.db"),
    memoryPath: path.join(dataDir, "MEMORY.md"),
    artifactsDir: path.join(dataDir, "artifacts"),
    artifactStore: (env.ARTIFACT_STORE || "local").trim().toLowerCase() === "s3" ? "s3" : "local",
    requireApproval: (env.REQUIRE_APPROVAL || "true").trim().toLowerCase() !== "false",
    approvalTimeoutMs: Math.max(5000, Number(env.APPROVAL_TIMEOUT_MS || 120000)),
    s3: {
      bucket: (env.S3_BUCKET || "").trim(),
      region: (env.AWS_REGION || "us-east-1").trim(),
      prefix: (env.S3_PREFIX || "cloud-pi-agent/snapshots").trim().replace(/^\/+|\/+$/g, ""),
      endpoint: env.S3_ENDPOINT?.trim() || undefined,
    },
    sandboxDriver: parseDriver(env.SANDBOX_DRIVER),
    sandboxCmdTimeoutMs: Math.max(1000, Number(env.SANDBOX_CMD_TIMEOUT_MS || 60000)),
    sandboxShell: env.SANDBOX_SHELL?.trim() || undefined,
    docker: {
      image: (env.DOCKER_SANDBOX_IMAGE || "cloud-pi-sandbox:latest").trim(),
      memoryLimit: (env.DOCKER_MEMORY_LIMIT || "1g").trim(),
      cpuLimit: (env.DOCKER_CPU_LIMIT || "1.0").trim(),
      pidsLimit: Math.max(32, Number(env.DOCKER_PIDS_LIMIT || 256)),
      networkMode: (env.DOCKER_NETWORK_MODE || "bridge").trim(),
    },
    cloud: {
      apiUrl: (env.CLOUD_SANDBOX_API_URL || "").trim().replace(/\/+$/, ""),
      apiKey: (env.CLOUD_SANDBOX_API_KEY || "").trim(),
    },
    defaultProvider: (env.DEFAULT_PROVIDER || (customOpenAI ? "custom-openai" : "anthropic")).trim(),
    defaultModel: (env.DEFAULT_MODEL || (customOpenAI ? customOpenAI.modelId : "claude-sonnet-4-5")).trim(),
    defaultThinkingLevel: parseThinkingLevel(env.DEFAULT_THINKING_LEVEL),
    customOpenAI,
  };
}
