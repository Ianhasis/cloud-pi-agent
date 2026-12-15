import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type { IncomingMessage } from "node:http";
import type { AppConfig } from "./config.js";

function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function extractTokenFromRequest(req: IncomingMessage): string | null {
  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }

  const headerToken = req.headers["x-access-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }

  if (req.url) {
    try {
      const parsed = new URL(req.url, "http://localhost");
      const queryToken = parsed.searchParams.get("token");
      if (queryToken && queryToken.trim()) {
        return queryToken.trim();
      }
    } catch {
      // Ignore malformed URL
    }
  }

  return null;
}

export function isAuthorized(req: IncomingMessage, config: AppConfig): boolean {
  if (config.allowNoAuth && !config.accessToken) {
    return true;
  }
  if (!config.accessToken) {
    return false;
  }
  const provided = extractTokenFromRequest(req);
  if (!provided) {
    return false;
  }
  return timingSafeEquals(provided, config.accessToken);
}

export function createAuthMiddleware(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isAuthorized(req, config)) {
      next();
      return;
    }

    if (!config.accessToken && !config.allowNoAuth) {
      res.status(503).json({
        error: "Server ACCESS_TOKEN is not configured. Set ACCESS_TOKEN in .env (or ALLOW_NO_AUTH=true for local testing).",
      });
      return;
    }

    res.status(401).json({ error: "Unauthorized: invalid or missing access token." });
  };
}
