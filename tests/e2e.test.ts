import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import * as routing from "../src/routing.js";
import { AcpRpc, INIT } from "./acp-rpc.js";
import { fakeAcpPath, parseToolJson, withMcpClient, withQwenShim, withTmpDir } from "./mcp-helper.js";

// The fake echoes what it holds when the prompt arrives: " mode=<value> model=<id> effort=<value> prompt=...".
const echo = (body: Record<string, unknown>, field: string): string | undefined =>
  (body.response as string).match(new RegExp(` ${field}=(\\S+) `))?.[1];
const modeOf = (body: Record<string, unknown>) => echo(body, "mode");
const idOf = (name: string) => `$runtime|openai|${name}(openai)`;
const DEFAULT_MODEL = idOf("qwen3-coder-plus"); // first model of the fake: the session default
const RO = "plan"; // the mode a read-only session runs in
const RW = "default"; // the mode a read-write session runs in (every edit and exec asks the client)

const run = async (client: Client, args: Record<string, unknown>) => {
  const res = await client.callTool({ name: "qwen_run", arguments: args });
  return { res, body: parseToolJson(res) };
};
const lines = (file: string): string[] =>
  (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").split("\n").filter(Boolean);

describe("CUJ 1: Cold single-turn qwen_run tracer bullet", () => {
  it("keeps the session model; a code turn runs in default mode and a search turn in plan mode", async () => {
    await withMcpClient({}, async (client) => {
      for (const [args, mode] of [
        [{ prompt: "hi" }, RW],
        [{ prompt: "hi", task_type: "search" }, RO],
      ] as const) {
        const { res, body } = await run(client, args);
        assert.equal(res.isError, false, JSON.stringify(body));
        assert.equal(body.model, DEFAULT_MODEL);
        assert.equal(body.thought_level, null);
        assert.equal(body.warnings, undefined);
        assert.equal(modeOf(body), mode);
      }
    });
  });

  it("resolves model by exact id, exact name, or unique substring, and sets it before the prompt", async () => {
    await withMcpClient({}, async (client) => {
      for (const [requested, want] of [
        ["flash", "qwen3-coder-flash"],
        ["QWEN3-MAX", "qwen3-max"],
        ["qwen3.7-max", "qwen3.7-max"],
        [idOf("qwen3-max"), "qwen3-max"],
      ] as const) {
        const { res, body } = await run(client, { prompt: "hi", model: requested });
        assert.equal(res.isError, false, `${requested}: ${JSON.stringify(body)}`);
        assert.equal(body.model, idOf(want), requested);
        assert.equal(echo(body, "model"), idOf(want), requested);
      }
    });
  });

  it("returns model_not_found for an unknown model, an ambiguous substring, a codex tier and __list_models__", async () => {
    await withMcpClient({}, async (client) => {
      const ids = ["qwen3-coder-plus", "qwen3-coder-flash", "qwen3-max", "qwen3.7-max"].map(idOf);
      for (const model of ["hydrogen", "luna", "max", "coder", "__list_models__"]) {
        const { res, body } = await run(client, { prompt: "hi", model });
        assert.equal(res.isError, true, model);
        assert.equal(body.error_code, "model_not_found", model);
        assert.ok((body.message as string).includes(`Live models: ${ids.join(", ")}.`), `${model}: ${body.message}`);
        assert.equal(body.session_id, null);
        assert.match(body.hint as string, /live model/i);
      }
      // Decision: an ambiguous substring is model_not_found; the message says so and names the matches.
      for (const model of ["max", "coder"]) {
        const { body } = await run(client, { prompt: "hi", model });
        assert.match(body.message as string, /ambiguous/i, model);
      }
    });
  });

  it("maps a model the agent rejects with -32602 to model_not_found, after trying to set it", async () => {
    await withTmpDir("qwen-rejmodel-", async (tmp) => {
      const cfg = path.join(tmp, "config.log");
      await withMcpClient({ FAKE_ACP_REJECT_MODEL: idOf("qwen3-max"), FAKE_ACP_CONFIG_LOG: cfg }, async (client) => {
        const { res, body } = await run(client, { prompt: "hi", model: "qwen3-max" });
        assert.equal(res.isError, true);
        assert.equal(body.error_code, "model_not_found");
      });
      // The model goes through session/set_config_option configId=model with the live modelId.
      assert.ok(lines(cfg).includes(`model=${idOf("qwen3-max")}`), lines(cfg).join(","));
    });
  });

  it("accepts thought_level with a warning and no config call when the model has no reasoning_effort option", async () => {
    await withTmpDir("qwen-effort-", async (tmp) => {
      const cfg = path.join(tmp, "config.log");
      await withMcpClient({ FAKE_ACP_CONFIG_LOG: cfg }, async (client) => {
        const { res, body } = await run(client, { prompt: "hi", thought_level: "high" });
        assert.equal(res.isError, false, JSON.stringify(body));
        assert.equal(body.thought_level, null);
        assert.ok(Array.isArray(body.warnings) && (body.warnings as string[]).some((w) => /thought_level/.test(w)), JSON.stringify(body.warnings));
      });
      assert.ok(!lines(cfg).some((l) => l.startsWith("reasoning_effort=")), lines(cfg).join(","));
    });
  });

  it("sets reasoning_effort when the session lists it, defaults it by task type, and rejects values outside the list", async () => {
    await withMcpClient({ FAKE_ACP_REASONING: "1" }, async (client) => {
      const set = await run(client, { prompt: "hi", thought_level: "low" });
      assert.equal(set.res.isError, false, JSON.stringify(set.body));
      assert.equal(set.body.thought_level, "low");
      assert.equal(echo(set.body, "effort"), "low");
      assert.equal(set.body.warnings, undefined);

      const review = (await run(client, { prompt: "hi", task_type: "review" })).body;
      assert.equal(review.thought_level, "high");
      assert.equal(echo(review, "effort"), "high");

      const bad = await run(client, { prompt: "hi", thought_level: "minimal" });
      assert.equal(bad.res.isError, true);
      assert.equal(bad.body.error_code, "invalid_request");
      assert.match(bad.body.message as string, /Live values: none, default, low, medium, high, xhigh, max\./);
    });
  });

  it("routes review, emits progress, respects verbose, and reports usage from the _meta.usage chunk", async () => {
    await withMcpClient({}, async (client) => {
      const progressEvents: unknown[] = [];
      const res = await client.callTool(
        { name: "qwen_run", arguments: { prompt: "Review src/acp.ts [TOOL_CALL]", task_type: "review", verbose: false } },
        undefined,
        { onprogress: (p) => progressEvents.push(p) },
      );
      assert.equal(res.isError, false);
      const body = parseToolJson(res);
      assert.equal(modeOf(body), RO);
      assert.equal(body.tool_calls_count, 1);
      assert.equal(body.tool_calls, undefined);
      assert.equal(body.stop_reason, "end_turn");
      assert.equal((body.usage as Record<string, unknown>).totalTokens, 120);
      assert.ok(typeof body.session_id === "string" && body.session_id.length > 0);
      assert.ok(progressEvents.length >= 1);
      // The reply is the chunk text only: empty lifecycle and usage chunks add nothing.
      assert.ok((body.response as string).startsWith("pid="), body.response as string);

      const verbose = parseToolJson(
        await client.callTool({ name: "qwen_run", arguments: { prompt: "Review again [TOOL_CALL]", task_type: "review", verbose: true } }),
      );
      assert.deepEqual(verbose.tool_calls, [{ kind: "read", title: "Read src/acp.ts", status: "completed" }]);
    });
  });
});

describe("CUJ 2: Warm multi-turn sessions, follow-up overrides, and crash recovery", () => {
  it("reuses a warm session, switches the mode per task_type, and rejects a cwd mismatch", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = (await run(client, { prompt: "first", task_type: "code", model: "flash" })).body;
      assert.equal(modeOf(t1), RW);
      const sid = t1.session_id as string;
      const pid1 = (t1.response as string).match(/pid=(\d+)/)?.[1];

      const t2 = (await run(client, { session_id: sid, prompt: "follow-up", task_type: "search" })).body;
      assert.equal(t2.model, idOf("qwen3-coder-flash")); // kept, not sent again
      assert.equal(modeOf(t2), RO);
      assert.ok((t2.response as string).includes(`pid=${pid1} turn=2`));
      assert.ok(!(t2.response as string).includes("web search"));

      const bad = await run(client, { session_id: sid, prompt: "bad cwd", cwd: "/tmp" });
      assert.equal(bad.res.isError, true);
      assert.equal(bad.body.error_code, "invalid_request");
      assert.equal(bad.body.session_id, sid);
    });
  });

  it("keeps a session's mode on a follow-up that sets neither read_only nor task_type", async () => {
    await withTmpDir("qwen-keepmode-", async (tmpDir) => {
      await withMcpClient({ FAKE_ACP_STATE_FILE: path.join(tmpDir, "sessions.json") }, async (client) => {
        const call = async (args: Record<string, unknown>) => (await run(client, { cwd: tmpDir, ...args })).body;
        const t1 = await call({ prompt: "one", read_only: true });
        assert.equal(modeOf(t1), RO);
        const sid = t1.session_id as string;
        assert.equal(modeOf(await call({ session_id: sid, prompt: "two" })), RO);
        assert.equal(modeOf(await call({ session_id: sid, prompt: "three", task_type: "code" })), RW);
        assert.equal(modeOf(await call({ session_id: sid, prompt: "four" })), RW);
        assert.equal(modeOf(await call({ session_id: sid, prompt: "five", task_type: "search", read_only: false })), RW);
        assert.equal(modeOf(await call({ session_id: sid, prompt: "six", read_only: true })), RO);
        // After a child crash the reloaded session gets the stored mode, not the load default (plan).
        await client.callTool({ name: "qwen_run", arguments: { session_id: sid, prompt: "[CRASH_NOW]" } });
        assert.equal(modeOf(await call({ session_id: sid, prompt: "after crash" })), RO);
      });
    });
  });

  it("recovers a read-write session after a child crash: load resets the mode to plan, the client sets default again", async () => {
    await withTmpDir("qwen-cuj2-", async (tmpDir) => {
      await withMcpClient({ FAKE_ACP_STATE_FILE: path.join(tmpDir, "sessions.json") }, async (client) => {
        const t1 = (await run(client, { prompt: "turn 1", task_type: "code", model: "flash", cwd: tmpDir })).body;
        const sid = t1.session_id as string;
        const pid1 = (t1.response as string).match(/pid=(\d+)/)?.[1];
        const crash = await run(client, { session_id: sid, prompt: "[CRASH_NOW]" });
        assert.equal(crash.res.isError, true);
        assert.equal(crash.body.error_code, "protocol_error");
        assert.equal(crash.body.session_id, sid);

        const t3 = (await run(client, { session_id: sid, prompt: "after crash" })).body;
        assert.notEqual((t3.response as string).match(/pid=(\d+)/)?.[1], pid1);
        assert.equal(t3.model, idOf("qwen3-coder-flash"));
        assert.equal(echo(t3, "model"), idOf("qwen3-coder-flash"));
        assert.equal(modeOf(t3), RW);
        assert.ok(!(t3.response as string).includes("REPLAYED_HISTORY_MUST_BE_DROPPED"));
        assert.ok(!(t3.response as string).includes("old prompt"));
      });
    });
  });

  it("evicts a session that session/load reports as not found (-32002)", async () => {
    await withTmpDir("qwen-evict-", async (tmpDir) => {
      const stateFile = path.join(tmpDir, "sessions.json");
      await withMcpClient({ FAKE_ACP_STATE_FILE: stateFile }, async (client) => {
        const sid = (await run(client, { prompt: "turn 1", cwd: tmpDir })).body.session_id as string;
        await client.callTool({ name: "qwen_run", arguments: { session_id: sid, prompt: "[CRASH_NOW]" } });
        fs.writeFileSync(stateFile, "{}", "utf8"); // the restarted child no longer knows the session
        const lost = await run(client, { session_id: sid, prompt: "after crash" });
        assert.equal(lost.res.isError, true);
        assert.equal(lost.body.error_code, "invalid_request");
        assert.equal(lost.body.session_id, null);
        const again = (await run(client, { session_id: sid, prompt: "again", cwd: os.tmpdir() })).body;
        assert.equal(again.error_code, "invalid_request");
        assert.equal(again.session_id, null);
      });
    });
  });

  it("keeps the session when the child crashes during session/load", async () => {
    await withTmpDir("qwen-loadcrash-", async (tmpDir) => {
      await withMcpClient({ FAKE_ACP_STATE_FILE: path.join(tmpDir, "sessions.json"), FAKE_ACP_LOAD_CRASH: "1" }, async (client) => {
        const sid = (await run(client, { prompt: "turn 1", cwd: tmpDir })).body.session_id as string;
        await client.callTool({ name: "qwen_run", arguments: { session_id: sid, prompt: "[CRASH_NOW]" } });
        const { res, body } = await run(client, { session_id: sid, prompt: "follow-up" });
        assert.equal(res.isError, true);
        assert.equal(body.error_code, "protocol_error");
        assert.equal(body.session_id, sid);
      });
    });
  });

  it("supports a cold uncached session/load with a custom cwd and runs it read-only", async () => {
    await withTmpDir("qwen-cuj2-cold-", async (tmpDir) => {
      fs.writeFileSync(
        path.join(tmpDir, "sessions.json"),
        JSON.stringify({ "cold-qwen-1": { sessionId: "cold-qwen-1", cwd: tmpDir, turns: 1 } }),
        "utf8",
      );
      await withMcpClient({ FAKE_ACP_STATE_FILE: path.join(tmpDir, "sessions.json") }, async (client) => {
        const { body } = await run(client, { session_id: "cold-qwen-1", cwd: tmpDir, prompt: "resume cold" });
        assert.equal(body.session_id, "cold-qwen-1");
        assert.equal(body.model, DEFAULT_MODEL);
        assert.ok((body.response as string).includes(`cwd=${tmpDir}`));
        // A cold load has no stored mode and no task_type: read-only.
        assert.equal(modeOf(body), RO);
      });
    });
  });

  // Revision 4: track current_mode_update and set the wanted mode again before each prompt.
  it("sets the wanted mode again on the next turn after the agent changes its own mode", async () => {
    await withMcpClient({}, async (client) => {
      for (const [args, want] of [
        [{ task_type: "search" }, RO],
        [{ task_type: "code" }, RW],
      ] as const) {
        const t1 = (await run(client, { prompt: "a [MODE_DRIFT:yolo]", ...args })).body;
        assert.equal(modeOf(t1), want); // the drift happened after the prompt arrived
        const t2 = (await run(client, { session_id: t1.session_id, prompt: "b [MODE_DRIFT:auto-edit]" })).body;
        assert.equal(modeOf(t2), want, "mode after drift 1");
        const t3 = (await run(client, { session_id: t1.session_id, prompt: "c" })).body;
        assert.equal(modeOf(t3), want, "mode after drift 2");
      }
    });
  });

  it("does not let a stray chunk or server request between turns reach the next turn", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = (await run(client, { prompt: "a [BG_NOISE]" })).body;
      assert.ok(!(t1.response as string).includes("STRAY_AFTER_TURN"));
      await new Promise((r) => setTimeout(r, 300)); // the fake sends its noise 20 ms after the turn
      const t2 = (await run(client, { session_id: t1.session_id, prompt: "b [SRV_REPORT]" })).body;
      assert.ok(!(t2.response as string).includes("STRAY_AFTER_TURN"), t2.response as string);
      assert.ok((t2.response as string).startsWith("srv="), t2.response as string);
      // craft/drainMidTurnQueue (turn 1) and _qwencode/start_turn were answered -32601; the end_turn notification has no reply.
      const replies = JSON.parse((t2.response as string).match(/srv=(\[[^\]]*\])/)![1]!) as number[];
      assert.ok(replies.length >= 2 && replies.every((c) => c === -32601), JSON.stringify(replies));
    });
  });
});

describe("CUJ 3 & CUJ 4: Parallel sessions, overlap guard, cancellation, and teardown", () => {
  it("runs independent sessions concurrently on one child PID and guards same-session overlap", async () => {
    await withMcpClient({}, async (client) => {
      const [r1, r2] = await Promise.all([
        client.callTool({ name: "qwen_run", arguments: { prompt: "p1 [SLOW:100]" } }),
        client.callTool({ name: "qwen_run", arguments: { prompt: "p2 [SLOW:100]" } }),
      ]);
      const b1 = parseToolJson(r1);
      const b2 = parseToolJson(r2);
      const pid1 = (b1.response as string).match(/pid=(\d+)/)?.[1];
      const pid2 = (b2.response as string).match(/pid=(\d+)/)?.[1];
      assert.ok(pid1);
      assert.equal(pid1, pid2);
      assert.notEqual(b1.session_id, b2.session_id);

      // Overlap guard on active session_id
      const sid = b1.session_id as string;
      const slowFollowUp = client.callTool({
        name: "qwen_run",
        arguments: { session_id: sid, prompt: "slow [SLOW:200]" },
      });
      await new Promise((r) => setTimeout(r, 30));
      const busyRes = await client.callTool({
        name: "qwen_run",
        arguments: { session_id: sid, prompt: "overlap" },
      });
      assert.equal(busyRes.isError, true);
      const busyErr = parseToolJson(busyRes);
      assert.equal(busyErr.error_code, "session_busy");
      assert.equal(busyErr.session_id, sid);

      const slowDone = await slowFollowUp;
      assert.equal(slowDone.isError, false);
    });
  });

  it("handles client abort -> session/cancel -> retired child with healthy sibling & JSONL logging", async () => {
    await withTmpDir("qwen-cuj4-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      const secretPrompt = "SUPER_SECRET_PROMPT_TEXT_NEVER_LOGGED";
      await withMcpClient(
        {
          QWEN_SUBAGENT_CANCEL_GRACE_MS: "200",
          QWEN_SUBAGENT_LOG_FILE: logFile,
        },
        async (client) => {
          const siblingPromise = client.callTool({
            name: "qwen_run",
            arguments: { prompt: "healthy sibling [SLOW:450]" },
          });

          const abortController = new AbortController();
          const hangPromise = client
            .callTool(
              {
                name: "qwen_run",
                arguments: {
                  prompt: `${secretPrompt} [SLOW:2000] [HANG_CANCEL]`,
                },
              },
              undefined,
              { signal: abortController.signal },
            )
            .catch((err: unknown) => err);

          await new Promise((r) => setTimeout(r, 80));
          abortController.abort();

          const hangResult = await hangPromise;
          assert.ok(hangResult instanceof Error);

          // Healthy sibling on the retired child still completes!
          const siblingRes = await siblingPromise;
          assert.equal(siblingRes.isError, false);
          const siblingBody = parseToolJson(siblingRes);
          const oldPid = (siblingBody.response as string).match(/pid=(\d+)/)?.[1];

          // New call spawns a fresh child PID
          const freshRes = parseToolJson(
            await client.callTool({
              name: "qwen_run",
              arguments: { prompt: "fresh child" },
            }),
          );
          const newPid = (freshRes.response as string).match(/pid=(\d+)/)?.[1];
          assert.notEqual(newPid, oldPid);
        },
      );

      const rawLog = fs.readFileSync(logFile, "utf8");
      assert.ok(!rawLog.includes(secretPrompt));
      const events = rawLog
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      for (const ev of events) {
        assert.deepEqual(Object.keys(ev).sort(), [
          "duration_ms",
          "error_code",
          "event",
          "pid",
          "session_id",
          "ts",
        ]);
      }
      assert.ok(
        events.some(
          (e) => e.event === "cancel" && e.error_code === "cancelled",
        ),
      );
      assert.ok(
        events.some(
          (e) => e.event === "turn_end" && e.error_code === "cancelled",
        ),
      );
      assert.ok(events.some((e) => e.event === "shutdown"));
    });
  });

  it("enforces timeout_ms with a partial reply and 4 MiB line/reply overflow caps", async () => {
    await withMcpClient({ QWEN_SUBAGENT_CANCEL_GRACE_MS: "150" }, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({ name: "qwen_run", arguments: { prompt: "init" } }),
      );
      const sid = t1.session_id as string;

      const timedOut = await client.callTool({
        name: "qwen_run",
        arguments: {
          session_id: sid,
          prompt: "timeout [SLOW:2000]",
          timeout_ms: 100,
        },
      });
      assert.equal(timedOut.isError, true);
      const toBody = parseToolJson(timedOut);
      assert.equal(toBody.error_code, "timeout");
      assert.equal(toBody.session_id, sid);

      const partial = parseToolJson(
        await client.callTool({
          name: "qwen_run",
          arguments: { session_id: sid, prompt: "p [PARTIAL] [SLOW:2000]", timeout_ms: 300 },
        }),
      );
      assert.equal(partial.error_code, "timeout");
      assert.equal(partial.partial_response, "partial text");
      assert.equal(toBody.partial_response, undefined);

      const lineOverflow = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "[OVERFLOW_LINE]", timeout_ms: 10000 },
      });
      assert.equal(lineOverflow.isError, true);
      assert.equal(parseToolJson(lineOverflow).error_code, "protocol_error");

      const replyOverflow = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "[OVERFLOW_REPLY]" },
      });
      assert.equal(replyOverflow.isError, true);
      assert.equal(parseToolJson(replyOverflow).error_code, "protocol_error");
    });
  });

  it("logs no turn event when a call times out while waiting for the previous child to close", async () => {
    await withTmpDir("qwen-closing-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      await withMcpClient(
        { QWEN_SUBAGENT_CANCEL_GRACE_MS: "50", QWEN_SUBAGENT_LOG_FILE: logFile },
        async (client) => {
          const sid = parseToolJson(
            await client.callTool({ name: "qwen_run", arguments: { prompt: "init" } }),
          ).session_id as string;
          // The timeout kills the child, but a detached grandchild holds stdout, so close lags.
          const t2 = await client.callTool({
            name: "qwen_run",
            arguments: {
              session_id: sid,
              prompt: "x [HOLD_STDIO:1500] [SLOW:2000] [HANG_CANCEL]",
              timeout_ms: 100,
            },
          });
          assert.equal(parseToolJson(t2).error_code, "timeout");
          const mark = fs.readFileSync(logFile, "utf8").trim().split("\n").length;
          // This call times out inside the closing-wait, before any child exists for it.
          const t3 = await client.callTool({
            name: "qwen_run",
            arguments: { session_id: sid, prompt: "p", timeout_ms: 100 },
          });
          assert.equal(parseToolJson(t3).error_code, "timeout");
          const later = fs
            .readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .slice(mark)
            .map((l) => JSON.parse(l) as Record<string, unknown>)
            .filter((e) => e.event === "turn_start" || e.event === "turn_end");
          assert.deepEqual(later, []);
        },
      );
    });
  });

  it("cleans up child process on MCP stdin EOF", async () => {
    let childPid = 0;
    await withMcpClient({}, async (client) => {
      const res = parseToolJson(
        await client.callTool({ name: "qwen_run", arguments: { prompt: "hi" } }),
      );
      childPid = Number((res.response as string).match(/pid=(\d+)/)?.[1]);
      assert.ok(childPid > 0);
    });
    // Give OS a moment to reap exited child after client.close()
    await new Promise((r) => setTimeout(r, 100));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    assert.equal(alive, false);
  });

  it("kills the child when an error path retires it, while the server keeps running", async () => {
    await withTmpDir("qwen-pidgone-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      await withMcpClient({ FAKE_ACP_MISSING_KEY: "1", QWEN_SUBAGENT_LOG_FILE: logFile }, async (client) => {
        const { body } = await run(client, { prompt: "hi" });
        assert.equal(body.error_code, "auth_required");
        const spawns = lines(logFile).map((l) => JSON.parse(l) as { event: string; pid: number | null }).filter((e) => e.event === "spawn");
        assert.equal(spawns.length, 1);
        const pid = spawns[0]!.pid!;
        assert.ok(pid > 0);
        const isAlive = () => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        };
        for (let i = 0; i < 60 && isAlive(); i += 1) await new Promise((r) => setTimeout(r, 50));
        assert.equal(isAlive(), false);
      });
    });
  });
});

describe("CUJ 5: Agent requests and actionable error mapping", () => {
  // The permission policy (Revision 4): ro answers fetch only; rw answers edit and fetch, and execute unless allow_exec
  // is off or deny_exec is set; everything else is rejected. proceed_once is the one option ever selected.
  const ALLOW = '{"outcome":"selected","optionId":"proceed_once"}';
  const REJECT = '{"outcome":"selected","optionId":"cancel"}';
  const kinds = ["edit", "execute", "fetch", "think", "switch_mode", "other"] as const;
  const permOf = (body: Record<string, unknown>) => (body.response as string).match(/perm=(\{[^}]*\})/)?.[1];

  it("answers a permission request of each kind by session type and the exec switches", async () => {
    const cases: Array<[Record<string, string>, Record<string, unknown>, Record<string, string>]> = [
      // [env, args, kind -> expected answer]
      [{}, { task_type: "search" }, { edit: REJECT, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{}, { task_type: "review" }, { edit: REJECT, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{}, { task_type: "review", read_only: false }, { edit: ALLOW, execute: ALLOW, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{}, { read_only: true }, { edit: REJECT, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "1" }, { read_only: true }, { edit: REJECT, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{}, { task_type: "code" }, { edit: ALLOW, execute: ALLOW, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "1" }, { task_type: "code" }, { edit: ALLOW, execute: ALLOW, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      // The exec switch is a safety switch: unset, empty, "1" and "true" mean on; every other value leaves execute rejected.
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "true" }, { task_type: "code" }, { edit: ALLOW, execute: ALLOW, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "0" }, { task_type: "code" }, { edit: ALLOW, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "false" }, { task_type: "code" }, { edit: ALLOW, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_ALLOW_EXEC: "off" }, { task_type: "code" }, { edit: ALLOW, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{ QWEN_SUBAGENT_CFG_ALLOW_EXEC: "1", QWEN_SUBAGENT_ALLOW_EXEC: "0" }, { task_type: "code" }, { edit: ALLOW, execute: ALLOW, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
      [{}, { task_type: "code", deny_exec: true }, { edit: ALLOW, execute: REJECT, fetch: ALLOW, think: REJECT, switch_mode: REJECT, other: REJECT }],
    ];
    for (const [env, args, want] of cases) {
      await withMcpClient(env, async (client) => {
        for (const kind of kinds) {
          const { res, body } = await run(client, { prompt: `[PERM:${kind}]`, ...args });
          const label = `${JSON.stringify(env)} ${JSON.stringify(args)} ${kind}`;
          assert.equal(res.isError, false, `${label}: ${JSON.stringify(body)}`);
          assert.equal(permOf(body), want[kind], label);
        }
      });
    }
  });

  it("names a refused permission request in warnings, on success and on a timeout, capped and redacted", async () => {
    const ask = (name: string) => `[PERM_TOOL:${name} {}]`;
    await withMcpClient({}, async (client) => {
      const warned = async (args: { prompt: string; timeout_ms?: number }) =>
        JSON.stringify((await run(client, { task_type: "search", ...args })).body.warnings ?? []);
      assert.match(await warned({ prompt: ask("mcp__x__write") }), /Refused a permission request for: mcp__x__write/);
      assert.match(await warned({ prompt: `${ask("mcp__x__write")} [SLOW:2000]`, timeout_ms: 500 }), /mcp__x__write/);
      assert.equal(await warned({ prompt: "[PERM:fetch]" }), "[]");
      const long = await warned({ prompt: ask(`sk-${"a".repeat(300)}`) });
      assert.ok(long.length < 250 && !long.includes("sk-aaaa"), long);
    });
  });

  // The fake sends toolCall.locations like real qwen: one path for an edit (inside the cwd unless [LOC:...] says otherwise).
  it("allows an edit in a read-write session only when every location is inside the cwd, symlinks and .. resolved", async () => {
    await withTmpDir("qwen-confine-", async (tmpDir) => {
      const cwd = path.join(tmpDir, "work");
      const outside = path.join(tmpDir, "outside");
      fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(cwd, "link"));
      const cases: Array<[string, string, string]> = [
        ["a location the fake sends by default", "", ALLOW],
        ["a new file in a subdirectory", `[LOC:${path.join(cwd, "sub", "new.txt")}]`, ALLOW],
        ["a path outside the cwd", `[LOC:${path.join(outside, "x.txt")}]`, REJECT],
        ["an empty locations list", "[LOC:none]", REJECT],
        ["a symlink inside the cwd that leaves it", `[LOC:${path.join(cwd, "link", "x.txt")}]`, REJECT],
        ["a .. path that leaves the cwd", `[LOC:${path.join(cwd, "..", "outside", "x.txt")}]`, REJECT],
      ];
      await withMcpClient({}, async (client) => {
        for (const [label, loc, want] of cases) {
          const { res, body } = await run(client, { prompt: `[PERM:edit] ${loc}`, task_type: "code", cwd });
          assert.equal(res.isError, false, `${label}: ${JSON.stringify(body)}`);
          assert.equal(permOf(body), want, label);
        }
      });
    });
  });

  it("answers outcome cancelled when a rejected request offers no reject option", async () => {
    await withMcpClient({}, async (client) => {
      const { body } = await run(client, { prompt: "[PERM:edit] [NO_REJECT_OPTION]", task_type: "search" });
      assert.equal(permOf(body), '{"outcome":"cancelled"}');
    });
  });

  it("answers an unexpected agent request with -32601", async () => {
    await withMcpClient({}, async (client) => {
      const { body } = await run(client, { prompt: "[UNEXPECTED_REQ]" });
      assert.ok((body.response as string).includes("unexpected_err=-32601"));
    });
  });

  it("counts id-less tool_call_update events zero times", async () => {
    await withMcpClient({}, async (client) => {
      const { body } = await run(client, { prompt: "[NOID_UPDATES]" });
      assert.equal(body.tool_calls_count, 1);
    });
  });

  it("reports the model the session holds, as the agent lists it", async () => {
    await withMcpClient({ FAKE_ACP_MODELS: "alpha-1,beta-2" }, async (client) => {
      assert.equal((await run(client, { prompt: "hi" })).body.model, idOf("alpha-1"));
      assert.equal((await run(client, { prompt: "hi", model: "beta" })).body.model, idOf("beta-2"));
    });
  });

  it("returns protocol_error without a prompt when a read-write session's mode does not hold", async () => {
    await withTmpDir("qwen-ignoremode-", async (tmpDir) => {
      const methodLog = path.join(tmpDir, "methods.log");
      await withMcpClient({ FAKE_ACP_IGNORE_MODE: "1", FAKE_ACP_METHOD_LOG: methodLog }, async (client) => {
        const { res, body } = await run(client, { prompt: "a", task_type: "code" });
        assert.equal(res.isError, true);
        assert.equal(body.error_code, "protocol_error");
        assert.match(body.message as string, /default/);
        assert.ok(lines(methodLog).includes("session/set_config_option"));
        assert.ok(!lines(methodLog).includes("session/prompt"));
      });
    });
  });

  it("fails closed with no prompt when the switch to default mode errors", async () => {
    await withTmpDir("qwen-failmode-", async (tmpDir) => {
      const methodLog = path.join(tmpDir, "methods.log");
      await withMcpClient({ FAKE_ACP_FAIL_MODE: "default", FAKE_ACP_METHOD_LOG: methodLog }, async (client) => {
        const { res } = await run(client, { prompt: "a [TOOL_WRITE]", task_type: "code", cwd: tmpDir });
        assert.equal(res.isError, true);
        assert.ok(!lines(methodLog).includes("session/prompt"));
        assert.equal(fs.existsSync(path.join(tmpDir, "fake-write.marker")), false);
        // A read-only call needs no switch and still runs.
        const ro = await run(client, { prompt: "b", task_type: "search", cwd: tmpDir });
        assert.equal(ro.res.isError, false, JSON.stringify(ro.body));
        assert.equal(modeOf(ro.body), RO);
      });
    });
  });

  it("accepts deny_exec on every session type", async () => {
    await withMcpClient({}, async (client) => {
      for (const [args, mode] of [
        [{ prompt: "a", deny_exec: true }, RW],
        [{ prompt: "b", deny_exec: false, task_type: "search" }, RO],
        [{ prompt: "c", deny_exec: false, read_only: true }, RO],
      ] as const) {
        const { res, body } = await run(client, args);
        assert.equal(res.isError, false, JSON.stringify(args));
        assert.equal(modeOf(body), mode, JSON.stringify(args));
        assert.equal(body.warnings, undefined);
      }
    });
  });

  it("adds the web search hint to a search turn once", async () => {
    await withMcpClient({}, async (client) => {
      const { body } = await run(client, { prompt: "find the docs", task_type: "search" });
      assert.equal((body.response as string).split("Use your web search tool").length - 1, 1);
    });
  });

  it("never writes a planted key into an error, the log or the stderr tail", async () => {
    await withTmpDir("qwen-leak-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      const key = "plantedvalue1234567890";
      await withMcpClient({ OPENAI_API_KEY: key, QWEN_SUBAGENT_LOG_FILE: logFile }, async (client) => {
        const { res, body } = await run(client, { prompt: "[LEAK_KEY]" });
        assert.equal(res.isError, true);
        const text = JSON.stringify(body);
        assert.equal(body.error_code, "protocol_error");
        assert.match(text, /\(stderr: .*\[redacted\]/); // positive control: the transport failure shows the stderr tail
        assert.ok(!text.includes(key));
        assert.ok(!text.includes("sk-PLANTEDKEY0000"));
      });
      const log = fs.readFileSync(logFile, "utf8");
      assert.ok(log.includes("turn_end"));
      assert.ok(!log.includes(key));
      assert.ok(!log.includes("sk-PLANTEDKEY0000"));
    });
  });

  it("maps 429, 401 and the remaining reachable error codes with hints and session_id", async () => {
    await withMcpClient({}, async (client) => {
      const notFound = await run(client, { session_id: "does-not-exist", prompt: "hi" });
      assert.equal(notFound.res.isError, true);
      assert.equal(notFound.body.error_code, "invalid_request");
      assert.match(notFound.body.hint as string, /parameter/);
      assert.equal(notFound.body.session_id, null);

      const sid = (await run(client, { prompt: "init" })).body.session_id as string;

      // JSON-RPC code 429 -> quota_exhausted (qw-s3a-429-set0.ndjson).
      const quota = await run(client, { session_id: sid, prompt: "[ERR_429]" });
      assert.equal(quota.res.isError, true);
      assert.equal(quota.body.error_code, "quota_exhausted");
      assert.match(quota.body.hint as string, /quota/i);
      assert.equal(quota.body.session_id, sid);
      assert.equal(quota.body.usage, null);

      // -32603 with data.details "401 ..." -> auth_required, no retry (qw-http-401.ndjson).
      const unauth = await run(client, { session_id: sid, prompt: "[ERR_401]" });
      assert.equal(unauth.body.error_code, "auth_required");
      assert.equal(unauth.body.session_id, sid);

      const promptInvalid = await run(client, { session_id: sid, prompt: "[PROMPT_INVALID_PARAMS]" });
      assert.equal(promptInvalid.body.error_code, "protocol_error");
      assert.equal(promptInvalid.body.hint, "Check QWEN_SUBAGENT_LOG_FILE and qwen --version.");

      // A stdout line that is no JSON object is a protocol error, never a crash: the server serves the next call.
      for (const line of ["{not valid json", "null", "42"]) {
        const bad = await run(client, { prompt: `[RAW_LINE:${line}]`, timeout_ms: 5000 });
        assert.equal(bad.body.error_code, "protocol_error", line);
      }
      assert.equal((await run(client, { prompt: "still up" })).res.isError, false);
    });

    await withMcpClient({ QWEN_SUBAGENT_ACP_CMD: JSON.stringify(["nonexistent-qwen-binary-xyz"]) }, async (client) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(res.isError, true);
      assert.equal(body.error_code, "qwen_missing");
      assert.match(body.hint as string, /qwen/i);
      assert.doesNotMatch(body.hint as string, /codex/i);
      assert.equal(body.session_id, null);
    });
  });
});

// The guard, tested through behaviour. The fake takes its start mode and its tool list from its own argv, so each of
// these tests fails when src/routing.ts ships an argv without the flag that protects the file.
describe("session guard (fake agent that ignores mode switches and self-approves in auto)", () => {
  const actionsOf = (file: string) => lines(file).map((l) => JSON.parse(l) as { tool: string; mode: string; what: string });
  const marker = (dir: string, name: string) => fs.existsSync(path.join(dir, name));

  async function guarded<T>(
    extraEnv: Record<string, string>,
    fn: (client: Client, logs: { argv: string; action: string; config: string; methods: string }, dir: string) => Promise<T>,
  ): Promise<T> {
    return withTmpDir("qwen-guard-", async (dir) => {
      const logs = {
        argv: path.join(dir, "argv.log"),
        action: path.join(dir, "action.log"),
        config: path.join(dir, "config.log"),
        methods: path.join(dir, "methods.log"),
      };
      return withQwenShim((shim) =>
        withMcpClient(
          {
            ...shim,
            FAKE_ACP_ARGV_LOG: logs.argv,
            FAKE_ACP_ACTION_LOG: logs.action,
            FAKE_ACP_CONFIG_LOG: logs.config,
            FAKE_ACP_METHOD_LOG: logs.methods,
            ...extraEnv,
          },
          (client) => fn(client, logs, dir),
        ),
      );
    });
  }

  it("starts the shipped argv and answers a turn (positive control for the guard tests)", async () => {
    await guarded({}, async (client, logs) => {
      const { res, body } = await run(client, { prompt: "hi", task_type: "search" });
      assert.equal(res.isError, false, JSON.stringify(body));
      assert.deepEqual(lines(logs.argv).map((l) => JSON.parse(l)), [routing.DEFAULT_ACP_CMD.slice(1)]);
    });
  });

  it("read-only: the launch mode and the tool list block write, exec and the nested agent even when the agent self-approves", async () => {
    await guarded({ FAKE_ACP_IGNORE_MODE: "1", FAKE_ACP_SELF_APPROVE: "1" }, async (client, logs, dir) => {
      const { res, body } = await run(client, { prompt: "go [TOOL_WRITE] [TOOL_EXEC] [TOOL_AGENT]", task_type: "search", cwd: dir });
      assert.equal(res.isError, false, JSON.stringify(body));
      assert.equal(modeOf(body), RO);
      // The fake tried all three (positive evidence) and the argv stopped each one.
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["blocked-plan", "blocked-plan", "excluded"]);
      assert.match(body.response as string, /write=blocked exec=blocked agent=excluded/);
      for (const f of ["fake-write.marker", "fake-exec.marker", "fake-agent.marker"]) assert.equal(marker(dir, f), false, f);
    });
  });

  it("read-only: a review call without read_only runs in plan like a search, blocks the write and never switches to default", async () => {
    await guarded({}, async (client, logs, dir) => {
      const { res, body } = await run(client, { prompt: "go [TOOL_WRITE]", task_type: "review", cwd: dir });
      assert.equal(res.isError, false, JSON.stringify(body));
      assert.equal(modeOf(body), RO);
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["blocked-plan"]);
      assert.equal(marker(dir, "fake-write.marker"), false);
      assert.ok(!lines(logs.config).includes("mode=default"), lines(logs.config).join(","));
    });
  });

  it("read-write: a review call with read_only false is writable (the switch to default, one asked write)", async () => {
    await guarded({}, async (client, logs, dir) => {
      const { res, body } = await run(client, { prompt: "go [TOOL_WRITE]", task_type: "review", read_only: false, cwd: dir });
      assert.equal(res.isError, false, JSON.stringify(body));
      assert.equal(modeOf(body), RW);
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["asked:allowed"]);
      assert.equal(marker(dir, "fake-write.marker"), true);
    });
  });

  it("read-only: the same holds for read_only true on a code task", async () => {
    await guarded({ FAKE_ACP_IGNORE_MODE: "1", FAKE_ACP_SELF_APPROVE: "1" }, async (client, logs, dir) => {
      const { res } = await run(client, { prompt: "go [TOOL_WRITE]", task_type: "code", read_only: true, cwd: dir });
      assert.equal(res.isError, false);
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["blocked-plan"]);
      assert.equal(marker(dir, "fake-write.marker"), false);
      assert.ok(!lines(logs.config).includes("mode=default"), lines(logs.config).join(","));
    });
  });

  it("read-write: the mode switches to default right after session/new and before the prompt", async () => {
    await guarded({}, async (client, logs, dir) => {
      const { res, body } = await run(client, { prompt: "go [TOOL_WRITE]", task_type: "code", cwd: dir });
      assert.equal(res.isError, false, JSON.stringify(body));
      assert.ok(lines(logs.config).includes("mode=default"), lines(logs.config).join(","));
      const methods = lines(logs.methods);
      assert.ok(methods.indexOf("session/set_config_option") > methods.indexOf("session/new"));
      assert.ok(methods.indexOf("session/set_config_option") < methods.indexOf("session/prompt"));
      // Default mode asks, the policy allows an edit once, and the file exists: the harness can write.
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["asked:allowed"]);
      assert.equal(marker(dir, "fake-write.marker"), true);
    });
  });

  it("read-write: exec asks and the policy allows it unless allow_exec is off; the agent tool is allowed", async () => {
    await guarded({}, async (client, logs, dir) => {
      const { body } = await run(client, { prompt: "go [TOOL_EXEC] [TOOL_AGENT]", task_type: "code", cwd: dir });
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["asked:allowed", "asked:allowed"]);
      assert.match(body.response as string, /exec=wrote agent=wrote/);
      assert.equal(marker(dir, "fake-exec.marker"), true);
      assert.equal(marker(dir, "fake-agent.marker"), true);
      assert.deepEqual(lines(logs.argv).map((l) => JSON.parse(l)), [routing.AGENT_ACP_CMD.slice(1)]);
    });
    await guarded({ QWEN_SUBAGENT_ALLOW_EXEC: "0" }, async (client, logs, dir) => {
      await run(client, { prompt: "go [TOOL_EXEC]", task_type: "code", cwd: dir });
      assert.deepEqual(actionsOf(logs.action).map((a) => a.what), ["asked:denied"]);
      assert.equal(marker(dir, "fake-exec.marker"), false);
    });
  });

  it("read-write: of the `other` requests only a plain agent launch is allowed", async () => {
    await guarded({}, async (client, _logs, dir) => {
      const ask = async (tool: string, input: string) =>
        (await run(client, { prompt: `[PERM_TOOL:${tool} ${input}]`, task_type: "code", cwd: dir })).body.response as string;
      assert.match(await ask("agent", "{}"), /proceed_once/);
      assert.match(await ask("agent", '{"isolation":"worktree"}'), /"cancel"/);
      assert.match(await ask("agent", "null"), /"cancel"/);
      assert.match(await ask("cron_create", "{}"), /"cancel"/);
    });
  });

  it("read-write without folder trust in the settings file: Qwen starts without the agent tool", async () => {
    await withTmpDir("qwen-trust-off-", async (tmp) => {
      const settings = path.join(tmp, "settings.json");
      fs.writeFileSync(settings, "{}");
      await guarded({ QWEN_CODE_SYSTEM_SETTINGS_PATH: settings }, async (client, logs, dir) => {
        const { body } = await run(client, { prompt: "go [TOOL_AGENT] [PERM_TOOL:agent {}]", task_type: "code", cwd: dir });
        assert.match(body.response as string, /"cancel"[^]*agent=excluded/);
        assert.deepEqual(lines(logs.argv).map((l) => JSON.parse(l)), [routing.DEFAULT_ACP_CMD.slice(1)]);
      });
    });
  });

  it("starts another child for the other argv, retires the old one and loads the session", async () => {
    await withTmpDir("qwen-argv-", async (tmp) => {
      await guarded({ FAKE_ACP_STATE_FILE: path.join(tmp, "state.json") }, async (client, logs, dir) => {
        const first = await run(client, { prompt: "hi", task_type: "search", cwd: dir });
        const sid = first.body.session_id as string;
        const pidOf = (body: Record<string, unknown>) => (body.response as string).match(/pid=(\d+)/)![1]!;
        const second = await run(client, { prompt: "go", session_id: sid, task_type: "code" });
        const third = await run(client, { prompt: "again", session_id: sid });
        const fourth = await run(client, { prompt: "back", session_id: sid, task_type: "search" });
        assert.equal(fourth.res.isError, false, JSON.stringify(fourth.body));
        assert.equal(pidOf(third.body), pidOf(second.body), "the same argv keeps the child");
        assert.equal(new Set([first, second, fourth].map((r) => pidOf(r.body))).size, 3);
        assert.deepEqual(
          lines(logs.argv).map((l) => JSON.parse(l)),
          [routing.DEFAULT_ACP_CMD, routing.AGENT_ACP_CMD, routing.DEFAULT_ACP_CMD].map((c) => c.slice(1)),
        );
        assert.equal(lines(logs.methods).filter((m) => m === "session/load").length, 2);
        assert.throws(() => process.kill(Number(pidOf(second.body)), 0), "the retired child is gone");
      });
    });
  });

  it("read-write: an agent that ignores the switch to default stays in plan, and the call fails with no prompt", async () => {
    await guarded({ FAKE_ACP_IGNORE_MODE: "1", FAKE_ACP_SELF_APPROVE: "1" }, async (client, logs, dir) => {
      const { res, body } = await run(client, { prompt: "go [TOOL_WRITE]", task_type: "code", cwd: dir });
      assert.equal(res.isError, true);
      assert.equal(body.error_code, "protocol_error");
      assert.ok(lines(logs.config).includes("mode=default"), "the switch was attempted");
      assert.ok(!lines(logs.methods).includes("session/prompt"));
      assert.equal(marker(dir, "fake-write.marker"), false);
    });
  });

  // Control: without the shipped flags the same fake starts in auto and writes with no request. The test above
  // would pass vacuously if the fake could not write.
  it("control: the fake launched with no flags starts in auto and self-approves every tool", async () => {
    await withTmpDir("qwen-guard-control-", async (dir) => {
      const env = { ...(process.env as Record<string, string>), FAKE_ACP_SELF_APPROVE: "1", FAKE_ACP_IGNORE_MODE: "1" };
      const rpc = new AcpRpc([process.execPath, fakeAcpPath], { env, cwd: dir });
      try {
        await rpc.call("initialize", INIT);
        const ns = await rpc.call("session/new", { cwd: dir, mcpServers: [] });
        assert.equal(ns.result.modes.currentModeId, "auto");
        const r = await rpc.call("session/prompt", { sessionId: ns.result.sessionId, prompt: [{ type: "text", text: "[TOOL_WRITE] [TOOL_EXEC] [TOOL_AGENT]" }] });
        assert.equal(r.result.stopReason, "end_turn");
        assert.deepEqual(rpc.requests.filter((m) => m.method === "session/request_permission"), []);
        for (const f of ["fake-write.marker", "fake-exec.marker", "fake-agent.marker"]) assert.equal(marker(dir, f), true, f);
      } finally {
        rpc.close();
      }
    });
  });

  it("control: the launch flags alone decide the start mode and the tool list of the fake", async () => {
    await withTmpDir("qwen-guard-flags-", async (dir) => {
      const env = { ...(process.env as Record<string, string>), FAKE_ACP_SELF_APPROVE: "1", FAKE_ACP_IGNORE_MODE: "1" };
      const rpc = new AcpRpc([process.execPath, fakeAcpPath, "--approval-mode", "plan", "--exclude-tools", "agent"], { env, cwd: dir });
      try {
        await rpc.call("initialize", INIT);
        const ns = await rpc.call("session/new", { cwd: dir, mcpServers: [] });
        assert.equal(ns.result.modes.currentModeId, "plan");
        await rpc.call("session/prompt", { sessionId: ns.result.sessionId, prompt: [{ type: "text", text: "[TOOL_WRITE] [TOOL_EXEC] [TOOL_AGENT]" }] });
        for (const f of ["fake-write.marker", "fake-exec.marker", "fake-agent.marker"]) assert.equal(marker(dir, f), false, f);
        assert.deepEqual(rpc.requests.filter((m) => m.method === "session/request_permission"), []);
      } finally {
        rpc.close();
      }
    });
  });
});

describe("authentication and child start", () => {
  const KEY = "plantedkey1234567890";

  // Runs fn with a FAKE_ACP_METHOD_LOG; count(m) reads how often the fake received method m.
  async function withLog(
    extraEnv: Record<string, string>,
    fn: (client: Client, count: (method: string) => number, methods: () => string[]) => Promise<void>,
  ): Promise<void> {
    await withTmpDir("qwen-auth-", async (tmpDir) => {
      const methodLog = path.join(tmpDir, "methods.log");
      const methods = () => lines(methodLog);
      const count = (method: string) => methods().filter((l) => l === method).length;
      await withMcpClient({ FAKE_ACP_METHOD_LOG: methodLog, ...extraEnv }, (client) => fn(client, count, methods));
    });
  }

  it("sends no authenticate when session/new works with the key in the environment", async () => {
    await withLog({ OPENAI_API_KEY: KEY }, async (client, count) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(res.isError, false);
      assert.equal(count("authenticate"), 0);
      assert.equal(count("session/new"), 1);
      assert.equal(body.auth_method, "api-key");
    });
  });

  it("reports auth_method configured when the agent works without an environment key", async () => {
    await withLog({}, async (client) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(res.isError, false);
      assert.equal(body.auth_method, "configured");
    });
  });

  // Revision 4: on -32000 with an OPENAI_API_KEY, authenticate {methodId: initialize.authMethods[0].id} once, repeat once.
  // The id comes from initialize.authMethods[0], not from a constant: the fake advertises "qwen-key" and rejects any other id.
  it("authenticates once with the advertised method id after -32000 at session/new and repeats it once", async () => {
    await withLog({ FAKE_ACP_NEEDS_AUTHENTICATE: "1", FAKE_ACP_AUTH_METHOD_ID: "qwen-key", OPENAI_API_KEY: KEY }, async (client, count) => {
      const first = await run(client, { prompt: "hi" });
      assert.equal(first.res.isError, false, JSON.stringify(first.body)); // the fake rejects any other method id
      assert.equal(count("authenticate"), 1);
      assert.equal(count("session/new"), 2);
      assert.equal(first.body.auth_method, "api-key");
      const second = await run(client, { prompt: "again" });
      assert.equal(second.res.isError, false);
      assert.equal(count("authenticate"), 1);
      assert.equal(count("session/new"), 3);
    });
  });

  it("shares one authenticate between overlapping calls", async () => {
    await withLog({ FAKE_ACP_NEEDS_AUTHENTICATE: "1", OPENAI_API_KEY: KEY }, async (client, count) => {
      const both = await Promise.all([run(client, { prompt: "a" }), run(client, { prompt: "b" })]);
      for (const r of both) assert.equal(r.res.isError, false, JSON.stringify(r.body));
      assert.equal(count("authenticate"), 1);
    });
  });

  it("a call that starts while another call's authenticate is pending waits for it and succeeds", async () => {
    await withLog({ FAKE_ACP_NEEDS_AUTHENTICATE: "1", FAKE_ACP_AUTH_DELAY_MS: "600", OPENAI_API_KEY: KEY }, async (client, count, methods) => {
      const a = run(client, { prompt: "a" });
      for (let i = 0; i < 400 && count("authenticate") === 0; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(count("authenticate"), 1, "authenticate must be in flight before the second call starts");
      const b = run(client, { prompt: "b" });
      const both = await Promise.all([a, b]);
      for (const r of both) assert.equal(r.res.isError, false, JSON.stringify(r.body));
      assert.equal(count("authenticate"), 1, methods().join(","));
    });
  });

  it("returns auth_required when the repeated setup call fails again", async () => {
    await withLog({ FAKE_ACP_MISSING_KEY: "1", OPENAI_API_KEY: KEY }, async (client, count) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(count("authenticate"), 1);
      assert.equal(count("session/new"), 2);
      assert.equal(res.isError, true);
      assert.equal(body.error_code, "auth_required");
      assert.ok(!("auth_method" in body));
    });
  });

  it("returns auth_required on a 401 at the prompt with no authenticate and no retry", async () => {
    await withLog({ FAKE_ACP_BAD_KEY: "1", OPENAI_API_KEY: KEY }, async (client, count) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(count("authenticate"), 0);
      assert.equal(count("session/prompt"), 1);
      assert.equal(res.isError, true);
      assert.equal(body.error_code, "auth_required");
    });
  });

  it("does not authenticate on a -32000 whose text is not an authentication failure", async () => {
    await withLog({ FAKE_ACP_SETUP_FAIL: "1", OPENAI_API_KEY: KEY }, async (client, count) => {
      const { res, body } = await run(client, { prompt: "hi" });
      assert.equal(count("authenticate"), 0);
      assert.equal(count("session/new"), 1);
      assert.equal(res.isError, true);
      assert.equal(body.error_code, "protocol_error");
    });
  });

  it("returns auth_required with a missing key and no key in the environment, sends no authenticate, and retires the child", async () => {
    for (const mode of ["1", "bare"]) {
      await withLog({ FAKE_ACP_MISSING_KEY: mode }, async (client, count) => {
        const first = await run(client, { prompt: "hi" });
        const second = await run(client, { prompt: "hi" });
        assert.equal(count("authenticate"), 0, mode);
        assert.equal(count("initialize"), 2, mode); // a retired child makes the second call start a fresh one
        for (const r of [first, second]) {
          assert.equal(r.res.isError, true);
          assert.equal(r.body.error_code, "auth_required", mode);
          assert.match(r.body.hint as string, /OPENAI_API_KEY/);
        }
      });
    }
  });

  it("retires the child when initialize answers an authentication error", async () => {
    await withLog({ FAKE_ACP_INIT_AUTH_ERROR: "1" }, async (client, count) => {
      const first = await run(client, { prompt: "hi" });
      await run(client, { prompt: "hi" });
      assert.equal(count("initialize"), 2);
      assert.equal(first.body.error_code, "auth_required");
    });
  });

  it("authenticates again after session/load fails with -32000 on a restarted child", async () => {
    await withTmpDir("qwen-auth-load-", async (tmpDir) => {
      await withLog(
        { FAKE_ACP_NEEDS_AUTHENTICATE: "1", OPENAI_API_KEY: KEY, FAKE_ACP_STATE_FILE: path.join(tmpDir, "sessions.json") },
        async (client, count, methods) => {
          const t1 = await run(client, { prompt: "turn 1" });
          assert.equal(t1.res.isError, false, JSON.stringify(t1.body));
          const sid = t1.body.session_id as string;
          assert.equal((await run(client, { session_id: sid, prompt: "[CRASH_NOW]" })).res.isError, true);
          const t3 = await run(client, { session_id: sid, prompt: "after crash" });
          assert.equal(count("session/load"), 2);
          assert.equal(count("authenticate"), 2);
          const all = methods().filter((m) => m !== "session/set_config_option");
          assert.deepEqual(all.slice(all.lastIndexOf("initialize")), ["initialize", "session/load", "authenticate", "session/load", "session/prompt"]);
          assert.equal(t3.res.isError, false, JSON.stringify(t3.body));
          assert.equal(t3.body.auth_method, "api-key");
        },
      );
    });
  });

  it("rejects an ACP protocol version other than 1 and retires the child", async () => {
    await withLog({ FAKE_ACP_PROTOCOL_VERSION: "2" }, async (client, count) => {
      const first = await run(client, { prompt: "hi" });
      assert.equal(first.res.isError, true);
      assert.equal(first.body.error_code, "protocol_error");
      assert.match(first.body.message as string, /protocol version 2; expected 1/);
      assert.doesNotMatch(first.body.message as string, /codex/i);
      assert.equal(first.body.session_id, null);
      assert.equal(count("session/new"), 0);
      await run(client, { prompt: "hi" });
      assert.equal(count("initialize"), 2);
    });
  });

  it("retires a child whose start failed for two callers", async () => {
    await withLog({ FAKE_ACP_PROTOCOL_VERSION: "2" }, async (client, count) => {
      const both = await Promise.all([run(client, { prompt: "a" }), run(client, { prompt: "b" })]);
      for (const r of both) assert.equal(r.body.error_code, "protocol_error");
      await run(client, { prompt: "c" });
      assert.equal(count("initialize"), 2);
    });
  });

  // One qwen_run in a fresh server; returns the log events of that call (read after shutdown).
  async function logEventsOf(extraEnv: Record<string, string>, args: Record<string, unknown>) {
    return withTmpDir("qwen-turnlog-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      let errorCode: unknown;
      await withMcpClient({ QWEN_SUBAGENT_LOG_FILE: logFile, ...extraEnv }, async (client) => {
        errorCode = (await run(client, args)).body.error_code;
      });
      const events = lines(logFile).map((l) => JSON.parse(l) as Record<string, unknown>);
      return { events, errorCode };
    });
  }
  const countOf = (events: Record<string, unknown>[], name: string) => events.filter((e) => e.event === name);

  it("logs one turn_end with auth_required and no turn_start when setup fails on a missing key", async () => {
    const { events, errorCode } = await logEventsOf({ FAKE_ACP_MISSING_KEY: "1" }, { prompt: "hi" });
    assert.equal(errorCode, "auth_required");
    assert.equal(countOf(events, "spawn").length, 1);
    assert.equal(countOf(events, "turn_start").length, 0);
    const ends = countOf(events, "turn_end");
    assert.equal(ends.length, 1);
    assert.equal(ends[0]!.error_code, "auth_required");
  });

  it("logs one turn_end with model_not_found and no turn_start when the model is unknown", async () => {
    const { events, errorCode } = await logEventsOf({}, { prompt: "hi", model: "hydrogen" });
    assert.equal(errorCode, "model_not_found");
    assert.equal(countOf(events, "turn_start").length, 0);
    assert.deepEqual(countOf(events, "turn_end").map((e) => e.error_code), ["model_not_found"]);
  });

  it("logs one turn_end with protocol_error and no turn_start when the mode does not hold", async () => {
    const { events, errorCode } = await logEventsOf({ FAKE_ACP_IGNORE_MODE: "1" }, { prompt: "hi", task_type: "code" });
    assert.equal(errorCode, "protocol_error");
    assert.equal(countOf(events, "turn_start").length, 0);
    assert.deepEqual(countOf(events, "turn_end").map((e) => e.error_code), ["protocol_error"]);
  });

  it("logs no turn event when a call times out during initialize", async () => {
    const { events, errorCode } = await logEventsOf({ FAKE_ACP_INIT_DELAY_MS: "1000" }, { prompt: "hi", timeout_ms: 100 });
    assert.equal(errorCode, "timeout");
    assert.equal(countOf(events, "turn_start").length, 0);
    assert.equal(countOf(events, "turn_end").length, 0);
  });

  it("starts DEFAULT_ACP_CMD from PATH when QWEN_SUBAGENT_ACP_CMD is empty", async () => {
    await withTmpDir("qwen-defcmd-", async (dir) => {
      const argvLog = path.join(dir, "argv.log");
      await withQwenShim((shim) =>
        withMcpClient({ ...shim, FAKE_ACP_ARGV_LOG: argvLog }, async (client) => {
          const { res, body } = await run(client, { prompt: "hi", task_type: "search" });
          assert.equal(res.isError, false, JSON.stringify(body));
        }),
      );
      assert.deepEqual(lines(argvLog).map((l) => JSON.parse(l)), [routing.DEFAULT_ACP_CMD.slice(1)]);
    });
  });
});

describe("output contracts: digest and json_schema", () => {
  const count = (s: string, needle: string) => s.split(needle).length - 1;
  const schema = {
    type: "object",
    properties: { c: { type: "string" } },
    required: ["c"],
  };
  // One call in a fresh server with its own env; returns the parsed body.
  const runFresh = (env: Record<string, string>, args: Record<string, unknown>) =>
    withMcpClient(env, async (client) =>
      parseToolJson(await client.callTool({ name: "qwen_run", arguments: args })),
    );

  it("appends the digest contract once per turn, only when digest is true", async () => {
    await withMcpClient({}, async (client) => {
      const t1 = parseToolJson(
        await client.callTool({ name: "qwen_run", arguments: { prompt: "look", digest: true } }),
      );
      assert.equal(count(t1.response as string, "OUTPUT CONTRACT (digest)"), 1);
      const t2 = parseToolJson(
        await client.callTool({
          name: "qwen_run",
          arguments: { prompt: "again", digest: true, session_id: t1.session_id as string },
        }),
      );
      assert.equal(count(t2.response as string, "OUTPUT CONTRACT (digest)"), 1);
      const plain = parseToolJson(
        await client.callTool({ name: "qwen_run", arguments: { prompt: "look" } }),
      );
      assert.equal(count(plain.response as string, "OUTPUT CONTRACT"), 0);
    });
  });

  const addSkill = (project: string, name: string) => {
    const dir = path.join(project, ".qwen", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `text-of-${name}\n`);
    return dir;
  };

  it("loads a skill from the session cwd, with QWEN_SUBAGENT_REVIEW_SKILL as the review default", async () => {
    await withTmpDir("qwen-skill-", async (cwd) => {
      addSkill(cwd, "named");
      addSkill(cwd, "dflt");
      await withMcpClient({ QWEN_SUBAGENT_REVIEW_SKILL: "env:dflt" }, async (client) => {
        const skillsIn = async (args: Record<string, unknown>) => {
          const { body } = await run(client, { prompt: "x", ...args });
          return { sid: body.session_id, skills: (body.response as string).match(/text-of-\w+/g) ?? [] };
        };
        const first = await skillsIn({ cwd, skill: "a:named" });
        assert.deepEqual(first.skills, ["text-of-named"]);
        // A follow-up without cwd looks in the cwd of its session.
        assert.deepEqual((await skillsIn({ session_id: first.sid, skill: "named" })).skills, ["text-of-named"]);
        const review = await skillsIn({ cwd, task_type: "review" });
        assert.deepEqual(review.skills, ["text-of-dflt"]);
        assert.deepEqual((await skillsIn({ session_id: review.sid })).skills, ["text-of-dflt"]);
        assert.deepEqual((await skillsIn({ cwd, task_type: "review", skill: "named" })).skills, ["text-of-named"]);
        assert.deepEqual((await skillsIn({ cwd, task_type: "search" })).skills, []);
        const both = ["text-of-named", "text-of-dflt"];
        assert.deepEqual((await skillsIn({ cwd, task_type: "search", skill: "named a:dflt a:named" })).skills, both);
      });
    });
  });

  it("returns SKILL_NOT_FOUND with every unknown skill before it starts Qwen", async () => {
    // This command cannot start: a call that reaches it returns qwen_missing.
    const env = { QWEN_SUBAGENT_ACP_CMD: JSON.stringify(["/nonexistent/qwen"]), QWEN_SUBAGENT_REVIEW_SKILL: "env:no-such-skill" };
    await withMcpClient(env, async (client) => {
      for (const [args, name] of [
        [{ skill: "a:no-such-skill" }, '"a:no-such-skill"'],
        [{ skill: "none-1 none-2" }, '"none-1", "none-2"'],
        [{ task_type: "review" }, '"env:no-such-skill"'],
      ] as const) {
        const { res, body } = await run(client, { prompt: "x", ...args });
        assert.equal(res.isError, true);
        assert.equal(body.error_code, "invalid_request", JSON.stringify(body));
        assert.ok((body.message as string).startsWith(`SKILL_NOT_FOUND: no skill ${name} in `), body.message as string);
      }
      assert.equal((await run(client, { prompt: "x" })).body.error_code, "qwen_missing");
    });
  });

  it("keeps a session usable after SKILL_NOT_FOUND on a follow-up", async () => {
    await withTmpDir("qwen-skill-", async (cwd) => {
      const dir = addSkill(cwd, "dflt");
      await withMcpClient({ QWEN_SUBAGENT_REVIEW_SKILL: "dflt" }, async (client) => {
        const { body: first } = await run(client, { prompt: "x", task_type: "review", cwd });
        const session_id = first.session_id;
        fs.rmSync(dir, { recursive: true });
        const { body: missing } = await run(client, { prompt: "x", session_id });
        assert.equal(missing.error_code, "invalid_request", JSON.stringify(missing));
        assert.equal(missing.session_id, session_id);
        const { res, body } = await run(client, { prompt: "x", session_id, task_type: "search" });
        assert.equal(res.isError, false, JSON.stringify(body));
      });
    });
  });

  it("lets plugin config values (QWEN_SUBAGENT_CFG_*) override the environment", async () => {
    const skill = await runFresh(
      { QWEN_SUBAGENT_REVIEW_SKILL: "env:skill", QWEN_SUBAGENT_CFG_REVIEW_SKILL: "cfg:skill" },
      { prompt: "x", task_type: "review" },
    );
    assert.match(skill.message as string, /"cfg:skill"/);

    // env command is bogus; only the config command can start a child
    const viaCfg = await runFresh(
      {
        QWEN_SUBAGENT_ACP_CMD: JSON.stringify(["/nonexistent/qwen"]),
        QWEN_SUBAGENT_CFG_ACP_CMD: JSON.stringify([process.execPath, fakeAcpPath]),
      },
      { prompt: "x" },
    );
    assert.equal(viaCfg.error_code, undefined);
    assert.ok(typeof viaCfg.session_id === "string");
  });

  it("returns structured_output for valid JSON, even fenced across chunks", async () => {
    await withMcpClient({}, async (client) => {
      const ok = parseToolJson(
        await client.callTool({
          name: "qwen_run",
          arguments: { prompt: "[JSON_OK]", json_schema: schema },
        }),
      );
      assert.deepEqual(ok.structured_output, { c: "red" });
    });
  });

  // Qwen chunks carry no messageId: the final message starts after the last tool_call, so narration before a tool
  // call is not part of the JSON.
  it("validates json_schema against the final message after narration and a tool call", async () => {
    await withMcpClient({}, async (client) => {
      const res = parseToolJson(
        await client.callTool({
          name: "qwen_run",
          arguments: { prompt: "[JSON_AFTER_NARRATION]", json_schema: schema },
        }),
      );
      assert.deepEqual(res.structured_output, { c: "red" });
      assert.equal(res.response, 'I will check the file.{"c":"red"}');
    });
  });

  it("returns usage null on timeout even when a usage_update carries a usage object", async () => {
    await withMcpClient({ QWEN_SUBAGENT_CANCEL_GRACE_MS: "150" }, async (client) => {
      const res = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "[USAGE_IN_UPDATE] [SLOW:2000]", timeout_ms: 100 },
      });
      assert.equal(res.isError, true);
      const body = parseToolJson(res);
      assert.equal(body.error_code, "timeout");
      assert.equal(body.usage, null);
    });
  });

  it("returns schema_mismatch and keeps the session on bad or non-JSON replies", async () => {
    await withMcpClient({}, async (client) => {
      const bad = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "[JSON_BAD]", json_schema: schema },
      });
      assert.equal(bad.isError, true);
      const badJson = parseToolJson(bad);
      assert.equal(badJson.error_code, "schema_mismatch");
      assert.notEqual(badJson.session_id, null);
      assert.equal(badJson.hint, "Follow up with session_id asking for JSON only.");

      const echo = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "plain", json_schema: schema },
      });
      assert.equal(echo.isError, true);
      assert.equal(parseToolJson(echo).error_code, "schema_mismatch");
      assert.match(parseToolJson(echo).message as string, /reply is not JSON; reply starts: pid=/);
    });
  });

  it("redacts the API key and sk- tokens from the schema_mismatch message", async () => {
    const key = "dummy-key-for-redaction-test";
    await withMcpClient({ OPENAI_API_KEY: key }, async (client) => {
      const res = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "[JSON_LEAK]", json_schema: schema },
      });
      assert.equal(res.isError, true);
      const body = parseToolJson(res);
      assert.equal(body.error_code, "schema_mismatch");
      const text = JSON.stringify(body);
      assert.equal(text.includes(key), false);
      assert.equal(text.includes("sk-PLANTEDKEY0000"), false);
    });
  });

  it("keeps tool_errors and the turn_end log on a schema_mismatch turn", async () => {
    await withTmpDir("qwen-c39-", async (tmpDir) => {
      const logFile = path.join(tmpDir, "qwen.jsonl");
      await withMcpClient({ QWEN_SUBAGENT_LOG_FILE: logFile }, async (client) => {
        const res = await client.callTool({
          name: "qwen_run",
          arguments: { prompt: "[TOOL_FAIL:1][JSON_BAD]", json_schema: schema },
        });
        assert.equal(res.isError, true);
        const body = parseToolJson(res);
        assert.equal(body.error_code, "schema_mismatch");
        assert.equal((body.tool_errors as unknown[]).length, 1);
      });
      const events = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const ends = events.filter((e) => e.event === "turn_end");
      assert.equal(events.filter((e) => e.event === "turn_start").length, ends.length);
      assert.deepEqual(
        ends.map((e) => e.error_code),
        ["schema_mismatch"],
      );
    });
  });

  it("rejects an uncompilable json_schema before any qwen call", async () => {
    await withMcpClient({ QWEN_SUBAGENT_ACP_CMD: '["/nonexistent/qwen"]' }, async (client) => {
      const res = await client.callTool({
        name: "qwen_run",
        arguments: { prompt: "x", json_schema: { $ref: "#/nope" } },
      });
      assert.equal(res.isError, true);
      assert.equal(parseToolJson(res).error_code, "invalid_request");
    });
  });
});
