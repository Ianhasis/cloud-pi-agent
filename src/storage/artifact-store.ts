import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig, ArtifactStoreType } from "../config.js";
import type { SandboxInstance } from "../sandbox/types.js";

const MAX_SNAPSHOT_FILES = 100;
const MAX_SINGLE_FILE_BYTES = 256 * 1024;
const IGNORED_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv", "dist"]);

export interface SnapshotFileItem {
  path: string;
  size: number;
  content: string;
}

export interface SnapshotMetadata {
  id: string;
  sessionId: string;
  store: ArtifactStoreType;
  location: string;
  fileCount: number;
  totalBytes: number;
  sha256: string;
  createdAt: string;
}

export interface SnapshotBundle extends SnapshotMetadata {
  files: SnapshotFileItem[];
}

export interface ArtifactStore {
  readonly type: ArtifactStoreType;
  saveSnapshot(sessionId: string, sandbox: SandboxInstance): Promise<SnapshotMetadata>;
  listSnapshots(sessionId: string): Promise<SnapshotMetadata[]>;
  getSnapshot(sessionId: string, snapshotId: string): Promise<SnapshotBundle | undefined>;
}

async function collectWorkspaceFiles(
  sandbox: SandboxInstance,
  relDir = ".",
  out: SnapshotFileItem[] = [],
): Promise<SnapshotFileItem[]> {
  if (out.length >= MAX_SNAPSHOT_FILES) return out;
  const entries = await sandbox.listDir(relDir);

  for (const entry of entries) {
    if (out.length >= MAX_SNAPSHOT_FILES) break;
    if (entry.type === "directory") {
      if (IGNORED_DIRS.has(entry.name)) continue;
      await collectWorkspaceFiles(sandbox, entry.path, out);
    } else {
      if (entry.size > MAX_SINGLE_FILE_BYTES) continue;
      try {
        const content = await sandbox.readFile(entry.path);
        out.push({ path: entry.path, size: entry.size, content });
      } catch {
        // Skip unreadable/binary files
      }
    }
  }
  return out;
}

function buildSnapshotPayload(
  sessionId: string,
  store: ArtifactStoreType,
  location: string,
  files: SnapshotFileItem[],
): SnapshotBundle {
  const id = `snap-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const totalBytes = files.reduce((acc, f) => acc + Buffer.byteLength(f.content, "utf8"), 0);
  const sha256 = crypto
    .createHash("sha256")
    .update(JSON.stringify(files))
    .digest("hex");

  return {
    id,
    sessionId,
    store,
    location,
    fileCount: files.length,
    totalBytes,
    sha256,
    createdAt,
    files,
  };
}

/** Local filesystem artifact store (default for LAN usage). */
export class LocalArtifactStore implements ArtifactStore {
  readonly type = "local" as const;

  constructor(private readonly artifactsDir: string) {}

  private sessionDir(sessionId: string): string {
    const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return path.join(this.artifactsDir, safe);
  }

  async saveSnapshot(sessionId: string, sandbox: SandboxInstance): Promise<SnapshotMetadata> {
    const files = await collectWorkspaceFiles(sandbox);
    const dir = this.sessionDir(sessionId);
    await fs.mkdir(dir, { recursive: true });

    const draft = buildSnapshotPayload(sessionId, "local", "", files);
    const filePath = path.join(dir, `${draft.id}.json`);
    const bundle: SnapshotBundle = { ...draft, location: filePath };

    await fs.writeFile(filePath, JSON.stringify(bundle, null, 2), "utf8");
    const { files: _files, ...meta } = bundle;
    return meta;
  }

  async listSnapshots(sessionId: string): Promise<SnapshotMetadata[]> {
    const dir = this.sessionDir(sessionId);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }

    const metas: SnapshotMetadata[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(dir, name), "utf8");
        const parsed = JSON.parse(raw) as SnapshotBundle;
        const { files: _files, ...meta } = parsed;
        metas.push(meta);
      } catch {
        // Ignore corrupt files
      }
    }
    return metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async getSnapshot(sessionId: string, snapshotId: string): Promise<SnapshotBundle | undefined> {
    const safeId = snapshotId.replace(/[^a-zA-Z0-9_-]/g, "");
    const filePath = path.join(this.sessionDir(sessionId), `${safeId}.json`);
    try {
      const raw = await fs.readFile(filePath, "utf8");
      return JSON.parse(raw) as SnapshotBundle;
    } catch {
      return undefined;
    }
  }
}

/**
 * S3-compatible artifact store (Amazon S3 or MinIO).
 * Uses AWS Signature V4 over Node's built-in `crypto` + `fetch` to avoid heavy extra dependencies.
 */
export class S3ArtifactStore implements ArtifactStore {
  readonly type = "s3" as const;
  private readonly fallbackIndex = new Map<string, SnapshotMetadata[]>();

  constructor(private readonly config: AppConfig) {}

  private signAndFetch(method: "PUT" | "GET", objectKey: string, body?: string): Promise<Response> {
    const { bucket, region, endpoint } = this.config.s3;
    if (!bucket) {
      throw new Error("S3_BUCKET is required when ARTIFACT_STORE=s3.");
    }
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID || "";
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY || "";
    const sessionToken = process.env.AWS_SESSION_TOKEN;
    if (!accessKeyId || !secretAccessKey) {
      throw new Error("AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required for S3ArtifactStore.");
    }

    const baseUrl = endpoint
      ? `${endpoint.replace(/\/+$/, "")}/${bucket}`
      : `https://${bucket}.s3.${region}.amazonaws.com`;
    const url = new URL(`${baseUrl}/${objectKey.replace(/^\/+/, "")}`);

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = crypto
      .createHash("sha256")
      .update(body || "", "utf8")
      .digest("hex");

    const headers: Record<string, string> = {
      host: url.host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (sessionToken) {
      headers["x-amz-security-token"] = sessionToken;
    }

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("");
    const signedHeaders = sortedKeys.join(";");
    const canonicalRequest = [method, url.pathname, "", canonicalHeaders, signedHeaders, payloadHash].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      crypto.createHash("sha256").update(canonicalRequest).digest("hex"),
    ].join("\n");

    const hmac = (key: Buffer | string, data: string) => crypto.createHmac("sha256", key).update(data).digest();
    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

    headers["Authorization"] =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return fetch(url, { method, headers, body });
  }

  private objectKey(sessionId: string, snapshotId: string): string {
    const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
    return `${this.config.s3.prefix}/${safeSession}/${snapshotId}.json`;
  }

  async saveSnapshot(sessionId: string, sandbox: SandboxInstance): Promise<SnapshotMetadata> {
    const files = await collectWorkspaceFiles(sandbox);
    const draft = buildSnapshotPayload(sessionId, "s3", "", files);
    const key = this.objectKey(sessionId, draft.id);
    const location = `s3://${this.config.s3.bucket}/${key}`;
    const bundle: SnapshotBundle = { ...draft, location };

    const res = await this.signAndFetch("PUT", key, JSON.stringify(bundle));
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`S3 snapshot upload failed (${res.status}): ${errText}`);
    }

    const { files: _files, ...meta } = bundle;
    const list = this.fallbackIndex.get(sessionId) || [];
    list.unshift(meta);
    this.fallbackIndex.set(sessionId, list);
    return meta;
  }

  async listSnapshots(sessionId: string): Promise<SnapshotMetadata[]> {
    return this.fallbackIndex.get(sessionId) || [];
  }

  async getSnapshot(sessionId: string, snapshotId: string): Promise<SnapshotBundle | undefined> {
    const safeId = snapshotId.replace(/[^a-zA-Z0-9_-]/g, "");
    const res = await this.signAndFetch("GET", this.objectKey(sessionId, safeId));
    if (res.status === 404) return undefined;
    if (!res.ok) {
      throw new Error(`S3 snapshot fetch failed (${res.status})`);
    }
    return (await res.json()) as SnapshotBundle;
  }
}

export function createArtifactStore(config: AppConfig): ArtifactStore {
  if (config.artifactStore === "s3") {
    return new S3ArtifactStore(config);
  }
  return new LocalArtifactStore(config.artifactsDir);
}
