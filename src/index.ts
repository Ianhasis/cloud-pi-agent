import { loadConfig } from "./config.js";
import { createAppServer } from "./server/app.js";
import { getNetworkEndpoints } from "./server/network.js";

async function main() {
  const config = loadConfig();
  const bundle = await createAppServer(config);
  const driverHealth = await bundle.sandboxManager.healthCheckAll();

  await new Promise<void>((resolve) => {
    bundle.server.listen(config.port, config.host, () => resolve());
  });

  const endpoints = getNetworkEndpoints(config.port, config.host);
  console.log("\n==========================================");
  console.log("  Cloud Pi Agent (Sandbox Server) Ready");
  console.log("==========================================");
  console.log("Access URLs:");
  for (const ep of endpoints) {
    const tag =
      ep.kind === "tailscale" ? "[Tailscale]" : ep.kind === "lan" ? "[LAN]      " : "[Local]    ";
    console.log(`  -> ${tag} ${ep.url}`);
  }
  console.log(
    `\nAuth: ${config.accessToken ? "Bearer / Access Token ENABLED" : config.allowNoAuth ? "DISABLED (ALLOW_NO_AUTH=true)" : "BLOCKED (set ACCESS_TOKEN in .env)"}`,
  );
  console.log(`High-Risk Approval Gate: ${config.requireApproval ? "ENABLED" : "DISABLED"}`);
  console.log(`Default Sandbox Driver: ${config.sandboxDriver}`);
  console.log(`Artifact Store: ${config.artifactStore}${config.artifactStore === "s3" ? ` (bucket: ${config.s3.bucket})` : ` (${config.artifactsDir})`}`);
  console.log(`Long-Term Memory: ${config.memoryPath}`);
  console.log(`Audit & Scheduler DB: ${config.dbPath}`);
  console.log("Sandbox Drivers:");
  for (const [name, status] of Object.entries(driverHealth)) {
    console.log(`  - ${name.padEnd(6)} [${status.ok ? "OK" : "UNAVAILABLE"}] ${status.details}`);
  }
  console.log(`Default Model: ${config.defaultProvider}/${config.defaultModel}`);
  console.log("==========================================\n");

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down sandboxes and server...`);
    await bundle.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
