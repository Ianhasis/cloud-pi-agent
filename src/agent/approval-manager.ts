import crypto from "node:crypto";

export interface RiskAssessment {
  highRisk: boolean;
  reason?: string;
}

export interface ApprovalRequestInfo {
  id: string;
  sessionId: string;
  toolName: string;
  command: string;
  reason: string;
  createdAt: string;
}

export interface ApprovalDecision {
  approved: boolean;
  resolvedBy: "user" | "timeout" | "aborted";
}

export type ApprovalEvent =
  | { type: "approval_required"; approval: ApprovalRequestInfo }
  | { type: "approval_resolved"; id: string; sessionId: string; approved: boolean; resolvedBy: ApprovalDecision["resolvedBy"] };

type ApprovalListener = (event: ApprovalEvent) => void;

const HIGH_RISK_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-z]*[rf][a-z]*\b/i, reason: "Recursive or forced file deletion (rm -rf)" },
  { pattern: /\bRemove-Item\b.*(-Recurse|-Force)/i, reason: "Recursive or forced PowerShell deletion (Remove-Item)" },
  { pattern: /\b(del|erase|rmdir|rd)\b.*\/[sq]/i, reason: "Forced Windows file/directory deletion" },
  { pattern: /\bgit\s+push\b/i, reason: "Pushing commits to a remote Git repository" },
  { pattern: /\bgit\s+reset\s+--hard\b/i, reason: "Destructive Git hard reset" },
  { pattern: /\bcurl\b.*(-X\s*(POST|PUT|DELETE|PATCH)|--data|-d\s|-F\s)/i, reason: "Outbound HTTP write/upload via curl" },
  { pattern: /\bInvoke-(WebRequest|RestMethod)\b.*-Method\s+(Post|Put|Delete|Patch)/i, reason: "Outbound HTTP write via PowerShell" },
  { pattern: /\b(chmod\s+777|chown\s+-R|sudo\s+)\b/i, reason: "Privileged or broad permission modification" },
  { pattern: /\b(shutdown|reboot|mkfs|format\s+[a-z]:|dd\s+if=|taskkill|Stop-Process|kill\s+-9)\b/i, reason: "System or process termination command" },
];

export function assessCommandRisk(command: string): RiskAssessment {
  const normalized = command.trim();
  for (const rule of HIGH_RISK_PATTERNS) {
    if (rule.pattern.test(normalized)) {
      return { highRisk: true, reason: rule.reason };
    }
  }
  return { highRisk: false };
}

interface PendingEntry {
  info: ApprovalRequestInfo;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

/**
 * Human-in-the-Loop approval gate for high-risk shell commands.
 * Pauses tool execution until the user explicitly approves/rejects via Web UI or REST API (or until timeout/abort).
 */
export class ApprovalManager {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<ApprovalListener>();

  constructor(private readonly defaultTimeoutMs = 120000) {}

  onEvent(listener: ApprovalListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ApprovalEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore subscriber error
      }
    }
  }

  listPending(sessionId?: string): ApprovalRequestInfo[] {
    const list: ApprovalRequestInfo[] = [];
    for (const entry of this.pending.values()) {
      if (!sessionId || entry.info.sessionId === sessionId) {
        list.push(entry.info);
      }
    }
    return list;
  }

  requestApproval(input: {
    sessionId: string;
    toolName: string;
    command: string;
    reason: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<ApprovalDecision> {
    const id = `appr-${crypto.randomBytes(5).toString("hex")}`;
    const info: ApprovalRequestInfo = {
      id,
      sessionId: input.sessionId,
      toolName: input.toolName,
      command: input.command,
      reason: input.reason,
      createdAt: new Date().toISOString(),
    };

    return new Promise<ApprovalDecision>((resolve) => {
      const finish = (decision: ApprovalDecision) => {
        const current = this.pending.get(id);
        if (!current) return;
        this.pending.delete(id);
        clearTimeout(current.timer);
        current.cleanupAbort?.();
        this.emit({
          type: "approval_resolved",
          id,
          sessionId: info.sessionId,
          approved: decision.approved,
          resolvedBy: decision.resolvedBy,
        });
        resolve(decision);
      };

      const timer = setTimeout(() => {
        finish({ approved: false, resolvedBy: "timeout" });
      }, input.timeoutMs ?? this.defaultTimeoutMs);
      timer.unref?.();

      let cleanupAbort: (() => void) | undefined;
      if (input.signal) {
        const onAbort = () => finish({ approved: false, resolvedBy: "aborted" });
        if (input.signal.aborted) {
          clearTimeout(timer);
          resolve({ approved: false, resolvedBy: "aborted" });
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }

      this.pending.set(id, { info, resolve: finish, timer, cleanupAbort });
      this.emit({ type: "approval_required", approval: info });
    });
  }

  resolveApproval(id: string, approved: boolean): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.resolve({ approved, resolvedBy: "user" });
    return true;
  }

  rejectAll(): void {
    for (const entry of Array.from(this.pending.values())) {
      entry.resolve({ approved: false, resolvedBy: "aborted" });
    }
  }
}
