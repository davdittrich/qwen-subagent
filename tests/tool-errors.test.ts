import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as routing from "../src/routing.js";
import { parseToolJson, withMcpClient } from "./mcp-helper.js";

const EXIT_ONE = "failed with exit code 1";

describe("tool failure reporting", () => {
  it("reports failed tool calls", async () => {
    await withMcpClient({}, async (client) => {
      const run = async (prompt: string): Promise<Record<string, unknown>> => {
        const res = await client.callTool({
          name: "qwen_run",
          arguments: { prompt, task_type: "review" },
        });
        assert.equal(res.isError, false);
        return parseToolJson(res);
      };
      // Two failed calls group into one entry; no verbose needed.
      const failed = await run("go [TOOL_FAIL:2]");
      // Qwen names the tool in _meta.toolName and sends no exit code (fixtures qw-plan-mode, qw-tool-exec-default).
      assert.deepEqual(failed.tool_errors, [{ tool: "run_shell_command", error: "failed", count: 2 }]);
      assert.equal(failed.warnings, undefined);
      assert.equal(failed.tool_calls, undefined);

      // A failed call past the tool-call cap keeps no name: the label falls back to "tool".
      const pastCap = await run("go [NAMED_FAIL_PASTCAP]");
      assert.deepEqual(pastCap.tool_errors, [{ tool: "tool", error: "failed", count: 1 }]);

      // Clean runs add no keys.
      for (const prompt of ["go [TOOL_CALL]", "go"]) {
        const clean = await run(prompt);
        assert.equal(clean.tool_errors, undefined, prompt);
        assert.equal(clean.warnings, undefined, prompt);
      }
    });
  });
});

describe("turnReport", () => {
  const base = { toolCalls: [], toolErrors: [] };
  const fail = { tool: "exec_command", error: EXIT_ONE };

  it("is empty for a clean turn and keeps absent fields absent", () => {
    assert.deepEqual(routing.turnReport(base, false), {});
  });

  it("returns tool_calls only when verbose", () => {
    const toolCalls = [{ kind: "read", title: "Read x", status: "completed" }];
    assert.deepEqual(routing.turnReport({ ...base, toolCalls }, true), { tool_calls: toolCalls });
    assert.deepEqual(routing.turnReport({ ...base, toolCalls }, false), {});
  });

  it("summarizes tool errors", () => {
    const r = routing.turnReport({ ...base, toolErrors: [fail, fail] }, false);
    assert.deepEqual(r, { tool_errors: [{ ...fail, count: 2 }] });
  });
});

describe("tool failure naming", () => {
  it("reads the tool name from _meta.toolName and keeps it when a partial update omits it", () => {
    const base = { status: "failed", rawOutput: "Command failed" };
    const full = routing.toolFailure({ ...base, kind: "execute", _meta: { toolName: "run_shell_command" } });
    const partial = routing.toolFailure(base, "run_shell_command");
    const kindOnly = routing.toolFailure({ ...base, kind: "execute" }, "run_shell_command");
    assert.deepEqual(
      routing.summarizeToolErrors([full!, partial!, kindOnly!]),
      [{ tool: "run_shell_command", error: "failed", count: 3 }],
    );
    // No name anywhere: the kind, then "tool".
    assert.equal(routing.toolFailure({ ...base, kind: "execute" })?.tool, "execute");
    assert.equal(routing.toolFailure(base)?.tool, "tool");
    // A status other than failed is no failure.
    assert.equal(routing.toolFailure({ status: "completed", _meta: { toolName: "x" } }), null);
  });
});
