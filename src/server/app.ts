import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAuthMiddleware, isAuthorized } from "../auth.js";
import type { AppConfig, SandboxDriverType, ThinkingLevel } from "../config.js";
import { ApprovalManager } from "../agent/approval-manager.js";
import { listCatalogModels, createConfiguredModelRuntime } from "../agent/models.js";
import { AgentSessionService } from "../agent/session-service.js";
import { listDemoScenarios, loadScenarioIntoSandbox } from "../demo/scenarios.js";
import { SandboxManager } from "../sandbox/manager.js";
import { TaskScheduler } from "../scheduler/task-scheduler.js";
import { createArtifactStore, type ArtifactStore } from "../storage/artifact-store.js";
import { AppDatabase } from "../storage/database.js";
import { MemoryStore } from "../storage/memory-store.js";
import { getLanUrls, getNetworkEndpoints } from "./network.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../../web");

export interface AppServerBundle {
  app: express.Express;
  server: http.Server;
  wss: WebSocketServer;
  config: AppConfig;
  db: AppDatabase;
  memoryStore: MemoryStore;
  approvalManager: ApprovalManager;
  taskScheduler: TaskScheduler;
  artifactStore: ArtifactStore;
  sandboxManager: SandboxManager;
  modelRuntime: ModelRuntime;
  sessionService: AgentSessionService;
  close: () => Promise<void>;
}

interface ClientSocketState {
  subscribedSessionId: string | null;
}

export async function createAppServer(config: AppConfig): Promise<AppServerBundle> {
  const db = new AppDatabase(config.dbPath);
  const memoryStore = new MemoryStore(config.memoryPath);
  await memoryStore.ensureInitialized();
  const approvalManager = new ApprovalManager(config.approvalTimeoutMs);
  const artifactStore = createArtifactStore(config);
  const sandboxManager = new SandboxManager(config);
  const modelRuntime = await createConfiguredModelRuntime(config);
  const sessionService = new AgentSessionService(
    config,
    sandboxManager,
    modelRuntime,
    db,
    memoryStore,
    approvalManager,
  );
  const taskScheduler = new TaskScheduler(db, sessionService);
  taskScheduler.start();

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "10mb" }));

  // Serve LAN Web UI
  app.use(express.static(WEB_DIR));

  // Public health endpoint
  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      authRequired: !(config.allowNoAuth && !config.accessToken),
      defaultDriver: config.sandboxDriver,
      lanUrls: getLanUrls(config.port, config.host),
    });
  });

  // Protected API routes
  const apiRouter = express.Router();
  apiRouter.use(createAuthMiddleware(config));

  apiRouter.get("/status", async (_req, res) => {
    const drivers = await sandboxManager.healthCheckAll();
    const models = listCatalogModels(modelRuntime, config);
    res.json({
      ok: true,
      defaultDriver: config.sandboxDriver,
      artifactStore: artifactStore.type,
      requireApproval: config.requireApproval,
      defaultProvider: config.defaultProvider,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
      drivers,
      models,
      scenarios: listDemoScenarios(),
      metrics: db.getGlobalMetrics(),
      pendingApprovals: approvalManager.listPending(),
      endpoints: getNetworkEndpoints(config.port, config.host),
      lanUrls: getLanUrls(config.port, config.host),
    });
  });

  // Cross-session long-term memory (MEMORY.md)
  apiRouter.get("/memory", async (_req, res) => {
    const content = await memoryStore.read();
    res.json({ path: memoryStore.filePath, content });
  });

  apiRouter.put("/memory", async (req, res) => {
    const content = (req.body || {}).content;
    if (typeof content !== "string") {
      res.status(400).json({ error: "Body must include string 'content'" });
      return;
    }
    await memoryStore.write(content);
    res.json({ ok: true, content });
  });

  // Human-in-the-loop high-risk command approvals
  apiRouter.get("/approvals", (req, res) => {
    const sessionId = typeof req.query.sessionId === "string" ? req.query.sessionId : undefined;
    res.json({ approvals: approvalManager.listPending(sessionId) });
  });

  apiRouter.post("/approvals/:id/decision", (req, res) => {
    const approved = Boolean((req.body || {}).approved);
    const ok = approvalManager.resolveApproval(req.params.id, approved);
    if (!ok) {
      res.status(404).json({ error: "Pending approval not found or already resolved" });
      return;
    }
    res.json({ ok: true, id: req.params.id, approved });
  });

  // Background scheduled tasks
  apiRouter.get("/tasks", (_req, res) => {
    res.json({ tasks: taskScheduler.listTasks() });
  });

  apiRouter.post("/tasks", (req, res) => {
    try {
      const body = (req.body || {}) as {
        name?: string;
        sessionId?: string;
        prompt?: string;
        intervalSeconds?: number;
        enabled?: boolean;
      };
      const task = taskScheduler.createTask({
        name: body.name || "",
        sessionId: body.sessionId,
        prompt: body.prompt || "",
        intervalSeconds: body.intervalSeconds ?? 3600,
        enabled: body.enabled,
      });
      res.status(201).json({ task });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.patch("/tasks/:id", (req, res) => {
    const enabled = Boolean((req.body || {}).enabled);
    const updated = taskScheduler.setTaskEnabled(req.params.id, enabled);
    if (!updated) {
      res.status(404).json({ error: "Scheduled task not found" });
      return;
    }
    res.json({ task: updated });
  });

  apiRouter.post("/tasks/:id/run", async (req, res) => {
    try {
      const task = await taskScheduler.runTaskNow(req.params.id);
      res.json({ task });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  apiRouter.delete("/tasks/:id", (req, res) => {
    const deleted = taskScheduler.deleteTask(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: "Scheduled task not found" });
      return;
    }
    res.status(204).end();
  });

  apiRouter.get("/metrics", (_req, res) => {
    res.json({
      artifactStore: artifactStore.type,
      metrics: db.getGlobalMetrics(),
    });
  });

  apiRouter.get("/scenarios", (_req, res) => {
    res.json({ scenarios: listDemoScenarios() });
  });

  apiRouter.get("/sessions", (_req, res) => {
    res.json({ sessions: sessionService.listSessions() });
  });

  apiRouter.post("/sessions", async (req, res) => {
    try {
      const body = (req.body || {}) as {
        title?: string;
        driver?: SandboxDriverType;
        provider?: string;
        model?: string;
        thinkingLevel?: ThinkingLevel;
      };
      const session = await sessionService.createSession(body);
      res.status(201).json({ session });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.get("/sessions/:id", (req, res) => {
    const session = sessionService.getSession(req.params.id);
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.json({ session });
  });

  apiRouter.patch("/sessions/:id", async (req, res) => {
    try {
      const session = await sessionService.updateSession(req.params.id, req.body || {});
      res.json({ session });
    } catch (err) {
      const msg = (err as Error).message;
      res.status(msg.includes("not found") ? 404 : 400).json({ error: msg });
    }
  });

  apiRouter.delete("/sessions/:id", async (req, res) => {
    const removeFiles = String(req.query.removeFiles || "false").toLowerCase() === "true";
    const deleted = await sessionService.deleteSession(req.params.id, { removeFiles });
    if (!deleted) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    res.status(204).end();
  });

  apiRouter.post("/sessions/:id/prompt", async (req, res) => {
    const { prompt, wait } = (req.body || {}) as { prompt?: string; wait?: boolean };
    if (!prompt || !prompt.trim()) {
      res.status(400).json({ error: "Missing 'prompt' in request body." });
      return;
    }
    if (!sessionService.getSession(req.params.id)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    if (wait) {
      try {
        await sessionService.prompt(req.params.id, prompt);
        res.json({ session: sessionService.getSession(req.params.id) });
      } catch (err) {
        res.status(500).json({ error: (err as Error).message });
      }
      return;
    }

    // Async streaming mode: return immediately while events stream over WebSocket
    sessionService.prompt(req.params.id, prompt).catch(() => {
      // Error already emitted to subscribers
    });
    res.status(202).json({ accepted: true, sessionId: req.params.id });
  });

  apiRouter.post("/sessions/:id/abort", async (req, res) => {
    try {
      await sessionService.abort(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  // Sandbox File Explorer & Direct Exec API
  apiRouter.get("/sessions/:id/files", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    try {
      const targetPath = typeof req.query.path === "string" ? req.query.path : ".";
      const entries = await sandbox.listDir(targetPath);
      res.json({ path: targetPath, entries });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.get("/sessions/:id/file", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const targetPath = typeof req.query.path === "string" ? req.query.path : "";
    if (!targetPath) {
      res.status(400).json({ error: "Missing query parameter 'path'" });
      return;
    }
    try {
      const content = await sandbox.readFile(targetPath);
      res.json({ path: targetPath, content });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.put("/sessions/:id/file", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { path: filePath, content } = (req.body || {}) as { path?: string; content?: string };
    if (!filePath || typeof content !== "string") {
      res.status(400).json({ error: "Body must include 'path' and string 'content'" });
      return;
    }
    try {
      await sandbox.writeFile(filePath, content);
      db.recordAudit({
        sessionId: req.params.id,
        eventType: "file_write",
        toolName: "api.file.write",
        summary: filePath,
        status: "ok",
        durationMs: 0,
      });
      res.json({ ok: true, path: filePath });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.delete("/sessions/:id/file", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const targetPath = typeof req.query.path === "string" ? req.query.path : "";
    if (!targetPath) {
      res.status(400).json({ error: "Missing query parameter 'path'" });
      return;
    }
    try {
      await sandbox.deletePath(targetPath);
      db.recordAudit({
        sessionId: req.params.id,
        eventType: "file_delete",
        toolName: "api.file.delete",
        summary: targetPath,
        status: "ok",
        durationMs: 0,
      });
      res.status(204).end();
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  apiRouter.post("/sessions/:id/exec", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { command, cwd, timeoutMs } = (req.body || {}) as {
      command?: string;
      cwd?: string;
      timeoutMs?: number;
    };
    if (!command || !command.trim()) {
      res.status(400).json({ error: "Missing 'command' in request body" });
      return;
    }
    try {
      const result = await sandbox.exec(command, { cwd, timeoutMs });
      db.recordAudit({
        sessionId: req.params.id,
        eventType: "exec",
        toolName: "api.exec",
        summary: command,
        status: result.exitCode === 0 && !result.timedOut ? "ok" : "error",
        durationMs: result.durationMs,
      });
      res.json({ result });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Audit logs & token/cost accounting
  apiRouter.get("/sessions/:id/audit", (req, res) => {
    if (!sessionService.getSession(req.params.id)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const limit = Number(req.query.limit || 50);
    res.json({
      logs: db.listAuditLogs(req.params.id, limit),
      usage: db.getSessionUsage(req.params.id),
    });
  });

  // Workspace snapshot archival (local / S3)
  apiRouter.post("/sessions/:id/snapshot", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const start = Date.now();
    try {
      const snapshot = await artifactStore.saveSnapshot(req.params.id, sandbox);
      db.recordAudit({
        sessionId: req.params.id,
        eventType: "snapshot",
        toolName: `artifact.${artifactStore.type}`,
        summary: `${snapshot.id} (${snapshot.fileCount} files, ${snapshot.totalBytes}B)`,
        status: "ok",
        durationMs: Date.now() - start,
      });
      res.status(201).json({ snapshot });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  apiRouter.get("/sessions/:id/snapshots", async (req, res) => {
    if (!sessionService.getSession(req.params.id)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const snapshots = await artifactStore.listSnapshots(req.params.id);
    res.json({ snapshots });
  });

  apiRouter.get("/sessions/:id/snapshots/:snapshotId", async (req, res) => {
    const bundle = await artifactStore.getSnapshot(req.params.id, req.params.snapshotId);
    if (!bundle) {
      res.status(404).json({ error: "Snapshot not found" });
      return;
    }
    res.json({ snapshot: bundle });
  });

  // Enterprise PoC demo scenario loader
  apiRouter.post("/sessions/:id/load-scenario", async (req, res) => {
    const sandbox = sessionService.getSandbox(req.params.id);
    if (!sandbox) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const scenarioId = String((req.body || {}).scenarioId || "").trim();
    if (!scenarioId) {
      res.status(400).json({ error: "Missing 'scenarioId' in request body." });
      return;
    }
    const start = Date.now();
    try {
      const { scenario, writtenFiles } = await loadScenarioIntoSandbox(scenarioId, sandbox);
      await sessionService.updateSession(req.params.id, { title: scenario.name });
      db.recordAudit({
        sessionId: req.params.id,
        eventType: "scenario",
        toolName: "demo.loadScenario",
        summary: `${scenario.id} (${writtenFiles.length} files)`,
        status: "ok",
        durationMs: Date.now() - start,
      });
      res.json({
        scenario: {
          id: scenario.id,
          name: scenario.name,
          category: scenario.category,
          description: scenario.description,
          suggestedPrompt: scenario.suggestedPrompt,
        },
        writtenFiles,
      });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.use("/api", apiRouter);

  // Fallback to Web UI index.html for non-API routes
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/") || req.path === "/ws") {
      next();
      return;
    }
    res.sendFile(path.join(WEB_DIR, "index.html"));
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  const socketStates = new Map<WebSocket, ClientSocketState>();

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://localhost");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    if (!isAuthorized(req, config)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  const sendJson = (ws: WebSocket, payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  wss.on("connection", (ws) => {
    const st: ClientSocketState = { subscribedSessionId: null };
    socketStates.set(ws, st);

    ws.on("message", async (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8"));
      } catch {
        sendJson(ws, { type: "error", message: "Invalid JSON payload" });
        return;
      }

      const type = msg.type;
      const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : st.subscribedSessionId;

      if (type === "subscribe" && typeof msg.sessionId === "string") {
        st.subscribedSessionId = msg.sessionId;
        const session = sessionService.getSession(msg.sessionId);
        if (session) {
          sendJson(ws, {
            type: "session_state",
            sessionId: msg.sessionId,
            state: { isStreaming: session.isStreaming },
          });
        }
        return;
      }

      if (type === "prompt") {
        const text = typeof msg.text === "string" ? msg.text : "";
        if (!sessionId) {
          sendJson(ws, { type: "error", message: "No sessionId specified" });
          return;
        }
        st.subscribedSessionId = sessionId;
        sessionService.prompt(sessionId, text).catch((err) => {
          sendJson(ws, { type: "error", sessionId, message: (err as Error).message });
        });
        return;
      }

      if (type === "abort" && sessionId) {
        try {
          await sessionService.abort(sessionId);
        } catch (err) {
          sendJson(ws, { type: "error", sessionId, message: (err as Error).message });
        }
      }
    });

    ws.on("close", () => {
      socketStates.delete(ws);
    });
  });

  const unsubscribeEvents = sessionService.onEvent((sessionId, event) => {
    for (const [ws, st] of socketStates.entries()) {
      if (st.subscribedSessionId === sessionId) {
        sendJson(ws, { type: "agent_event", sessionId, event });
      }
    }
  });

  const unsubscribeApprovals = approvalManager.onEvent((event) => {
    for (const ws of socketStates.keys()) {
      sendJson(ws, event);
    }
  });

  const close = async () => {
    taskScheduler.stop();
    approvalManager.rejectAll();
    unsubscribeEvents();
    unsubscribeApprovals();
    for (const ws of socketStates.keys()) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    socketStates.clear();
    await sessionService.shutdown();
    db.close();
    await new Promise<void>((resolve) => {
      wss.close(() => {
        server.close(() => resolve());
      });
    });
  };

  return {
    app,
    server,
    wss,
    config,
    db,
    memoryStore,
    approvalManager,
    taskScheduler,
    artifactStore,
    sandboxManager,
    modelRuntime,
    sessionService,
    close,
  };
}
