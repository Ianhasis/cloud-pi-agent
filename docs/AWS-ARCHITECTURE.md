# Cloud Pi Agent — AWS Well-Architected 上云架构方案

本文档展示如何将当前的 **局域网单机 PoC（Cloud Pi Agent）** 平滑演进为 **AWS 生产级云原生沙箱 Agent 架构**，供客户方案评审与技术 Workshop 使用。

---

## 1. 本地原型 vs. AWS 生产架构 1:1 映射

| 逻辑模块 | 当前代码实现（局域网 PoC） | AWS 生产目标服务 | 选型理由（Trade-off） |
| --- | --- | --- | --- |
| **接入层与鉴权** | Express + WebSocket + `ACCESS_TOKEN` | **ALB + Amazon Cognito (OIDC/SSO)** | ALB 原生支持 HTTPS/WSS 与健康检查；Cognito 替代静态 Token，实现企业单点登录与 JWT 鉴权。 |
| **控制面服务** | Node.js 单实例 (`src/server/app.ts`) | **Amazon ECS on Fargate**（Private Subnet） | Serverless 容器免运维底层 EC2，天然配合 Auto Scaling 水平扩展。 |
| **模型推理** | `pi-ai` 多模型路由（支持 `amazon-bedrock`） | **Amazon Bedrock（经由 VPC Interface Endpoint）** | 使用 ECS Task IAM Role 鉴权（无静态 AK/SK），且推理流量走 AWS 骨干网私网直连，不出公网。 |
| **沙箱执行面** | `local` / `docker` / `cloud` 驱动抽象 | **独立隔离层（Fargate Task / Firecracker MicroVM / Bedrock AgentCore）** | 控制面与执行面物理隔离，高安全场景用 MicroVM 避免多租户共享宿主机内核。 |
| **元数据与审计库** | Node 内置 SQLite (`src/storage/database.ts`) | **Amazon RDS for PostgreSQL (Multi-AZ)** | 当前 3 张表（`sessions` / `audit_logs` / `usage_records`）可直接迁移至 RDS，获得自动备份与跨可用区高可用。 |
| **工作区产物与快照** | `LocalArtifactStore` / `S3ArtifactStore` | **Amazon S3（经由 VPC Gateway Endpoint）** | 免费 VPC Gateway Endpoint 避免 S3 流量经过 NAT Gateway 产生高额流量费，配合生命周期规则降本。 |
| **多实例事件同步** | 单机内存 `Set<Listener>` | **Amazon ElastiCache (Redis Pub/Sub)** | 多副本 ECS 节点间同步 WebSocket 流式事件，支持断线重连。 |
| **可观测性** | `/api/metrics` + SQLite 审计表 | **Amazon CloudWatch + AWS X-Ray (OTel)** | 统一汇聚控制面日志、工具耗时指标与 Bedrock Token 费用告警。 |

---

## 2. AWS 生产网络与安全边界架构图

```mermaid
flowchart TB
    User["企业用户 / 浏览器 / CLI"] -->|HTTPS / WSS| ALB["Application Load Balancer<br/>(Public Subnet)"]

    subgraph VPC["Amazon VPC (10.0.0.0/16)"]
        subgraph PubSub["Public Subnets (Multi-AZ)"]
            ALB
            NAT["NAT Gateway<br/>(受控出网)"]
        end

        subgraph AppSub["Private App Subnets (Multi-AZ)"]
            ECS["ECS Fargate: Control Plane<br/>(Pi Agent Runtime + IAM Task Role)"]
            Redis["ElastiCache Redis<br/>(WS 事件总线)"]
        end

        subgraph SandboxSub["Isolated Sandbox Subnets"]
            SB["隔离执行沙箱<br/>(MicroVM / 独立容器<br/>无 IAM 凭证 / 禁访问 IMDS)"]
        end

        subgraph DataSub["Private Data Subnets"]
            RDS["RDS PostgreSQL<br/>(sessions / audit_logs / usage)"]
        end

        VPCE_S3["VPC Gateway Endpoint<br/>(S3 - 免费私网)"]
        VPCE_BR["VPC Interface Endpoint<br/>(Bedrock Runtime)"]
    end

    S3["Amazon S3<br/>(工作区快照与产物归档)"]
    Bedrock["Amazon Bedrock<br/>(Claude / Amazon Nova)"]

    ALB --> ECS
    ECS --> Redis
    ECS --> RDS
    ECS -->|任务下发 / 仅传命令与文件| SB
    ECS -->|IAM Role 私网调用| VPCE_BR --> Bedrock
    ECS -->|SigV4 私网归档| VPCE_S3 --> S3
    SB -.->|可选白名单出网| NAT
```

---

## 3. AWS Well-Architected 五大支柱设计权衡

1. **安全性（Security）**
   - **控制面与执行面凭证分离**：IAM Role 仅绑定给控制面 ECS Task（用于调 Bedrock 与写 S3）；沙箱执行面禁止访问 `169.254.169.254`（IMDS）且强制清洗 `AWS_*` / `*_API_KEY` 环境变量（对应代码 [src/sandbox/types.ts](../src/sandbox/types.ts)）。
   - **最小权限与防逃逸**：容器驱动启用 `--cap-drop=ALL`、`no-new-privileges`、非 root 用户；本地驱动实现 `realpath` 软链接防逃逸。
   - **全量审计**：每次工具执行、文件变更、快照归档落入 `audit_logs` 表，满足企业合规追溯。

2. **成本优化（Cost Optimization）**
   - **VPC Gateway Endpoint 直连 S3**：避免大流量读写走 NAT Gateway（项目内置的 `cloud-finops-audit` 演示场景即直击该经典痛点）。
   - **Token 计量与上下文控制**：`usage_records` 按会话记录输入/输出/缓存命中 Token 与费用，结合 Pi Agent 自动 Compaction 和 Prompt Caching 压低推理成本。
   - **按需/闲置休眠**：闲置沙箱触发 `POST /api/sessions/:id/snapshot` 归档至 S3 后销毁算力，恢复时按快照重建。

3. **可靠性（Reliability）**
   - 控制面无状态化后可跨 2 个可用区部署，配合 RDS Multi-AZ 与 ALB 健康检查（`GET /api/health`）实现故障自动切换。

4. **性能效率（Performance Efficiency）**
   - 对话输出与 Shell 命令执行全链路采用 **WebSocket 流式推送**，降低首字延迟（TTFT）并支持随时中止（Abort）。
   - 多模型按任务复杂度路由：简单任务选低延迟轻量模型（如 `amazon.nova-lite` / `gemini-2.5-flash`），复杂排障切强推理模型。

5. **卓越运营（Operational Excellence）**
   - 基础设施代码化（见 [`infra/terraform/`](../infra/terraform/)），通过环境变量切换 `SANDBOX_DRIVER` 与 `ARTIFACT_STORE`，实现本地开发与云端生产代码同源。
