import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalSandboxInstance } from "../src/sandbox/local-driver.js";

test("LocalSandboxInstance enforces path jail and performs file/exec operations", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-pi-sandbox-test-"));
  const sandbox = new LocalSandboxInstance("test-session", tmpDir, 10000);

  try {
    // Write and read nested file
    await sandbox.writeFile("sub/hello.txt", "hello sandbox");
    const content = await sandbox.readFile("sub/hello.txt");
    assert.equal(content, "hello sandbox");

    // List directory
    const rootEntries = await sandbox.listDir(".");
    assert.equal(rootEntries.length, 1);
    assert.equal(rootEntries[0].name, "sub");
    assert.equal(rootEntries[0].type, "directory");

    // Reject path traversal outside workspace
    await assert.rejects(() => sandbox.readFile("../outside.txt"), /Access denied/);
    await assert.rejects(() => sandbox.writeFile("../../evil.txt", "nope"), /Access denied/);
    await assert.rejects(() => sandbox.deletePath("."), /Refusing to delete/);

    // Execute command inside sandbox & verify secret env vars (API keys & AWS Bedrock creds) are scrubbed
    process.env.ANTHROPIC_API_KEY = "sk-test-secret-should-not-leak";
    process.env.AWS_SECRET_ACCESS_KEY = "aws-secret-should-not-leak";
    process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-token-should-not-leak";
    const cmd =
      process.platform === "win32"
        ? "Write-Output \"HELLO_EXEC:$($env:ANTHROPIC_API_KEY)|$($env:AWS_SECRET_ACCESS_KEY)|$($env:AWS_BEARER_TOKEN_BEDROCK)\""
        : "echo HELLO_EXEC:$ANTHROPIC_API_KEY:$AWS_SECRET_ACCESS_KEY:$AWS_BEARER_TOKEN_BEDROCK";
    const execRes = await sandbox.exec(cmd);
    assert.equal(execRes.exitCode, 0);
    assert.match(execRes.stdout, /HELLO_EXEC:/);
    assert.doesNotMatch(execRes.combined, /sk-test-secret-should-not-leak/);
    assert.doesNotMatch(execRes.combined, /aws-secret-should-not-leak/);
    assert.doesNotMatch(execRes.combined, /bedrock-token-should-not-leak/);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    await sandbox.destroy({ removeFiles: true });
  }
});
