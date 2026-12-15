import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_MEMORY_TEMPLATE = `# Long-Term Memory (MEMORY.md)

Cross-session notes, user preferences, and persistent context shared across Cloud Pi Agent sessions.

## User Preferences
- Keep explanations concise and actionable.

## Notes
`;

/**
 * Cross-session persistent long-term memory backed by a human-readable Markdown file (`MEMORY.md`).
 * Automatically injected into every new Pi Agent session's system prompt and editable by both the user and the agent.
 */
export class MemoryStore {
  constructor(readonly filePath: string) {}

  async ensureInitialized(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await fs.access(this.filePath);
    } catch {
      await fs.writeFile(this.filePath, DEFAULT_MEMORY_TEMPLATE, "utf8");
    }
  }

  async read(): Promise<string> {
    await this.ensureInitialized();
    return fs.readFile(this.filePath, "utf8");
  }

  async write(content: string): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(this.filePath, content, "utf8");
  }

  async append(note: string): Promise<string> {
    const trimmed = note.trim();
    if (!trimmed) {
      throw new Error("Memory note cannot be empty.");
    }
    const current = await this.read();
    const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
    const separator = current.endsWith("\n") ? "" : "\n";
    const next = `${current}${separator}- [${stamp}] ${trimmed}\n`;
    await this.write(next);
    return next;
  }
}
