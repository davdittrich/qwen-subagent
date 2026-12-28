import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseToolJson, withMcpClient } from "./mcp-helper.js";

describe("ACP child environment", () => {
  const dump = async (extraEnv: Record<string, string>) => {
    let seen: Record<string, unknown> = {};
    await withMcpClient(extraEnv, async (client) => {
      const res = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "dump [ENV_DUMP]", task_type: "review" },
      });
      assert.equal(res.isError, false);
      const body = parseToolJson(res) as { response: string };
      seen = JSON.parse(body.response.match(/env=(\{.*\})/)![1]!) as Record<string, unknown>;
    });
    return seen;
  };

  it("strips CLAUDE_PLUGIN_ vars from the qwen child environment", async () => {
    const seen = await dump({
      CLAUDE_PLUGIN_ROOT: "/plugin/root",
      CLAUDE_PLUGIN_DATA: "/plugin/data",
      CHILD_ENV_MARKER: "kept",
    });
    assert.equal(seen.root, null);
    assert.equal(seen.data, null);
    assert.equal(seen.marker, "kept");
    assert.equal(seen.path, process.env.PATH);
  });

  it("marks the qwen child, so that a nested server hides its tool", async () => {
    assert.equal((await dump({})).depth, "1");
  });

  // Revision 4: 429 only surfaces (instead of a retry for ever) with generationConfig.maxRetries 0.
  // Qwen writes the file back, inside the plugin directory, when $version is missing or older than its own.
  // Folder trust on with an empty trusted list: a subagent's edit and shell requests reach the server.
  it("points the child at the plugin-owned system settings with maxRetries 0 and a $version", async () => {
    const seen = await dump({ QWEN_CODE_TRUSTED_FOLDERS_PATH: "/user/list.json" });
    assert.equal(typeof seen.settingsPath, "string");
    assert.deepEqual(seen.settings, {
      $version: 4,
      security: { folderTrust: { enabled: true } },
      model: { generationConfig: { maxRetries: 0 } },
    });
    assert.deepEqual(seen.trusted, {});
  });
});
