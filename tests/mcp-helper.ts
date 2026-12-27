import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as routing from "../src/routing.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(__dirname, "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
export const fakeAcpPath = path.join(repoRoot, "tests", "fake-acp.mjs");

// The fake replaces the `qwen` executable only. It receives the SHIPPED flags (DEFAULT_ACP_CMD minus
// "qwen"), so a test fails when a guard flag is dropped from src/routing.ts.
export const fakeAcpCmd = (): string[] => [
  process.execPath,
  fakeAcpPath,
  ...routing.DEFAULT_ACP_CMD.slice(1),
];

// The server starts in a temporary directory: the checkout is its plugin directory, where a call needs a cwd.
// The developer's environment is copied, but the credentials are dropped unless the test
// passes them, so the no-credential tests do not depend on the machine.
export async function withMcpClient<T>(
  extraEnv: Record<string, string>,
  fn: (client: Client, stderr: () => string) => Promise<T>,
  opts: { clientName?: string; cwd?: string } = {},
): Promise<T> {
  const client = new Client({ name: opts.clientName ?? "e2e-test-client", version: "0.1.0" });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  delete env.OPENAI_API_KEY;
  delete env.QWEN_SUBAGENT_DEPTH;
  delete env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
  env.QWEN_SUBAGENT_ACP_CMD = JSON.stringify(fakeAcpCmd());
  Object.assign(env, extraEnv);

  return withTmpDir("qwen-srv-", async (tmp) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverCjsPath],
      env,
      cwd: opts.cwd ?? tmp,
      stderr: "pipe",
    });
    let errText = "";
    transport.stderr?.on("data", (d: Buffer) => (errText += d.toString()));
    await client.connect(transport);
    try {
      return await fn(client, () => errText);
    } finally {
      await client.close();
    }
  });
}

export function parseToolJson(
  res: Awaited<ReturnType<Client["callTool"]>>,
): Record<string, unknown> {
  const content = res.content as Array<{ type: string; text: string }>;
  assert.ok(Array.isArray(content) && content.length > 0);
  return JSON.parse(content[0]!.text) as Record<string, unknown>;
}

// A directory with an executable `qwen` that runs the fake with the exact argv it was called with.
// Put it first on PATH and leave QWEN_SUBAGENT_ACP_CMD empty: the server then starts DEFAULT_ACP_CMD itself.
export function withQwenShim<T>(fn: (shimEnv: Record<string, string>) => Promise<T>): Promise<T> {
  return withTmpDir("qwen-shim-", (dir) => {
    fs.writeFileSync(
      path.join(dir, "qwen"),
      `#!/bin/sh\nexec "${process.execPath}" "${fakeAcpPath}" "$@"\n`,
      { mode: 0o755 },
    );
    return fn({ PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`, QWEN_SUBAGENT_ACP_CMD: "" });
  });
}

// A fresh temp directory for fn, removed when fn settles.
export async function withTmpDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
