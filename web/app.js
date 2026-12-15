const STORAGE_KEY = "cloud_pi_agent_token";

const state = {
  token: localStorage.getItem(STORAGE_KEY) || "",
  authRequired: true,
  status: null,
  sessions: [],
  activeSessionId: null,
  activeSession: null,
  isStreaming: false,
  currentDir: ".",
  activeDrawerTab: "files",
  pendingApprovals: [],
  ws: null,
  wsReconnectTimer: null,
  // Live streaming turn UI state
  streamTurn: null,
};

// DOM refs
const $ = (id) => document.getElementById(id);
const authModal = $("auth-modal");
const authForm = $("auth-form");
const authTokenInput = $("auth-token-input");
const authError = $("auth-error");

const nsModal = $("new-session-modal");
const nsForm = $("new-session-form");
const nsTitle = $("ns-title");
const nsDriver = $("ns-driver");
const nsModel = $("ns-model");
const nsThinking = $("ns-thinking");
const nsError = $("ns-error");

const sidebar = $("sidebar");
const driverHealthBar = $("driver-health-bar");
const sessionListEl = $("session-list");
const wsDot = $("ws-dot");
const wsLabel = $("ws-label");

const activeTitleEl = $("active-session-title");
const activeMetaEl = $("active-sandbox-meta");
const activeModelSelect = $("active-model-select");
const activeThinkingSelect = $("active-thinking-select");
const btnToggleFiles = $("btn-toggle-files");

const chatMessagesEl = $("chat-messages");
const emptyStateEl = $("empty-state");
const composerForm = $("composer");
const promptInput = $("prompt-input");
const btnSend = $("btn-send");
const btnAbort = $("btn-abort");

const filesDrawer = $("files-drawer");
const filesBreadcrumb = $("files-breadcrumb");
const filesListEl = $("files-list");
const filePreview = $("file-preview");
const filePreviewName = $("file-preview-name");
const filePreviewContent = $("file-preview-content");
const scenarioCardsEl = $("scenario-cards");
const usageSummaryGrid = $("usage-summary-grid");
const auditListEl = $("audit-list");
const snapshotsListEl = $("snapshots-list");
const artifactStoreHint = $("artifact-store-hint");
const approvalBanner = $("approval-banner");
const memoryModal = $("memory-modal");
const memoryTextarea = $("memory-textarea");
const tasksModal = $("tasks-modal");
const tasksListEl = $("tasks-list");

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Lightweight safe Markdown renderer for assistant messages */
function renderMarkdown(md) {
  if (!md) return "";
  const codeBlocks = [];
  let text = String(md).replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push(`<pre><code class="lang-${escapeHtml(lang)}">${escapeHtml(code)}</code></pre>`);
    return `@@CODEBLOCK_${idx}@@`;
  });

  text = escapeHtml(text);
  // Inline code
  text = text.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  // Bold & Italic
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  // Headings
  text = text.replace(/^### (.+)$/gm, "<h4>$1</h4>");
  text = text.replace(/^## (.+)$/gm, "<h3>$1</h3>");
  text = text.replace(/^# (.+)$/gm, "<h2>$1</h2>");
  // Links
  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  // Paragraphs
  const paragraphs = text
    .split(/\n{2,}/)
    .map((block) => {
      const trimmed = block.trim();
      if (!trimmed) return "";
      if (/^<(h[2-4]|pre)/.test(trimmed) || /^@@CODEBLOCK_\d+@@$/.test(trimmed)) {
        return trimmed;
      }
      return `<p>${trimmed.replace(/\n/g, "<br/>")}</p>`;
    })
    .join("\n");

  return paragraphs.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] || "");
}

function formatBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function api(path, options = {}) {
  const headers = {
    ...(options.headers || {}),
  };
  if (state.token) {
    headers["Authorization"] = `Bearer ${state.token}`;
  }
  if (options.body && typeof options.body !== "string") {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(options.body);
  }
  const res = await fetch(path, { ...options, headers });
  if (res.status === 401 || res.status === 503) {
    const data = await res.json().catch(() => ({ error: "Unauthorized" }));
    showAuthModal(data.error);
    throw new Error(data.error || "Unauthorized");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function showAuthModal(msg = "") {
  authModal.classList.remove("hidden");
  if (msg) {
    authError.textContent = msg;
    authError.classList.remove("hidden");
  } else {
    authError.classList.add("hidden");
  }
  authTokenInput.focus();
}

function hideAuthModal() {
  authModal.classList.add("hidden");
  authError.classList.add("hidden");
}

function setWsStatus(status, label) {
  wsDot.className = `status-dot ${status}`;
  wsLabel.textContent = label;
}

function connectWs() {
  if (state.ws) {
    try {
      state.ws.close();
    } catch {}
    state.ws = null;
  }
  clearTimeout(state.wsReconnectTimer);

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const tokenParam = state.token ? `?token=${encodeURIComponent(state.token)}` : "";
  setWsStatus("connecting", "连接中...");

  const ws = new WebSocket(`${proto}//${location.host}/ws${tokenParam}`);
  state.ws = ws;

  ws.onopen = () => {
    setWsStatus("connected", "已连接");
    if (state.activeSessionId) {
      ws.send(JSON.stringify({ type: "subscribe", sessionId: state.activeSessionId }));
    }
  };

  ws.onmessage = (evt) => {
    let payload;
    try {
      payload = JSON.parse(evt.data);
    } catch {
      return;
    }
    handleWsMessage(payload);
  };

  ws.onclose = () => {
    setWsStatus("", "已断开");
    state.wsReconnectTimer = setTimeout(() => {
      if (!authModal.classList.contains("hidden")) return;
      connectWs();
    }, 2500);
  };
}

function handleWsMessage(msg) {
  if (msg.type === "approval_required" && msg.approval) {
    state.pendingApprovals.push(msg.approval);
    renderApprovals();
    return;
  }
  if (msg.type === "approval_resolved") {
    state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== msg.id);
    renderApprovals();
    return;
  }
  if (msg.type === "error") {
    appendSystemNotice(`错误: ${msg.message}`);
    setStreaming(false);
    return;
  }

  if (msg.sessionId !== state.activeSessionId) return;

  if (msg.type === "session_state") {
    setStreaming(Boolean(msg.state?.isStreaming));
    return;
  }

  if (msg.type !== "agent_event") return;
  const ev = msg.event;

  switch (ev.type) {
    case "agent_start":
      setStreaming(true);
      ensureStreamTurn();
      break;
    case "thinking_delta":
      ensureStreamTurn();
      appendThinkingDelta(ev.delta || "");
      break;
    case "text_delta":
      ensureStreamTurn();
      appendTextDelta(ev.delta || "");
      break;
    case "tool_start":
      ensureStreamTurn();
      upsertToolCard(ev.toolCallId, ev.toolName, ev.args, "running");
      break;
    case "tool_update":
      ensureStreamTurn();
      updateToolCardOutput(ev.toolCallId, ev.output || "");
      break;
    case "tool_end":
      ensureStreamTurn();
      finishToolCard(ev.toolCallId, ev.output || "", Boolean(ev.isError));
      if (!filesDrawer.classList.contains("hidden")) {
        refreshActiveDrawerTab();
      }
      break;
    case "error":
      appendSystemNotice(`Agent 错误: ${ev.message || "未知错误"}`);
      setStreaming(false);
      state.streamTurn = null;
      break;
    case "agent_end":
      setStreaming(false);
      state.streamTurn = null;
      if (!filesDrawer.classList.contains("hidden")) {
        refreshActiveDrawerTab();
      }
      break;
  }
}

function setStreaming(running) {
  state.isStreaming = running;
  btnAbort.classList.toggle("hidden", !running);
  btnSend.disabled = running || !state.activeSessionId;
  promptInput.disabled = !state.activeSessionId;
}

function scrollChatToBottom() {
  chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
}

function ensureStreamTurn() {
  if (state.streamTurn) return state.streamTurn;
  emptyStateEl.classList.add("hidden");

  const wrapper = document.createElement("div");
  wrapper.className = "msg assistant";
  wrapper.innerHTML = `<div class="msg-role">Assistant</div><div class="msg-bubble"><span class="streaming-placeholder">正在思考并调用工具...</span></div>`;
  const bubble = wrapper.querySelector(".msg-bubble");
  const placeholderEl = bubble.querySelector(".streaming-placeholder");
  chatMessagesEl.appendChild(wrapper);

  state.streamTurn = {
    wrapper,
    bubble,
    placeholderEl,
    thinkingEl: null,
    thinkingText: "",
    textEl: null,
    rawText: "",
    tools: new Map(),
  };
  scrollChatToBottom();
  return state.streamTurn;
}

function clearStreamPlaceholder(turn) {
  if (turn?.placeholderEl) {
    turn.placeholderEl.remove();
    turn.placeholderEl = null;
  }
}

function appendThinkingDelta(delta) {
  const turn = state.streamTurn;
  if (!turn) return;
  clearStreamPlaceholder(turn);
  if (!turn.thinkingEl) {
    const details = document.createElement("details");
    details.className = "thinking-box";
    details.innerHTML = `<summary>Thinking...</summary><pre></pre>`;
    turn.bubble.appendChild(details);
    turn.thinkingEl = details.querySelector("pre");
  }
  turn.thinkingText += delta;
  turn.thinkingEl.textContent = turn.thinkingText;
  scrollChatToBottom();
}

function appendTextDelta(delta) {
  const turn = state.streamTurn;
  if (!turn) return;
  clearStreamPlaceholder(turn);
  if (!turn.textEl) {
    const div = document.createElement("div");
    div.className = "assistant-text";
    turn.bubble.appendChild(div);
    turn.textEl = div;
  }
  turn.rawText += delta;
  turn.textEl.innerHTML = renderMarkdown(turn.rawText);
  scrollChatToBottom();
}

function previewArgs(args) {
  if (!args) return "";
  if (typeof args === "string") return args;
  if (args.command) return args.command;
  if (args.path) return args.path;
  try {
    return JSON.stringify(args);
  } catch {
    return "";
  }
}

function upsertToolCard(toolCallId, toolName, args, status) {
  const turn = state.streamTurn;
  if (!turn) return;
  clearStreamPlaceholder(turn);
  // Subsequent text should start a new text block below the tool card
  turn.textEl = null;
  turn.rawText = "";

  const details = document.createElement("details");
  details.className = "tool-card";
  details.open = true;
  details.innerHTML = `
    <summary>
      <span class="tool-left">
        <span class="tool-name">${escapeHtml(toolName)}</span>
        <span class="tool-args-preview">${escapeHtml(previewArgs(args))}</span>
      </span>
      <span class="tool-status ${status}">${status === "running" ? "运行中..." : status}</span>
    </summary>
    <div class="tool-body">
      <div class="tool-section-label">参数</div>
      <pre class="tool-args-pre">${escapeHtml(JSON.stringify(args ?? {}, null, 2))}</pre>
      <div class="tool-section-label">输出</div>
      <pre class="tool-out-pre"></pre>
    </div>
  `;
  turn.bubble.appendChild(details);
  turn.tools.set(toolCallId, {
    details,
    statusEl: details.querySelector(".tool-status"),
    outEl: details.querySelector(".tool-out-pre"),
  });
  scrollChatToBottom();
}

function updateToolCardOutput(toolCallId, output) {
  const turn = state.streamTurn;
  const card = turn?.tools.get(toolCallId);
  if (!card) return;
  card.outEl.textContent = output;
  scrollChatToBottom();
}

function finishToolCard(toolCallId, output, isError) {
  const turn = state.streamTurn;
  const card = turn?.tools.get(toolCallId);
  if (!card) return;
  card.statusEl.className = `tool-status ${isError ? "error" : "done"}`;
  card.statusEl.textContent = isError ? "失败" : "完成";
  if (output) {
    card.outEl.textContent = output;
  }
  card.details.open = isError;
  scrollChatToBottom();
}

function appendUserMessage(text) {
  emptyStateEl.classList.add("hidden");
  const wrapper = document.createElement("div");
  wrapper.className = "msg user";
  wrapper.innerHTML = `<div class="msg-role">You</div><div class="msg-bubble">${escapeHtml(text)}</div>`;
  chatMessagesEl.appendChild(wrapper);
  scrollChatToBottom();
}

function appendSystemNotice(text) {
  emptyStateEl.classList.add("hidden");
  const div = document.createElement("div");
  div.className = "error-text";
  div.textContent = text;
  chatMessagesEl.appendChild(div);
  scrollChatToBottom();
}

function renderHistory(messages) {
  chatMessagesEl.innerHTML = "";
  chatMessagesEl.appendChild(emptyStateEl);

  if (!messages || messages.length === 0) {
    emptyStateEl.classList.remove("hidden");
    return;
  }

  emptyStateEl.classList.add("hidden");

  for (const m of messages) {
    if (m.role === "user") {
      appendUserMessage(m.text || "");
    } else if (m.role === "assistant") {
      const wrapper = document.createElement("div");
      wrapper.className = "msg assistant";
      const bubble = document.createElement("div");
      bubble.className = "msg-bubble";
      wrapper.innerHTML = `<div class="msg-role">Assistant</div>`;
      wrapper.appendChild(bubble);

      if (m.thinking) {
        const d = document.createElement("details");
        d.className = "thinking-box";
        d.innerHTML = `<summary>Thinking</summary><pre>${escapeHtml(m.thinking)}</pre>`;
        bubble.appendChild(d);
      }
      if (m.tools && m.tools.length) {
        for (const t of m.tools) {
          const d = document.createElement("details");
          d.className = "tool-card";
          d.innerHTML = `
            <summary>
              <span class="tool-left">
                <span class="tool-name">${escapeHtml(t.name)}</span>
                <span class="tool-args-preview">${escapeHtml(previewArgs(t.args))}</span>
              </span>
              <span class="tool-status ${t.isError ? "error" : "done"}">${t.isError ? "失败" : "完成"}</span>
            </summary>
            <div class="tool-body">
              <div class="tool-section-label">参数</div>
              <pre>${escapeHtml(JSON.stringify(t.args ?? {}, null, 2))}</pre>
              ${t.output ? `<div class="tool-section-label">输出</div><pre>${escapeHtml(t.output)}</pre>` : ""}
            </div>
          `;
          bubble.appendChild(d);
        }
      }
      if (m.text) {
        const textDiv = document.createElement("div");
        textDiv.innerHTML = renderMarkdown(m.text);
        bubble.appendChild(textDiv);
      }
      chatMessagesEl.appendChild(wrapper);
    }
  }
  scrollChatToBottom();
}

function renderDriverHealth() {
  if (!state.status?.drivers) return;
  driverHealthBar.innerHTML = "";
  for (const [name, info] of Object.entries(state.status.drivers)) {
    const pill = document.createElement("span");
    pill.className = `driver-pill ${info.ok ? "ok" : ""}`;
    pill.title = info.details;
    pill.innerHTML = `<span class="dot"></span>${escapeHtml(name)}`;
    driverHealthBar.appendChild(pill);
  }
}

function populateModelSelect(selectEl, selectedKey) {
  selectEl.innerHTML = "";
  const models = state.status?.models || [];
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = `${m.provider}::${m.id}`;
    opt.textContent = `${m.provider} / ${m.name || m.id}${m.configured ? "" : " (未配Key)"}`;
    if (opt.value === selectedKey) opt.selected = true;
    selectEl.appendChild(opt);
  }
}

function renderSessionList() {
  sessionListEl.innerHTML = "";
  if (state.sessions.length === 0) {
    sessionListEl.innerHTML = `<div class="muted" style="padding:12px;font-size:12px;">暂无会话，点击右上角「+ 新建」</div>`;
    return;
  }

  for (const s of state.sessions) {
    const item = document.createElement("div");
    item.className = `session-item ${s.id === state.activeSessionId ? "active" : ""}`;
    item.innerHTML = `
      <div class="session-item-info">
        <div class="session-item-title">${escapeHtml(s.title)}</div>
        <div class="session-item-sub">
          <span class="badge">${escapeHtml(s.sandbox.driver)}</span>
          <span>${escapeHtml(s.model)}</span>
        </div>
      </div>
      <button class="session-delete-btn" title="删除会话">✕</button>
    `;

    item.addEventListener("click", (e) => {
      if (e.target.closest(".session-delete-btn")) return;
      selectSession(s.id);
      sidebar.classList.remove("open");
    });

    item.querySelector(".session-delete-btn").addEventListener("click", async (e) => {
      e.stopPropagation();
      if (!confirm(`确定删除会话「${s.title}」并销毁其沙箱？`)) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(s.id)}?removeFiles=true`, { method: "DELETE" });
        if (state.activeSessionId === s.id) {
          state.activeSessionId = null;
          state.activeSession = null;
          updateActiveSessionUI();
        }
        await refreshSessions();
      } catch (err) {
        alert(err.message);
      }
    });

    sessionListEl.appendChild(item);
  }
}

function updateActiveSessionUI() {
  const s = state.activeSession;
  if (!s) {
    activeTitleEl.textContent = "未选择会话";
    activeMetaEl.textContent = "点击左侧「+ 新建」启动一个隔离沙箱";
    activeModelSelect.classList.add("hidden");
    activeThinkingSelect.classList.add("hidden");
    btnToggleFiles.classList.add("hidden");
    filesDrawer.classList.add("hidden");
    setStreaming(false);
    renderHistory([]);
    return;
  }

  activeTitleEl.textContent = s.title;
  activeMetaEl.textContent = `${s.sandbox.driver} • ${s.sandbox.os} (${s.sandbox.shell}) • ${s.sandbox.id}`;
  activeModelSelect.classList.remove("hidden");
  activeThinkingSelect.classList.remove("hidden");
  btnToggleFiles.classList.remove("hidden");

  populateModelSelect(activeModelSelect, `${s.provider}::${s.model}`);
  activeThinkingSelect.value = s.thinkingLevel || "off";

  setStreaming(Boolean(s.isStreaming));
  renderHistory(s.messages || []);
}

async function refreshSessions() {
  const data = await api("/api/sessions");
  state.sessions = data.sessions || [];
  renderSessionList();
}

async function selectSession(id) {
  const data = await api(`/api/sessions/${encodeURIComponent(id)}`);
  state.activeSessionId = id;
  state.activeSession = data.session;
  state.streamTurn = null;
  state.currentDir = ".";
  renderSessionList();
  updateActiveSessionUI();

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "subscribe", sessionId: id }));
  }
  if (!filesDrawer.classList.contains("hidden")) {
    await refreshActiveDrawerTab();
  }
}

function renderScenarios() {
  if (!scenarioCardsEl) return;
  const scenarios = state.status?.scenarios || [];
  scenarioCardsEl.innerHTML = "";
  for (const sc of scenarios) {
    const card = document.createElement("div");
    card.className = "scenario-card";
    card.innerHTML = `
      <div class="scenario-cat">${escapeHtml(sc.category)}</div>
      <div class="scenario-title">${escapeHtml(sc.name)}</div>
      <div class="scenario-desc">${escapeHtml(sc.description)}</div>
    `;
    card.addEventListener("click", () => launchScenario(sc.id));
    scenarioCardsEl.appendChild(card);
  }
}

async function launchScenario(scenarioId) {
  try {
    if (!state.activeSessionId) {
      const created = await api("/api/sessions", { method: "POST", body: {} });
      await refreshSessions();
      await selectSession(created.session.id);
    }
    const res = await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/load-scenario`, {
      method: "POST",
      body: { scenarioId },
    });
    await refreshSessions();
    await selectSession(state.activeSessionId);
    filesDrawer.classList.remove("hidden");
    switchDrawerTab("files");
    promptInput.value = res.scenario.suggestedPrompt || "";
    promptInput.dispatchEvent(new Event("input"));
    promptInput.focus();
  } catch (err) {
    appendSystemNotice(`加载演示场景失败: ${err.message}`);
  }
}

function switchDrawerTab(tab) {
  state.activeDrawerTab = tab;
  document.querySelectorAll(".drawer-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === tab);
  });
  $("tab-files").classList.toggle("hidden", tab !== "files");
  $("tab-audit").classList.toggle("hidden", tab !== "audit");
  $("tab-snapshots").classList.toggle("hidden", tab !== "snapshots");
  refreshActiveDrawerTab();
}

async function refreshActiveDrawerTab() {
  if (!state.activeSessionId) return;
  if (state.activeDrawerTab === "files") {
    await loadFiles(state.currentDir);
  } else if (state.activeDrawerTab === "audit") {
    await loadAudit();
  } else if (state.activeDrawerTab === "snapshots") {
    await loadSnapshots();
  }
}

async function loadAudit() {
  if (!state.activeSessionId) return;
  auditListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">加载中...</div>`;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/audit`);
    const u = data.usage || { turns: 0, totalTokens: 0, costUsd: 0 };
    usageSummaryGrid.innerHTML = `
      <div class="usage-card"><div class="usage-label">Turns</div><div class="usage-val">${u.turns}</div></div>
      <div class="usage-card"><div class="usage-label">Tokens</div><div class="usage-val">${u.totalTokens}</div></div>
      <div class="usage-card"><div class="usage-label">Cost ($)</div><div class="usage-val">${Number(u.costUsd || 0).toFixed(4)}</div></div>
    `;
    const logs = data.logs || [];
    if (logs.length === 0) {
      auditListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">暂无操作审计记录</div>`;
      return;
    }
    auditListEl.innerHTML = logs
      .map(
        (l) => `
      <div class="audit-row">
        <div class="audit-top">
          <span><strong>${escapeHtml(l.toolName)}</strong> (${l.durationMs}ms)</span>
          <span class="tool-status ${l.status === "ok" ? "done" : "error"}">${escapeHtml(l.status)}</span>
        </div>
        <div class="audit-summary">${escapeHtml(l.summary)}</div>
      </div>`,
      )
      .join("");
  } catch (err) {
    auditListEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

async function loadSnapshots() {
  if (!state.activeSessionId) return;
  if (artifactStoreHint) {
    artifactStoreHint.textContent = `当前后端: ${state.status?.artifactStore || "local"}（支持切换 S3 / MinIO）`;
  }
  snapshotsListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">加载中...</div>`;
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/snapshots`);
    const snaps = data.snapshots || [];
    if (snaps.length === 0) {
      snapshotsListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">暂无快照，点击右上角「+ 立即快照」归档当前工作区</div>`;
      return;
    }
    snapshotsListEl.innerHTML = snaps
      .map(
        (s) => `
      <div class="snap-card">
        <div class="snap-id">${escapeHtml(s.id)}</div>
        <div class="snap-meta">${s.fileCount} files • ${formatBytes(s.totalBytes)} • ${escapeHtml(s.store)}</div>
        <div class="snap-meta">sha256: ${escapeHtml(s.sha256.slice(0, 16))}...</div>
      </div>`,
      )
      .join("");
  } catch (err) {
    snapshotsListEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

async function loadFiles(dirPath = ".") {
  if (!state.activeSessionId) return;
  state.currentDir = dirPath;
  renderBreadcrumb(dirPath);
  filesListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">加载中...</div>`;

  try {
    const data = await api(
      `/api/sessions/${encodeURIComponent(state.activeSessionId)}/files?path=${encodeURIComponent(dirPath)}`,
    );
    const entries = data.entries || [];
    if (entries.length === 0) {
      filesListEl.innerHTML = `<div class="muted" style="padding:10px;font-size:12px;">目录为空</div>`;
      return;
    }

    filesListEl.innerHTML = "";
    for (const entry of entries) {
      const row = document.createElement("div");
      row.className = "file-row";
      row.innerHTML = `
        <span class="file-row-name">${entry.type === "directory" ? "📁" : "📄"} ${escapeHtml(entry.name)}</span>
        <span class="file-row-size">${entry.type === "directory" ? "" : formatBytes(entry.size)}</span>
      `;
      row.addEventListener("click", () => {
        if (entry.type === "directory") {
          loadFiles(entry.path);
        } else {
          previewFile(entry.path);
        }
      });
      filesListEl.appendChild(row);
    }
  } catch (err) {
    filesListEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

function renderBreadcrumb(dirPath) {
  filesBreadcrumb.innerHTML = "";
  const rootBtn = document.createElement("button");
  rootBtn.className = "crumb-btn";
  rootBtn.textContent = "/workspace";
  rootBtn.addEventListener("click", () => loadFiles("."));
  filesBreadcrumb.appendChild(rootBtn);

  if (dirPath && dirPath !== ".") {
    const parts = dirPath.split("/").filter(Boolean);
    let acc = "";
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      const sep = document.createElement("span");
      sep.textContent = "/";
      filesBreadcrumb.appendChild(sep);

      const btn = document.createElement("button");
      btn.className = "crumb-btn";
      btn.textContent = part;
      const target = acc;
      btn.addEventListener("click", () => loadFiles(target));
      filesBreadcrumb.appendChild(btn);
    }
  }
}

async function previewFile(filePath) {
  if (!state.activeSessionId) return;
  filePreview.classList.remove("hidden");
  filePreviewName.textContent = filePath;
  filePreviewContent.textContent = "加载中...";
  try {
    const data = await api(
      `/api/sessions/${encodeURIComponent(state.activeSessionId)}/file?path=${encodeURIComponent(filePath)}`,
    );
    filePreviewContent.textContent = data.content;
  } catch (err) {
    filePreviewContent.textContent = `无法读取文件: ${err.message}`;
  }
}

async function sendPrompt(text) {
  const trimmed = text.trim();
  if (!trimmed) return;

  if (!state.activeSessionId) {
    // Auto-create default session if none active
    const created = await api("/api/sessions", {
      method: "POST",
      body: { title: trimmed.slice(0, 28) },
    });
    await refreshSessions();
    await selectSession(created.session.id);
  }

  appendUserMessage(trimmed);
  state.streamTurn = null;
  setStreaming(true);

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "prompt", sessionId: state.activeSessionId, text: trimmed }));
  } else {
    try {
      await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/prompt`, {
        method: "POST",
        body: { prompt: trimmed },
      });
    } catch (err) {
      appendSystemNotice(err.message);
      setStreaming(false);
    }
  }
}

async function bootstrap() {
  const healthRes = await fetch("/api/health");
  const health = await healthRes.json();
  state.authRequired = health.authRequired;

  if (state.authRequired && !state.token) {
    showAuthModal();
    return;
  }

  try {
    state.status = await api("/api/status");
    state.pendingApprovals = state.status.pendingApprovals || [];
    hideAuthModal();
    renderDriverHealth();
    renderScenarios();
    renderApprovals();
    await refreshSessions();
    connectWs();
    if (state.sessions.length > 0) {
      await selectSession(state.sessions[0].id);
    }
  } catch {
    // Auth modal already shown
  }
}

function renderApprovals() {
  if (!approvalBanner) return;
  if (!state.pendingApprovals.length) {
    approvalBanner.classList.add("hidden");
    approvalBanner.innerHTML = "";
    return;
  }
  approvalBanner.classList.remove("hidden");
  approvalBanner.innerHTML = state.pendingApprovals
    .map(
      (a) => `
    <div class="approval-item">
      <div>
        <div><strong>⚠ 高危命令等待审批</strong> <span class="muted">(${escapeHtml(a.reason)})</span></div>
        <div class="approval-cmd">${escapeHtml(a.command)}</div>
      </div>
      <div class="approval-actions">
        <button class="btn btn-primary btn-xs" data-approve="${escapeHtml(a.id)}">允许执行</button>
        <button class="btn btn-danger btn-xs" data-reject="${escapeHtml(a.id)}">拒绝</button>
      </div>
    </div>`,
    )
    .join("");

  approvalBanner.querySelectorAll("[data-approve]").forEach((btn) => {
    btn.addEventListener("click", () => decideApproval(btn.getAttribute("data-approve"), true));
  });
  approvalBanner.querySelectorAll("[data-reject]").forEach((btn) => {
    btn.addEventListener("click", () => decideApproval(btn.getAttribute("data-reject"), false));
  });
}

async function decideApproval(id, approved) {
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}/decision`, {
      method: "POST",
      body: { approved },
    });
    state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== id);
    renderApprovals();
  } catch (err) {
    appendSystemNotice(`审批操作失败: ${err.message}`);
  }
}

async function openMemoryModal() {
  try {
    const data = await api("/api/memory");
    memoryTextarea.value = data.content || "";
    memoryModal.classList.remove("hidden");
  } catch (err) {
    alert(err.message);
  }
}

async function loadTasks() {
  tasksListEl.innerHTML = `<div class="muted" style="font-size:12px;">加载中...</div>`;
  try {
    const data = await api("/api/tasks");
    const tasks = data.tasks || [];
    if (!tasks.length) {
      tasksListEl.innerHTML = `<div class="muted" style="font-size:12px;">暂无后台定时任务</div>`;
      return;
    }
    tasksListEl.innerHTML = tasks
      .map(
        (t) => `
      <div class="task-row">
        <div class="task-row-head">
          <strong>${escapeHtml(t.name)}</strong>
          <div class="task-row-actions">
            <button class="btn btn-ghost btn-xs" data-task-toggle="${escapeHtml(t.id)}" data-enabled="${t.enabled ? "1" : "0"}">${t.enabled ? "暂停" : "启用"}</button>
            <button class="btn btn-ghost btn-xs" data-task-run="${escapeHtml(t.id)}">立即执行</button>
            <button class="btn btn-danger btn-xs" data-task-del="${escapeHtml(t.id)}">删除</button>
          </div>
        </div>
        <div class="muted" style="margin-top:4px;font-family:var(--mono);font-size:11px;">
          周期: ${t.intervalSeconds}s • 状态: ${escapeHtml(t.lastStatus)} ${t.lastRunAt ? `• 上次: ${escapeHtml(t.lastRunAt.slice(0, 19))}` : ""}
        </div>
        <div style="margin-top:4px;">${escapeHtml(t.prompt)}</div>
      </div>`,
      )
      .join("");

    tasksListEl.querySelectorAll("[data-task-toggle]").forEach((b) => {
      b.addEventListener("click", async () => {
        const id = b.getAttribute("data-task-toggle");
        const nextEnabled = b.getAttribute("data-enabled") !== "1";
        await api(`/api/tasks/${encodeURIComponent(id)}`, { method: "PATCH", body: { enabled: nextEnabled } });
        await loadTasks();
      });
    });
    tasksListEl.querySelectorAll("[data-task-run]").forEach((b) => {
      b.addEventListener("click", async () => {
        const id = b.getAttribute("data-task-run");
        await api(`/api/tasks/${encodeURIComponent(id)}/run`, { method: "POST" });
        await loadTasks();
      });
    });
    tasksListEl.querySelectorAll("[data-task-del]").forEach((b) => {
      b.addEventListener("click", async () => {
        const id = b.getAttribute("data-task-del");
        await api(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
        await loadTasks();
      });
    });
  } catch (err) {
    tasksListEl.innerHTML = `<div class="error-text">${escapeHtml(err.message)}</div>`;
  }
}

// Event Listeners
authForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  state.token = authTokenInput.value.trim();
  localStorage.setItem(STORAGE_KEY, state.token);
  await bootstrap();
});

$("btn-logout").addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  state.token = "";
  showAuthModal("请输入新的 ACCESS_TOKEN");
});

$("btn-toggle-sidebar").addEventListener("click", () => {
  sidebar.classList.toggle("open");
});

$("btn-new-session").addEventListener("click", () => {
  nsError.classList.add("hidden");
  nsTitle.value = "";
  nsDriver.innerHTML = "";
  const drivers = state.status?.drivers || {};
  for (const [name, info] of Object.entries(drivers)) {
    const opt = document.createElement("option");
    opt.value = name;
    opt.textContent = `${name} — ${info.ok ? "可用" : "未就绪"} (${info.details})`;
    if (name === state.status?.defaultDriver) opt.selected = true;
    nsDriver.appendChild(opt);
  }
  populateModelSelect(
    nsModel,
    `${state.status?.defaultProvider || ""}::${state.status?.defaultModel || ""}`,
  );
  nsThinking.value = state.status?.defaultThinkingLevel || "off";
  nsModal.classList.remove("hidden");
});

$("ns-cancel").addEventListener("click", () => nsModal.classList.add("hidden"));

nsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  nsError.classList.add("hidden");
  const [provider, model] = (nsModel.value || "::").split("::");
  try {
    const res = await api("/api/sessions", {
      method: "POST",
      body: {
        title: nsTitle.value.trim() || undefined,
        driver: nsDriver.value,
        provider: provider || undefined,
        model: model || undefined,
        thinkingLevel: nsThinking.value,
      },
    });
    nsModal.classList.add("hidden");
    await refreshSessions();
    await selectSession(res.session.id);
    sidebar.classList.remove("open");
  } catch (err) {
    nsError.textContent = err.message;
    nsError.classList.remove("hidden");
  }
});

activeModelSelect.addEventListener("change", async () => {
  if (!state.activeSessionId) return;
  const [provider, model] = activeModelSelect.value.split("::");
  try {
    await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}`, {
      method: "PATCH",
      body: { provider, model },
    });
    await refreshSessions();
  } catch (err) {
    appendSystemNotice(`切换模型失败: ${err.message}`);
  }
});

activeThinkingSelect.addEventListener("change", async () => {
  if (!state.activeSessionId) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}`, {
      method: "PATCH",
      body: { thinkingLevel: activeThinkingSelect.value },
    });
  } catch (err) {
    appendSystemNotice(`切换思考深度失败: ${err.message}`);
  }
});

btnToggleFiles.addEventListener("click", async () => {
  filesDrawer.classList.toggle("hidden");
  if (!filesDrawer.classList.contains("hidden")) {
    await refreshActiveDrawerTab();
  }
});

document.querySelectorAll(".drawer-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.getAttribute("data-tab");
    if (tab) switchDrawerTab(tab);
  });
});

$("btn-refresh-files").addEventListener("click", () => loadFiles(state.currentDir));
$("btn-refresh-audit").addEventListener("click", () => loadAudit());
$("btn-create-snapshot").addEventListener("click", async () => {
  if (!state.activeSessionId) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/snapshot`, { method: "POST" });
    await loadSnapshots();
  } catch (err) {
    alert(`快照归档失败: ${err.message}`);
  }
});
$("btn-close-preview").addEventListener("click", () => filePreview.classList.add("hidden"));

composerForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = promptInput.value;
  if (!text.trim() || state.isStreaming) return;
  promptInput.value = "";
  promptInput.style.height = "auto";
  await sendPrompt(text);
});

promptInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    composerForm.requestSubmit();
  }
});

promptInput.addEventListener("input", () => {
  promptInput.style.height = "auto";
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
});

btnAbort.addEventListener("click", async () => {
  if (!state.activeSessionId) return;
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify({ type: "abort", sessionId: state.activeSessionId }));
  } else {
    await api(`/api/sessions/${encodeURIComponent(state.activeSessionId)}/abort`, { method: "POST" });
  }
});

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    const prompt = chip.getAttribute("data-prompt");
    if (prompt) sendPrompt(prompt);
  });
});

$("btn-open-memory").addEventListener("click", openMemoryModal);
$("memory-close").addEventListener("click", () => memoryModal.classList.add("hidden"));
$("memory-save").addEventListener("click", async () => {
  try {
    await api("/api/memory", { method: "PUT", body: { content: memoryTextarea.value } });
    memoryModal.classList.add("hidden");
  } catch (err) {
    alert(`保存失败: ${err.message}`);
  }
});

$("btn-open-tasks").addEventListener("click", async () => {
  tasksModal.classList.remove("hidden");
  await loadTasks();
});
$("tasks-close").addEventListener("click", () => tasksModal.classList.add("hidden"));
$("task-create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await api("/api/tasks", {
      method: "POST",
      body: {
        name: $("task-name").value.trim(),
        intervalSeconds: Number($("task-interval").value || 3600),
        prompt: $("task-prompt").value.trim(),
        sessionId: state.activeSessionId || undefined,
      },
    });
    $("task-name").value = "";
    $("task-prompt").value = "";
    await loadTasks();
  } catch (err) {
    alert(`创建失败: ${err.message}`);
  }
});

bootstrap();
