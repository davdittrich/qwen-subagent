import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { parseToolJson, repoRoot, withMcpClient } from "./mcp-helper.js";

const toolNames = async (extraEnv: Record<string, string>, clientName: string) =>
  withMcpClient(extraEnv, async (client) => (await client.listTools()).tools.map((t) => t.name), { clientName });

describe("callers", () => {
  for (const [why, extraEnv, clientName] of [
    ["Qwen Code is the client", {}, "qwen-cli-mcp-client-qwen-subagent"],
    ["it runs inside a qwen subagent", { QWEN_SUBAGENT_DEPTH: "1" }, "e2e-test-client"],
  ] as const) {
    it(`hides qwen_run when ${why}`, async () => {
      await withMcpClient(extraEnv, async (client, stderr) => {
        assert.deepEqual((await client.listTools()).tools, []);
        const res = await client.callTool({ name: "qwen_run", arguments: { prompt: "hi", cwd: os.tmpdir() } });
        assert.equal(res.isError, true);
        assert.match(JSON.stringify(res.content), /qwen_run disabled/);
        assert.match(stderr(), /\[qwen-subagent\] qwen_run is hidden/);
      }, { clientName });
    });
  }

  it("shows qwen_run to another agent", async () => {
    assert.deepEqual(await toolNames({}, "codex-mcp-client"), ["qwen_run"]);
  });

  it("reads an unexpanded ${user_config.x} setting as unset", async () => {
    // The helper sets the plain QWEN_SUBAGENT_ACP_CMD to the fake.
    await withMcpClient({ QWEN_SUBAGENT_CFG_ACP_CMD: "${user_config.acp_cmd}" }, async (client) => {
      const res = await client.callTool({ name: "qwen_run", arguments: { prompt: "hi" } });
      assert.equal(res.isError, false, JSON.stringify(res.content));
    });
  });

  it("asks for cwd when the server runs in its own plugin directory", async () => {
    await withMcpClient({}, async (client) => {
      const run = async (args: Record<string, unknown>) => {
        const res = await client.callTool({ name: "qwen_run", arguments: { prompt: "hi", ...args } });
        return { res, body: parseToolJson(res) };
      };
      for (const args of [{}, { session_id: "cold-qwen-1" }]) {
        const { res, body } = await run(args);
        assert.equal(res.isError, true, JSON.stringify(body));
        assert.equal(body.error_code, "invalid_request");
        assert.match(body.message as string, /Pass cwd/);
      }
      const first = await run({ cwd: os.tmpdir() });
      assert.equal(first.res.isError, false, JSON.stringify(first.body));
      // A cached session keeps its cwd.
      const next = await run({ session_id: first.body.session_id });
      assert.equal(next.res.isError, false, JSON.stringify(next.body));
    }, { cwd: repoRoot });
  });
});
