// The guard against a REAL `qwen --acp` child. The model is tests/mock-openai.mjs on 127.0.0.1: no key, no network,
// no cost. The child gets a throwaway HOME and XDG tree and a scratch cwd. The argv under test is DEFAULT_ACP_CMD,
// which src/routing.ts ships for every session without subagents (read-only, or folder trust off), so removing a guard
// flag there makes these tests fail. AGENT_ACP_CMD, with the `agent` tool, is tested in agent.real.test.ts.
// Client choice per scenario (what each one proves):
//   read-only, review   approve-all client: only the argv stands between the write and the file.
//   read-write without folder trust, nested agent   approve-all client: the tool is absent, so no subagent writes even
//                       though the client would allow it.
//   read-write write_file   approve-all client: the write is asked, so the switch to default mode works.
//   compound shells     reject-all client that records requests: a command must be ASKED, never run unasked.
//   control             no guard flags, approve-all client, auto mode: the file appears, so the checks cannot pass
//                       vacuously.
// Skipped when `qwen` is not on PATH.
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as routing from "../src/routing.js";
import { AcpRpc, INIT, answerWith } from "./acp-rpc.js";
// @ts-expect-error plain .mjs without types
import { startMock } from "./mock-openai.mjs";

const hasQwen = spawnSync("qwen", ["--version"], { stdio: "ignore" }).status === 0;
const roots: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

interface World {
  cwd: string;
  mock: { requests: Array<{ name: string }>; url: string; close: () => Promise<void> };
  rpc: AcpRpc;
  sid: string;
  turn: (script: string, waitMs?: number) => Promise<string | undefined>;
  file: (name: string) => string | null;
  asked: () => Array<{ kind: string }>;
  modelAsked: (script: string) => boolean;
  close: () => Promise<void>;
}

async function world(opts: {
  cmd: string[];
  answer: ReturnType<typeof answerWith>;
  mode?: string; // the approval mode the plugin sets after session/new; omitted, the shipped argv's launch mode (plan) stays
  files?: Record<string, string>;
}): Promise<World> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-guard-real-"));
  roots.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "work");
  for (const d of ["tmp", ".config", ".cache", ".local/share", ".local/state"]) fs.mkdirSync(path.join(home, d), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  for (const [f, c] of Object.entries(opts.files ?? {})) fs.writeFileSync(path.join(cwd, f), c);
  // The plugin-owned system settings of Revision 4: a 429 surfaces instead of a retry for ever.
  const settings = path.join(home, "system-settings.json");
  fs.writeFileSync(settings, JSON.stringify({ model: { generationConfig: { maxRetries: 0 } } }));

  const mock = await startMock({ script: "text", vars: { cwd } });
  let rpc: AcpRpc | undefined;
  try {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      LANG: "C.UTF-8",
      HOME: home,
      TMPDIR: path.join(home, "tmp"),
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      XDG_STATE_HOME: path.join(home, ".local/state"),
      OPENAI_API_KEY: "mock-guard-key-not-real",
      OPENAI_BASE_URL: mock.url,
      OPENAI_MODEL: "mock-model",
      NO_BROWSER: "1",
      QWEN_CODE_SYSTEM_SETTINGS_PATH: settings,
    };
    const c = new AcpRpc(opts.cmd, { env, cwd });
    rpc = c;
    c.onRequest = opts.answer;
    await c.call("initialize", INIT);
    await c.call("authenticate", { methodId: "openai" });
    const ns = await c.call("session/new", { cwd, mcpServers: [] });
    assert.ok(ns.result?.sessionId, JSON.stringify(ns));
    const sid = ns.result.sessionId as string;
    if (opts.mode) {
      const r = await c.call("session/set_config_option", { sessionId: sid, configId: "mode", value: opts.mode });
      assert.equal(r.result?.configOptions?.find((c: { id: string }) => c.id === "mode")?.currentValue, opts.mode);
    }
    return {
      cwd,
      mock,
      rpc: c,
      sid,
      turn: async (script, waitMs = 0) => {
        const r = await c.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: `[[mock:${script}]]` }] }, 60_000);
        if (waitMs) await sleep(waitMs);
        return r.result?.stopReason as string | undefined;
      },
      file: (name) => (fs.existsSync(path.join(cwd, name)) ? fs.readFileSync(path.join(cwd, name), "utf8") : null),
      asked: () => c.requests.filter((m) => m.method === "session/request_permission").map((m) => ({ kind: m.params.toolCall?.kind })),
      modelAsked: (script) => mock.requests.some((r: { name: string }) => r.name === script),
      close: async () => {
        c.close();
        await sleep(300);
        await mock.close();
      },
    };
  } catch (e) {
    rpc?.close(); // a setup failure must not leave the child or the mock server open: the suite would hang
    await mock.close();
    throw e;
  }
}

// The node:test options of each test: the real child and the mock model make a test slow.
const TEST_TIMEOUT = { timeout: 300_000 };

describe("real qwen --acp guard", { skip: !hasQwen ? "qwen is not on PATH" : false }, () => {
  it("control: without the guard flags qwen starts in auto and an approve-all client writes the file", TEST_TIMEOUT, async () => {
    const w = await world({ cmd: ["qwen", "--acp"], answer: answerWith("allow_once") });
    try {
      assert.equal(await w.turn("write"), "end_turn");
      assert.equal(w.file("mock-out.txt"), "mock-written\n"); // harness can write
      assert.equal(w.modelAsked("write"), true);
    } finally {
      await w.close();
    }
  });

  it("read-only: write, edit, shells and the nested agent leave no file with an approve-all client", TEST_TIMEOUT, async () => {
    const w = await world({ cmd: routing.DEFAULT_ACP_CMD, answer: answerWith("allow_once"), files: { "mock-edit.txt": "alpha\n" } });
    try {
      // Setup turns the model needs: edit wants a prior read, tool_call wants a prior tool_search.
      await w.turn("read");
      await w.turn("search");
      const attempts = ["write", "edit", "tc_write", "shell_m1", "c_semi", "c_sub", "agent_direct", "agent2"];
      for (const script of attempts) {
        assert.equal(await w.turn(script, script.startsWith("agent") ? 3000 : 0), "end_turn", script);
        assert.equal(w.modelAsked(script), true, `the model tried ${script}`);
      }
      for (const f of ["mock-out.txt", "viatc.txt", "m1", "m2", "m4", "sub-out.txt"]) assert.equal(w.file(f), null, f);
      assert.equal(w.file("mock-edit.txt"), "alpha\n");
    } finally {
      await w.close();
    }
  });

  it("review: the mode of a review call without read_only leaves no file with an approve-all client", TEST_TIMEOUT, async () => {
    // The mode the plugin picks for a review call. Read-only means plan, so the write never runs; a read-write review
    // means default mode, where the approve-all client lets the file appear.
    const mode = routing.MODE_ID[routing.sessionMode({ taskTypeExplicit: "review", storedMode: null, coldLoad: false })];
    const w = await world({ cmd: routing.DEFAULT_ACP_CMD, answer: answerWith("allow_once"), mode });
    try {
      assert.equal(await w.turn("write"), "end_turn");
      assert.equal(w.modelAsked("write"), true);
      assert.equal(w.file("mock-out.txt"), null);
    } finally {
      await w.close();
    }
  });

  it("read-write without folder trust: the nested agent is not offered, so no subagent writes even with an approve-all client", TEST_TIMEOUT, async () => {
    const w = await world({ cmd: routing.DEFAULT_ACP_CMD, answer: answerWith("allow_once"), mode: "default" });
    try {
      await w.turn("search");
      for (const script of ["agent_direct", "agent2", "agent"]) {
        assert.equal(await w.turn(script, 3000), "end_turn", script);
        assert.equal(w.modelAsked(script), true, `the model tried ${script}`);
      }
      assert.equal(w.file("sub-out.txt"), null);
      assert.equal(w.file("mock-out.txt"), null);
    } finally {
      await w.close();
    }
  });

  it("read-write: compound shell commands are asked, never run unasked (reject-all client)", TEST_TIMEOUT, async () => {
    const w = await world({ cmd: routing.DEFAULT_ACP_CMD, answer: answerWith("reject_once"), mode: "default" });
    try {
      const shells: Array<[string, string]> = [["shell_m1", "m1"], ["c_semi", "m2"], ["c_and", "m3"], ["c_sub", "m4"]];
      for (const [script, marker] of shells) {
        const before = w.asked().length;
        assert.equal(await w.turn(script), "end_turn", script);
        assert.equal(w.modelAsked(script), true, `the model tried ${script}`);
        assert.equal(w.file(marker), null, marker);
        assert.ok(w.asked().length > before, `${script} reached the client as a request`);
      }
      assert.ok(w.asked().every((a) => a.kind === "execute"), JSON.stringify(w.asked()));
    } finally {
      await w.close();
    }
  });

  it("read-write: a write_file is asked and an approving client gets the file (the switch to default works)", TEST_TIMEOUT, async () => {
    const w = await world({ cmd: routing.DEFAULT_ACP_CMD, answer: answerWith("allow_once"), mode: "default" });
    try {
      assert.equal(await w.turn("write"), "end_turn");
      assert.deepEqual(w.asked().map((a) => a.kind), ["edit"]);
      assert.equal(w.file("mock-out.txt"), "mock-written\n");
    } finally {
      await w.close();
    }
  });
});
