import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { createAppServer } from "../src/server/app.js";

test("HTTP API enforces Bearer token auth, manages Pi sessions, and isolates sandbox files", async () => {
  const tmpData = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-pi-server-test-"));
  const config = loadConfig({
    ...process.env,
    HOST: "127.0.0.1",
    PORT: "0",
    ACCESS_TOKEN: "unit-test-secret-token",
    ALLOW_NO_AUTH: "false",
    SANDBOX_DRIVER: "local",
    DATA_DIR: tmpData,
  });

  const bundle = await createAppServer(config);
  await new Promise<void>((resolve) => {
    bundle.server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = bundle.server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Public health endpoint works without auth
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean; authRequired: boolean };
    assert.equal(health.ok, true);
    assert.equal(health.authRequired, true);

    // 2. Protected endpoint rejects missing/wrong token
    const unauthRes = await fetch(`${baseUrl}/api/sessions`);
    assert.equal(unauthRes.status, 401);

    const authHeaders = {
      Authorization: "Bearer unit-test-secret-token",
      "Content-Type": "application/json",
    };

    // 3. Status endpoint reports drivers, Amazon Bedrock models, scenarios, and metrics
    const statusRes = await fetch(`${baseUrl}/api/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const status = (await statusRes.json()) as {
      ok: boolean;
      artifactStore: string;
      drivers: { local: { ok: boolean } };
      models: Array<{ provider: string; id: string }>;
      scenarios: Array<{ id: string }>;
    };
    assert.equal(status.ok, true);
    assert.equal(status.artifactStore, "local");
    assert.equal(status.drivers.local.ok, true);
    assert.ok(status.models.some((m) => m.provider === "amazon-bedrock"));
    assert.ok(status.scenarios.some((s) => s.id === "aiops-log-triage"));

    // 4. Create Pi Agent session with local sandbox
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ title: "LAN Test Session", driver: "local" }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as {
      session: { id: string; title: string; sandbox: { driver: string } };
    };
    assert.equal(created.session.title, "LAN Test Session");
    assert.equal(created.session.sandbox.driver, "local");
    const sessionId = created.session.id;

    // 5. Write & read file via Sandbox API + verify traversal is blocked
    const putRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/file`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ path: "notes/readme.md", content: "# Hello LAN Agent" }),
    });
    assert.equal(putRes.status, 200);

    const getRes = await fetch(
      `${baseUrl}/api/sessions/${sessionId}/file?path=${encodeURIComponent("notes/readme.md")}`,
      { headers: authHeaders },
    );
    assert.equal(getRes.status, 200);
    const fileJson = (await getRes.json()) as { content: string };
    assert.equal(fileJson.content, "# Hello LAN Agent");

    const escapeRes = await fetch(
      `${baseUrl}/api/sessions/${sessionId}/file?path=${encodeURIComponent("../../package.json")}`,
      { headers: authHeaders },
    );
    assert.equal(escapeRes.status, 400);

    // 6. Direct sandbox exec API
    const execRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/exec`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "echo SANDBOX_OK" }),
    });
    assert.equal(execRes.status, 200);
    const execJson = (await execRes.json()) as { result: { exitCode: number; stdout: string } };
    assert.equal(execJson.result.exitCode, 0);
    assert.match(execJson.result.stdout, /SANDBOX_OK/);

    // 7. Load enterprise PoC demo scenario into sandbox
    const scenarioRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/load-scenario`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scenarioId: "aiops-log-triage" }),
    });
    assert.equal(scenarioRes.status, 200);
    const scenarioJson = (await scenarioRes.json()) as { writtenFiles: string[] };
    assert.ok(scenarioJson.writtenFiles.includes("logs/order-api.log"));

    // 8. Save & retrieve workspace snapshot via ArtifactStore
    const snapRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/snapshot`, {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(snapRes.status, 201);
    const snapJson = (await snapRes.json()) as { snapshot: { id: string; fileCount: number } };
    assert.ok(snapJson.snapshot.fileCount >= 4);

    const snapListRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/snapshots`, {
      headers: authHeaders,
    });
    assert.equal(snapListRes.status, 200);
    const snapList = (await snapListRes.json()) as { snapshots: Array<{ id: string }> };
    assert.equal(snapList.snapshots.length, 1);

    // 9. Verify SQLite audit logs & global metrics recorded all operations
    const auditRes = await fetch(`${baseUrl}/api/sessions/${sessionId}/audit`, {
      headers: authHeaders,
    });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as { logs: Array<{ eventType: string }> };
    assert.ok(auditJson.logs.some((l) => l.eventType === "exec"));
    assert.ok(auditJson.logs.some((l) => l.eventType === "scenario"));
    assert.ok(auditJson.logs.some((l) => l.eventType === "snapshot"));

    const metricsRes = await fetch(`${baseUrl}/api/metrics`, { headers: authHeaders });
    assert.equal(metricsRes.status, 200);
    const metricsJson = (await metricsRes.json()) as { metrics: { sessionsActive: number; auditEventsTotal: number } };
    assert.equal(metricsJson.metrics.sessionsActive, 1);
    assert.ok(metricsJson.metrics.auditEventsTotal >= 4);

    // 10. Cross-session MEMORY.md API
    const memGetRes = await fetch(`${baseUrl}/api/memory`, { headers: authHeaders });
    assert.equal(memGetRes.status, 200);
    const memPutRes = await fetch(`${baseUrl}/api/memory`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ content: "# Long-Term Memory\n- Prefer TypeScript and concise output.\n" }),
    });
    assert.equal(memPutRes.status, 200);
    const memAfter = (await (await fetch(`${baseUrl}/api/memory`, { headers: authHeaders })).json()) as {
      content: string;
    };
    assert.match(memAfter.content, /Prefer TypeScript/);

    // 11. Background scheduled tasks CRUD API
    const taskCreateRes = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Daily Health Check",
        prompt: "Check workspace status",
        intervalSeconds: 3600,
        sessionId,
      }),
    });
    assert.equal(taskCreateRes.status, 201);
    const createdTask = (await taskCreateRes.json()) as { task: { id: string; enabled: boolean } };
    assert.equal(createdTask.task.enabled, true);

    const taskPatchRes = await fetch(`${baseUrl}/api/tasks/${createdTask.task.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(taskPatchRes.status, 200);
    const patchedTask = (await taskPatchRes.json()) as { task: { enabled: boolean } };
    assert.equal(patchedTask.task.enabled, false);

    const taskDelRes = await fetch(`${baseUrl}/api/tasks/${createdTask.task.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(taskDelRes.status, 204);

    // 12. Human-in-the-loop high-risk command approval API
    const pendingPromise = bundle.approvalManager.requestApproval({
      sessionId,
      toolName: "bash",
      command: "rm -rf /tmp/demo",
      reason: "Recursive or forced file deletion (rm -rf)",
    });
    const pendingList = (await (await fetch(`${baseUrl}/api/approvals`, { headers: authHeaders })).json()) as {
      approvals: Array<{ id: string; command: string }>;
    };
    assert.equal(pendingList.approvals.length, 1);
    const apprId = pendingList.approvals[0].id;

    const decideRes = await fetch(`${baseUrl}/api/approvals/${apprId}/decision`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ approved: false }),
    });
    assert.equal(decideRes.status, 200);
    const decision = await pendingPromise;
    assert.equal(decision.approved, false);
    assert.equal(decision.resolvedBy, "user");

    // 13. Delete session cleanly
    const delRes = await fetch(`${baseUrl}/api/sessions/${sessionId}?removeFiles=true`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(delRes.status, 204);
  } finally {
    await bundle.close();
    await fs.rm(tmpData, { recursive: true, force: true }).catch(() => {});
  }
});
