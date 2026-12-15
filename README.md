# Cloud Pi Agent

基于 **`@earendil-works/pi-coding-agent` (Pi Agent)** 构建的自托管安全沙箱 AI 工作站：
- **手机/桌面随时远程干活**：内置响应式 Web 控制台 + HTTP/WebSocket API + Bearer Token 鉴权，支持局域网直连或配合 **Tailscale** 加密内网外网随时访问。
- **个人常驻 Bot 核心能力**：支持跨会话长期记忆（`MEMORY.md`）、SQLite 后台定时任务（Scheduler）与高危命令二次审批（Human-in-the-Loop）。
- **控制面与执行面分离，平滑上云**：将 Pi Agent 官方内置工具（`read` / `write` / `edit` / `bash` / `ls`）全部路由到统一的 `SandboxInstance` 抽象层（`local` / `docker` / `cloud`），宿主机 LLM / AWS 凭证永不注入沙箱。

---

## 架构概览

```text
手机 / 桌面浏览器 / CLI (局域网 Wi-Fi 或 Tailscale 加密内网)
       │  HTTP REST + WebSocket (Bearer / Query Token 鉴权)
       ▼
Control Plane Server (Node.js + Express + ws)
 ├── Pi Agent Runtime (@earendil-works/pi-coding-agent + pi-ai)
 │    ├── 多模型路由 (Amazon Bedrock / Gemini / Anthropic / OpenAI / 自定义兼容接口)
 │    ├── 跨会话长期记忆 (data/MEMORY.md 自动注入上下文 + memory_update 工具)
 │    ├── 高危命令二次审批 (ApprovalManager 拦截 rm -rf / git push / 外部写请求等)
 │    └── 沙箱工具桥接 (read / write / edit / bash / ls -> SandboxInstance)
 ├── Storage, Scheduling & Observability
 │    ├── SQLite 持久化库 (sessions / audit_logs / usage_records / scheduled_tasks)
 │    ├── 后台定时任务调度器 (TaskScheduler 周期执行与手动触发)
 │    └── 可插拔快照归档 (LocalArtifactStore / S3ArtifactStore via AWS SigV4)
 ├── Built-in Demo Scenarios
 │    ├── 微服务 502 故障根因排查 (AIOps Log Triage)
 │    └── 云账单成本异常分析 (Cloud FinOps Audit)
 └── Pluggable Sandbox Manager
      ├── local  : 路径与软链接防逃逸 + 密钥/AWS凭证环境变量剥离 + 超时/输出截断
      ├── docker : 每会话独立加固容器 (--cap-drop=ALL / 内存/CPU/PID/网络限额)
      └── cloud  : 远端云沙箱 HTTP 适配器 (可替换为 MicroVM / E2B / Daytona / K8s)
```

> 完整的 AWS Well-Architected 上云方案与参考 Terraform 模板见 [`docs/AWS-ARCHITECTURE.md`](docs/AWS-ARCHITECTURE.md) 和 [`infra/terraform/`](infra/terraform/)。

---

## 快速开始（局域网本地沙箱）

### 1. 配置 `.env`

复制环境变量模板：

```bash
cp .env.example .env
```

编辑 `.env`，至少配置：
1. `ACCESS_TOKEN`：局域网访问令牌（强烈建议修改为随机强密码）。
2. 至少一个模型厂商的 API Key，例如 `ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY`，或配置 `CUSTOM_OPENAI_BASE_URL` + `CUSTOM_OPENAI_MODEL_ID` 接入本地 Ollama / vLLM / 中转站。

### 2. 安装依赖并启动

```bash
npm install
npm run dev
```

启动后终端会自动打印所有局域网访问地址，例如：

```text
Access URLs:
  -> http://localhost:8787
  -> http://192.168.1.100:8787
```

同一局域网下的电脑或手机浏览器直接打开 `http://<你的局域网IP>:8787`，输入 `.env` 中的 `ACCESS_TOKEN` 即可使用。

> **外网远程访问（推荐 Tailscale，无需公网 IP）**：
> 在主机与手机端均安装 [Tailscale](https://tailscale.com/) 并登录同一账号后，启动服务时终端会自动识别并打印 `[Tailscale] http://100.x.x.x:8787` 地址，外出用 5G 即可通过点对点加密内网安全访问。
>
> **Windows 防火墙提示**：如果局域网内其他设备连不上 `8787` 端口，可在 Windows 防火墙中放行 TCP `8787` 入站规则（专用网络）。

---

## 演进阶段 2：局域网 Docker 容器沙箱

在装有 Docker 的 Linux/macOS/Windows (WSL2) 主机上：

```bash
# 1. 构建轻量隔离沙箱镜像
docker compose build sandbox-image

# 2. 修改 .env 中的 SANDBOX_DRIVER=docker
# 3. 如需容器化运行控制面，在 docker-compose.yml 中取消挂载 /var/run/docker.sock 的注释
docker compose up -d agent-server
```

每个会话会自动拉起一个独立的非 root 容器（默认 `--cap-drop=ALL`、`--security-opt no-new-privileges`、`1G` 内存、`1.0` CPU、`256` PID 上限），删除会话时自动回收容器。

---

## 演进阶段 3：接入云端沙箱（E2B / Daytona / Modal / K8s）

沙箱接口定义在 [`src/sandbox/types.ts`](src/sandbox/types.ts)（只需实现 7 个方法：`readFile`、`readFileBuffer`、`writeFile`、`deletePath`、`listDir`、`stat`、`exec`、`destroy`）：

- **方式 A（开箱即用远端网关）**：设置 `SANDBOX_DRIVER=cloud` 与 `CLOUD_SANDBOX_API_URL` / `CLOUD_SANDBOX_API_KEY`，直接使用 [`src/sandbox/cloud-driver.ts`](src/sandbox/cloud-driver.ts) 约定的 REST 协议对接你的云端沙箱网关。
- **方式 B（直连 E2B / Daytona SDK）**：在 `src/sandbox/` 中新增一个 `e2b-driver.ts` 实现 `SandboxDriver`，并在 [`src/sandbox/manager.ts`](src/sandbox/manager.ts) 注册即可，**Pi Agent 运行时与 Web UI 无需改动任何代码**。

---

## HTTP & WebSocket API 速查

所有 `/api/*`（除 `/api/health`）均需携带 `Authorization: Bearer <ACCESS_TOKEN>`（或 `x-access-token` 请求头）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康检查（免鉴权），返回是否开启鉴权与局域网地址 |
| `GET` | `/api/status` | 获取沙箱驱动状态、模型目录与默认配置 |
| `GET` | `/api/sessions` | 列出所有活跃会话 |
| `POST` | `/api/sessions` | 创建会话 `{ title?, driver?, provider?, model?, thinkingLevel? }` |
| `GET` | `/api/sessions/:id` | 获取会话详情、沙箱信息与消息历史 |
| `PATCH` | `/api/sessions/:id` | 动态切换模型、思考深度或重命名会话 |
| `DELETE` | `/api/sessions/:id?removeFiles=true` | 销毁会话与对应沙箱 |
| `POST` | `/api/sessions/:id/prompt` | 发送指令 `{ prompt, wait?: boolean }`（`wait: true` 同步等待完成） |
| `POST` | `/api/sessions/:id/abort` | 中止当前正在运行的 Agent 回合 |
| `GET` | `/api/sessions/:id/files?path=.` | 列出沙箱目录内容 |
| `GET` | `/api/sessions/:id/file?path=...` | 读取沙箱文件内容 |
| `PUT` | `/api/sessions/:id/file` | 写入沙箱文件 `{ path, content }` |
| `DELETE` | `/api/sessions/:id/file?path=...` | 删除沙箱文件或目录 |
| `POST` | `/api/sessions/:id/exec` | 直接在沙箱内执行命令 `{ command, cwd?, timeoutMs? }` |
| `GET` | `/api/sessions/:id/audit` | 查询会话操作审计日志与 Token / 成本统计 |
| `POST` | `/api/sessions/:id/snapshot` | 将当前沙箱工作区归档快照到本地或 S3 |
| `GET` | `/api/sessions/:id/snapshots` | 列出该会话的历史快照（含 SHA-256 校验值） |
| `GET` | `/api/scenarios` | 获取内置企业 PoC 演示场景列表 |
| `POST` | `/api/sessions/:id/load-scenario` | 一键向沙箱注入 PoC 样例文件 `{ scenarioId }` |
| `GET` | `/api/metrics` | 获取全局会话数、审计事件数、错误数与 Token/成本汇总 |
| `GET/PUT` | `/api/memory` | 读取或更新跨会话长期记忆 (`MEMORY.md`) |
| `GET` | `/api/approvals` | 查询待审批的高危命令列表 |
| `POST` | `/api/approvals/:id/decision` | 批准或拒绝高危命令 `{ approved: true/false }` |
| `GET/POST` | `/api/tasks` | 列出或创建后台定时任务 `{ name, prompt, intervalSeconds }` |
| `PATCH/DELETE` | `/api/tasks/:id` | 启用/暂停或删除后台定时任务 |
| `POST` | `/api/tasks/:id/run` | 立即手动触发一次定时任务 |
| `WS` | `/ws?token=<ACCESS_TOKEN>` | 实时订阅、流式推送与高危审批通知（`subscribe` / `prompt` / `abort`） |

---

## 开发与测试

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run build       # 编译到 dist/
npm test            # 运行本地沙箱安全与服务端集成测试
npm start           # 生产模式运行
```
