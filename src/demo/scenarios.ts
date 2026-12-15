import type { SandboxInstance } from "../sandbox/types.js";

export interface DemoScenario {
  id: string;
  name: string;
  category: string;
  description: string;
  suggestedPrompt: string;
  files: Record<string, string>;
}

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: "aiops-log-triage",
    name: "微服务 502 故障根因排查 (AIOps)",
    category: "云上运维 / 排障 PoC",
    description:
      "模拟线上订单服务突发 502 错误，向沙箱注入 Nginx 访问日志、应用日志与配置文件，由 Agent 自动定位根因并给出 AWS 架构修复方案。",
    suggestedPrompt:
      "请检查当前工作区里的 logs/ 和 config/ 文件：1) 统计 502 错误占比和爆发时间点；2) 结合应用日志和配置定位根本原因；3) 生成一份简明的根因分析报告 rca-report.md，并给出具体的代码配置修改建议和 AWS 云架构优化方案。",
    files: {
      "README.md": [
        "# Order Service Incident Bundle",
        "",
        "线上订单服务在 14:02 UTC 出现大量 HTTP 502 告警，请排查 `logs/` 和 `config/`。",
      ].join("\n"),
      "config/service.json": JSON.stringify(
        {
          service: "order-api",
          region: "ap-northeast-1",
          httpTimeoutMs: 2500,
          database: {
            engine: "aurora-postgresql",
            maxPoolConnections: 5,
            acquireTimeoutMs: 2000,
          },
          retry: {
            enabled: true,
            maxRetries: 4,
            backoffMs: 100,
          },
        },
        null,
        2,
      ),
      "logs/nginx-access.log": [
        '2026-12-09T14:00:01Z GET /api/orders/101 200 42ms upstream=10.0.2.11:8080',
        '2026-12-09T14:00:15Z POST /api/orders 201 68ms upstream=10.0.2.12:8080',
        '2026-12-09T14:01:02Z GET /api/orders/102 200 55ms upstream=10.0.2.11:8080',
        '2026-12-09T14:02:01Z POST /api/orders 502 2504ms upstream=10.0.2.11:8080 err="upstream prematurely closed connection"',
        '2026-12-09T14:02:02Z POST /api/orders 502 2502ms upstream=10.0.2.12:8080 err="upstream timed out"',
        '2026-12-09T14:02:03Z GET /api/orders/103 502 2505ms upstream=10.0.2.11:8080 err="upstream timed out"',
        '2026-12-09T14:02:05Z POST /api/orders 502 2503ms upstream=10.0.2.12:8080 err="upstream timed out"',
        '2026-12-09T14:02:08Z GET /api/orders/104 200 1890ms upstream=10.0.2.11:8080',
        '2026-12-09T14:02:11Z POST /api/orders 502 2506ms upstream=10.0.2.11:8080 err="upstream timed out"',
        '2026-12-09T14:02:14Z POST /api/orders 502 2501ms upstream=10.0.2.12:8080 err="upstream timed out"',
      ].join("\n"),
      "logs/order-api.log": [
        "2026-12-09T14:00:01Z INFO  order-api started poolSize=5",
        "2026-12-09T14:01:58Z WARN  campaign-cron started full-table report query on primary DB (elapsed=8400ms)",
        "2026-12-09T14:02:00Z WARN  db-pool active=5/5 waiting=14",
        "2026-12-09T14:02:01Z ERROR PoolAcquireTimeoutError: failed to acquire DB connection within 2000ms (active=5/5, waiting=29)",
        "2026-12-09T14:02:02Z ERROR PoolAcquireTimeoutError: failed to acquire DB connection within 2000ms (active=5/5, waiting=43)",
        "2026-12-09T14:02:04Z WARN  client retry storm detected: 4x retries amplifying queue depth to 61",
        "2026-12-09T14:02:05Z ERROR UnhandledRejection caused worker restart on 10.0.2.11",
      ].join("\n"),
    },
  },
  {
    id: "cloud-finops-audit",
    name: "云账单成本异常分析 (FinOps)",
    category: "成本优化 / 数据分析 PoC",
    description:
      "模拟企业多部门月度云账单 CSV，内置 NAT Gateway 流量激增与闲置 GPU 实例异常，让 Agent 写脚本量化分析并生成 FinOps 优化报告。",
    suggestedPrompt:
      "请使用脚本分析 billing/cloud-cost-2026q4.csv：1) 按服务与部门汇总月度花费与环比增幅；2) 识别费用异常飙升的具体资源和原因；3) 估算优化后的月度节省金额，并把完整分析输出为 finops-report.md。",
    files: {
      "billing/cloud-cost-2026q4.csv": [
        "month,team,service,resource_id,usage_note,cost_usd",
        "2026-10,platform,EC2,i-01a2web,t3.large x2 prod web,185.00",
        "2026-10,platform,RDS,db-orders-01,db.r6g.large Multi-AZ,420.00",
        "2026-10,platform,S3,bkt-artifacts,Standard 1.2TB,28.50",
        "2026-10,platform,NAT-Gateway,nat-09f1,egress 400GB,52.00",
        "2026-10,ai-lab,Bedrock,claude-sonnet,18M tokens,190.00",
        "2026-10,ai-lab,EC2-GPU,i-09gpu1,g5.2xlarge dev notebook (stopped nights),310.00",
        "2026-11,platform,EC2,i-01a2web,t3.large x2 prod web,188.00",
        "2026-11,platform,RDS,db-orders-01,db.r6g.large Multi-AZ,425.00",
        "2026-11,platform,S3,bkt-artifacts,Standard 1.5TB,34.00",
        "2026-11,platform,NAT-Gateway,nat-09f1,egress 24500GB (S3 sync routed via NAT instead of VPC Gateway Endpoint!),1180.00",
        "2026-11,ai-lab,Bedrock,claude-sonnet,22M tokens (no prompt caching),240.00",
        "2026-11,ai-lab,EC2-GPU,i-09gpu1,g5.2xlarge forgotten running 24x7 (avg GPU util 3%),980.00",
      ].join("\n"),
    },
  },
];

export function listDemoScenarios() {
  return DEMO_SCENARIOS.map(({ files, ...meta }) => ({
    ...meta,
    filePaths: Object.keys(files),
  }));
}

export async function loadScenarioIntoSandbox(
  scenarioId: string,
  sandbox: SandboxInstance,
): Promise<{ scenario: DemoScenario; writtenFiles: string[] }> {
  const scenario = DEMO_SCENARIOS.find((s) => s.id === scenarioId);
  if (!scenario) {
    throw new Error(`Unknown demo scenario: ${scenarioId}`);
  }

  const writtenFiles: string[] = [];
  for (const [relPath, content] of Object.entries(scenario.files)) {
    await sandbox.writeFile(relPath, content);
    writtenFiles.push(relPath);
  }
  return { scenario, writtenFiles };
}
