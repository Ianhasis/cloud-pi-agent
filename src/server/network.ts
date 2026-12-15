import os from "node:os";

export interface NetworkEndpoint {
  kind: "local" | "tailscale" | "lan";
  url: string;
}

/** Returns true if IPv4 falls within Tailscale's CGNAT range 100.64.0.0/10 (100.64.x.x - 100.127.x.x). */
export function isTailscaleIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function getNetworkEndpoints(port: number, host: string): NetworkEndpoint[] {
  const endpoints: NetworkEndpoint[] = [];
  const seen = new Set<string>();

  const push = (kind: NetworkEndpoint["kind"], url: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    endpoints.push({ kind, url });
  };

  if (host !== "0.0.0.0" && host !== "::") {
    push(isTailscaleIpv4(host) ? "tailscale" : "local", `http://${host}:${port}`);
    return endpoints;
  }

  push("local", `http://localhost:${port}`);
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === "IPv4" && !info.internal) {
        const kind = isTailscaleIpv4(info.address) ? "tailscale" : "lan";
        push(kind, `http://${info.address}:${port}`);
      }
    }
  }

  return endpoints;
}

export function getLanUrls(port: number, host: string): string[] {
  return getNetworkEndpoints(port, host).map((e) => e.url);
}
