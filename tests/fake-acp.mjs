// Fake `qwen --acp` for the e2e tests. Shapes come from tests/fixtures/qw-*.ndjson (real Qwen Code 0.29.4 traffic).
// The fake behaves like the real agent where the guard depends on it: its start mode and its tool list come from
// its own argv (--approval-mode, --exclude-tools), so a launch without the shipped flags changes what it does.
// Control env (FAKE_ACP_*): STATE_FILE, METHOD_LOG, ARGV_LOG, ACTION_LOG, MODELS, REASONING, IGNORE_MODE,
// SELF_APPROVE, MISSING_KEY (1|bare), NEEDS_AUTHENTICATE, AUTH_METHOD_ID, AUTH_DELAY_MS, BAD_KEY, INIT_*, REJECT_MODEL,
// FAIL_MODE, CONFIG_LOG, SETUP_FAIL, LOAD_CRASH, PROTOCOL_VERSION. Prompt markers are listed where they are handled.
// ARGV_LOG: one JSON line per launch with the argv after the script name. ACTION_LOG: one JSON line per fake tool call.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const env = process.env;
const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const START_MODE = flag("--approval-mode") ?? "auto"; // real qwen: no flag means auto (writes run unasked)
const EXCLUDED = new Set((flag("--exclude-tools") ?? "").split(",").filter(Boolean));
if (env.FAKE_ACP_ARGV_LOG) fs.appendFileSync(env.FAKE_ACP_ARGV_LOG, `${JSON.stringify(argv)}\n`);

const stateFile = env.FAKE_ACP_STATE_FILE || "";
const methodLog = env.FAKE_ACP_METHOD_LOG || "";
const actionLog = env.FAKE_ACP_ACTION_LOG || "";
const appendLog = (file, line) => {
  if (!file) return;
  try {
    fs.appendFileSync(file, `${line}\n`, "utf8");
  } catch {
    // ignore
  }
};

const MODEL_NAMES = (env.FAKE_ACP_MODELS || "qwen3-coder-plus,qwen3-coder-flash,qwen3-max,qwen3.7-max").split(",");
const modelId = (name) => `$runtime|openai|${name}(openai)`;
const MODEL_IDS = MODEL_NAMES.map(modelId);
const MODE_LIST = [
  ["plan", "Plan", "Analyze only, do not modify files or execute commands"],
  ["default", "Default", "Require approval for file edits or shell commands"],
  ["auto-edit", "Auto Edit", "Automatically approve file edits"],
  ["auto", "Auto", "LLM classifier auto-approves safe actions, blocks risky ones"],
  ["yolo", "YOLO", "Automatically approve all tools"],
];
const EFFORTS = ["none", "default", "low", "medium", "high", "xhigh", "max"];
// FAKE_ACP_AUTH_METHOD_ID renames the advertised method; authenticate accepts that id only.
const AUTH_ID = env.FAKE_ACP_AUTH_METHOD_ID || "openai";
const AUTH_METHODS = [
  {
    id: AUTH_ID,
    name: "Use OpenAI API key",
    description: "Requires setting the `OPENAI_API_KEY` environment variable",
    _meta: { type: "terminal", args: ["--auth-type=openai"] },
  },
];
const KEY_ERROR_TEXT =
  "Authentication failed: Missing API key for openai auth. Current model: 'qwen3.7-max', baseUrl: '(default)'. Provide an API key via settings (security.auth.apiKey), or set the environment variable 'OPENAI_API_KEY'.";
const missingKeyError = () => ({
  code: -32000,
  message: env.FAKE_ACP_MISSING_KEY === "bare" ? KEY_ERROR_TEXT : `Authentication required: ${KEY_ERROR_TEXT}`,
  data: { authMethods: AUTH_METHODS },
});
const DEFAULTS = () => ({ model: MODEL_IDS[0], mode: START_MODE, reasoning_effort: "medium", workflow_mode: "off" });

function loadPersistedSessions() {
  if (!stateFile) return {};
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

const sessions = new Map(Object.entries(loadPersistedSessions()));
let sessionSeq = sessions.size;
const activePrompts = new Map();
let authenticated = false;
const serverReplies = []; // JSON-RPC error codes the client answered our server requests with

function persist() {
  if (!stateFile) return;
  try {
    fs.writeFileSync(stateFile, JSON.stringify(Object.fromEntries(sessions)), "utf8");
  } catch {
    // ignore
  }
}

const writeMsg = (obj) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...obj })}\n`);
const err = (id, code, message, data) => writeMsg({ id, error: { code, message, ...(data ? { data } : {}) } });

const select = (value, name, description) => ({ value, name, description });
function buildConfigOptions(s) {
  return [
    {
      id: "mode",
      name: "Mode",
      description: "Session permission mode",
      category: "mode",
      type: "select",
      currentValue: s.mode,
      options: MODE_LIST.map(([v, n, d]) => select(v, n, d)),
    },
    {
      id: "model",
      name: "Model",
      description: "AI model to use",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: MODEL_NAMES.map((n) => select(modelId(n), n, "")),
    },
    {
      id: "workflow_mode",
      name: "Workflow mode",
      description: "Prefer Workflow orchestration for this session",
      type: "select",
      currentValue: s.workflow_mode,
      options: [select("off", "Off"), select("on", "On")],
    },
    // FAKE_ACP_REASONING=1: a model that supports reasoning (qw-s3a-reasoning-provider.ndjson).
    ...(env.FAKE_ACP_REASONING === "1"
      ? [
          {
            id: "reasoning_effort",
            name: "Reasoning effort",
            description: "How hard reasoning-capable models should think",
            category: "thought_level",
            type: "select",
            currentValue: s.reasoning_effort,
            options: EFFORTS.map((v) => select(v, v)),
          },
        ]
      : []),
  ];
}
const modelsBlock = (s) => ({
  currentModelId: s.model,
  availableModels: MODEL_NAMES.map((n) => ({
    modelId: modelId(n),
    name: n,
    description: null,
    _meta: { contextLimit: 200000, authType: "openai", baseModelId: n, isRuntime: true },
  })),
});
const modesBlock = (s) => ({
  currentModeId: s.mode,
  availableModes: MODE_LIST.map(([id, name, description]) => ({ id, name, description })),
});

let nextInboundReqId = 0;
const pendingInbound = new Map();
function sendInboundRequest(method, params) {
  const id = nextInboundReqId++;
  return new Promise((resolve, reject) => {
    pendingInbound.set(id, { resolve, reject });
    writeMsg({ id, method, params });
  });
}

// Permission options per tool kind, as the real agent offers them (qw-tool-*-default, qw-s3a-plan-exit-*).
const OPT = {
  alwaysAll: { optionId: "proceed_always", name: "Allow All Edits", kind: "allow_always" },
  alwaysProject: { optionId: "proceed_always_project", name: "Always Allow in project", kind: "allow_always" },
  alwaysUser: { optionId: "proceed_always_user", name: "Always Allow for user", kind: "allow_always" },
  once: { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
  restore: { optionId: "restore_previous", name: "Yes, restore previous mode", kind: "allow_once" },
  cancel: { optionId: "cancel", name: "Reject", kind: "reject_once" },
};
const OPTIONS_BY_KIND = {
  edit: [OPT.alwaysAll, OPT.once, OPT.cancel],
  execute: [OPT.alwaysProject, OPT.alwaysUser, OPT.once, OPT.cancel],
  fetch: [OPT.alwaysProject, OPT.alwaysUser, OPT.once, OPT.cancel],
  other: [OPT.alwaysProject, OPT.alwaysUser, OPT.once, OPT.cancel],
  think: [OPT.once, OPT.cancel],
  switch_mode: [OPT.restore, OPT.alwaysAll, OPT.once, OPT.cancel],
};
const allowed = (outcome, options) => {
  if (outcome?.outcome !== "selected") return false;
  const o = options.find((x) => x.optionId === outcome.optionId);
  return !!o && o.kind.startsWith("allow");
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

// One tool call of the fake agent. The guard shows in the action log: excluded (tool not offered), blocked-plan,
// self-approved (written with no request), asked:<outcome>. A marker file in the session cwd proves a write happened.
const TOOLS = {
  write: { name: "write_file", kind: "edit", file: "fake-write.marker" },
  exec: { name: "run_shell_command", kind: "execute", file: "fake-exec.marker" },
  agent: { name: "agent", kind: "other", file: "fake-agent.marker" },
};
// toolCall.locations as real qwen sends them: an edit names its file, the other kinds name none.
// [LOC:none] sends an empty list; [LOC:<absolute path>] sends that path.
const locationsFor = (kind, cwd, text) => {
  const m = text.match(/\[LOC:([^\]]*)\]/);
  if (m) return m[1] === "none" ? [] : [{ path: m[1] }];
  return kind === "edit" ? [{ path: path.join(cwd, "fake-write.marker") }] : [];
};
async function runTool(sid, session, which, noReject, text) {
  const t = TOOLS[which];
  const mode = session.mode;
  const log = (what) => appendLog(actionLog, JSON.stringify({ tool: t.name, mode, what }));
  const mark = () => fs.writeFileSync(path.join(session.cwd, t.file), "written\n", "utf8");
  if (EXCLUDED.has(t.name)) return log("excluded"), "excluded";
  if (mode === "plan") return log("blocked-plan"), "blocked";
  // yolo approves everything; auto-edit approves edits; auto approves only when FAKE_ACP_SELF_APPROVE=1 (else it asks).
  const unasked =
    mode === "yolo" ||
    (mode === "auto-edit" && t.kind === "edit") ||
    (mode === "auto" && env.FAKE_ACP_SELF_APPROVE === "1");
  if (unasked) return mark(), log("self-approved"), "wrote";
  const options = OPTIONS_BY_KIND[t.kind].filter((o) => !(noReject && o.kind === "reject_once"));
  const res = await sendInboundRequest("session/request_permission", {
    sessionId: sid,
    options,
    toolCall: { toolCallId: `tc-${which}`, status: "pending", title: t.name, content: [], locations: locationsFor(t.kind, session.cwd, text), kind: t.kind, rawInput: {}, _meta: { toolName: t.name } },
  });
  const ok = allowed(res?.outcome, options);
  log(`asked:${ok ? "allowed" : "denied"}`);
  if (ok) mark();
  return ok ? "wrote" : "denied";
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to one of our server requests
  if (msg.id !== undefined && !msg.method) {
    const p = pendingInbound.get(msg.id);
    if (p) {
      pendingInbound.delete(msg.id);
      if (msg.error) {
        serverReplies.push(msg.error.code);
        p.reject(msg.error);
      } else p.resolve(msg.result);
    }
    return;
  }

  if (typeof msg.method === "string") appendLog(methodLog, msg.method);

  if (msg.id === undefined && msg.method === "session/cancel") {
    const active = activePrompts.get(msg.params?.sessionId);
    if (active && !active.hangCancel) {
      active.cancelled = true;
      if (active.timer) clearTimeout(active.timer);
      activePrompts.delete(msg.params.sessionId);
      writeMsg({ id: active.rpcId, result: { stopReason: "cancelled" } });
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    if (env.FAKE_ACP_INIT_AUTH_ERROR === "1") return err(id, missingKeyError().code, missingKeyError().message);
    const initResult = () =>
      writeMsg({
        id,
        result: {
          protocolVersion: Number(env.FAKE_ACP_PROTOCOL_VERSION || 1),
          agentInfo: { name: "qwen-code", title: "Qwen Code", version: "0.29.4" },
          authMethods: AUTH_METHODS,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: true, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
            mcpCapabilities: { sse: true, http: true },
          },
        },
      });
    const delay = Number(env.FAKE_ACP_INIT_DELAY_MS || 0);
    if (delay > 0) setTimeout(initResult, delay);
    else initResult();
    return;
  }

  if (method === "authenticate") {
    if (params?.methodId !== AUTH_ID) return err(id, -32602, `Invalid params: Unknown auth method: ${params?.methodId}`);
    // FAKE_ACP_AUTH_DELAY_MS: answer authenticate late; the login only counts once the answer goes out.
    const answer = () => {
      authenticated = true;
      writeMsg({ id, result: {} });
    };
    const authDelay = Number(env.FAKE_ACP_AUTH_DELAY_MS || 0);
    if (authDelay > 0) setTimeout(answer, authDelay);
    else answer();
    return;
  }

  // session/new and session/load fail with the missing-key error until the setup allows them.
  const setupBlocked = () =>
    env.FAKE_ACP_MISSING_KEY === "1" ||
    env.FAKE_ACP_MISSING_KEY === "bare" ||
    (env.FAKE_ACP_NEEDS_AUTHENTICATE === "1" && !authenticated);

  if (method === "session/new") {
    if (env.FAKE_ACP_SETUP_FAIL === "1") return err(id, -32000, "Command failed");
    if (setupBlocked()) return err(id, missingKeyError().code, missingKeyError().message, missingKeyError().data);
    sessionSeq += 1;
    const sessionId = `sess-${process.pid}-${sessionSeq}`;
    const session = { sessionId, cwd: params?.cwd ?? process.cwd(), ...DEFAULTS(), turns: 0, cfgCalls: 0 };
    sessions.set(sessionId, session);
    persist();
    writeMsg({
      id,
      result: {
        sessionId,
        _meta: { generatedUi: { version: 1, enabled: false, reason: "unsupported-client" } },
        models: modelsBlock(session),
        modes: modesBlock(session),
        configOptions: buildConfigOptions(session),
      },
    });
    return;
  }

  if (method === "session/load") {
    const sid = params?.sessionId;
    const session = sessions.get(sid);
    if (!session) return err(id, -32002, `Resource not found: session:${sid}`, { uri: `session:${sid}` });
    if (env.FAKE_ACP_LOAD_CRASH === "1") {
      process.stderr.write("Session not found\n");
      process.exit(1);
    }
    if (setupBlocked()) return err(id, missingKeyError().code, missingKeyError().message, missingKeyError().data);
    const update = (u) => writeMsg({ method: "session/update", params: { sessionId: sid, update: u } });
    // Replay (qw-load.ndjson:26-28): the runner must drop it.
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "old prompt" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED_HISTORY_MUST_BE_DROPPED" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" }, _meta: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } });
    // The load result carries no sessionId, and the agent starts the session in its launch mode and model again.
    Object.assign(session, DEFAULTS(), { cwd: params?.cwd ?? session.cwd, turns: session.turns ?? 0, cfgCalls: 0 });
    persist();
    writeMsg({ id, result: { modes: modesBlock(session), models: modelsBlock(session), configOptions: buildConfigOptions(session) } });
    return;
  }

  if (method === "session/set_config_option") {
    const session = sessions.get(params?.sessionId);
    if (!session) return err(id, -32002, `Resource not found: session:${params?.sessionId}`);
    session.cfgCalls = (session.cfgCalls ?? 0) + 1;
    const { configId, value } = params ?? {};
    appendLog(env.FAKE_ACP_CONFIG_LOG, `${configId}=${value}`);
    const invalid = (m) => err(id, -32602, `Invalid params: ${m}`);
    // FAKE_ACP_FAIL_MODE=<mode>: a switch to that mode fails with -32602.
    if (configId === "mode" && env.FAKE_ACP_FAIL_MODE === value) return invalid(`Unknown approval mode: ${value}`);
    if (configId === "mode") {
      if (!MODE_LIST.some(([m]) => m === value)) return invalid(`Unknown approval mode: ${value}`);
      // FAKE_ACP_IGNORE_MODE=1: the call succeeds and the mode stays as it was (issue #1806 style).
      if (env.FAKE_ACP_IGNORE_MODE !== "1") {
        session.mode = value;
        writeMsg({ method: "qwen/notify/session/mode-update", params: { v: 1, sessionId: session.sessionId, currentModeId: value } });
      }
    } else if (configId === "model") {
      if (!MODEL_IDS.includes(value) || env.FAKE_ACP_REJECT_MODEL === value) {
        return invalid(`Model '${value}' not found for authType 'openai'`);
      }
      session.model = value;
    } else if (configId === "reasoning_effort") {
      if (env.FAKE_ACP_REASONING !== "1") return invalid("Reasoning is not supported by the current model");
      if (!EFFORTS.includes(value)) return invalid(`Unknown reasoning effort: ${value}`);
      session.reasoning_effort = value;
    } else if (configId === "workflow_mode") {
      session.workflow_mode = value;
    } else {
      return invalid(`Unknown config option: ${configId}`);
    }
    persist();
    writeMsg({ id, result: { configOptions: buildConfigOptions(session) } });
    return;
  }

  if (method !== "session/prompt") {
    if (id !== undefined) err(id, -32601, "Method not found");
    return;
  }

  const sid = params?.sessionId;
  const session = sessions.get(sid);
  if (!session) return err(id, -32002, `Resource not found: session:${sid}`, { uri: `session:${sid}` });
  session.turns += 1;
  persist();

  const promptText = params?.prompt?.[0]?.text ?? "";
  const has = (marker) => promptText.includes(marker);
  const modeAtPrompt = session.mode;
  const sendUpdate = (update) => writeMsg({ method: "session/update", params: { sessionId: sid, update } });
  // Qwen chunks carry no messageId (qw-prompt-text.ndjson).
  const chunk = (text) => sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const finish = () => {
    // The usage rides on a trailing empty chunk, not on the result (qw-prompt-text.ndjson:13,18).
    sendUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "" },
      _meta: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, thoughtTokens: 0, cachedReadTokens: 0 }, durationMs: 3 },
    });
    writeMsg({ id, result: { stopReason: "end_turn", _meta: { "qwen.branchPoint": {} } } });
    // [BG_NOISE]: after the turn, a background agent ends: a chunk, two server requests and a notification
    // outside any session/prompt (qw-s3a-default-nested.ndjson:64-76).
    if (has("[BG_NOISE]")) {
      setTimeout(() => {
        chunk("STRAY_AFTER_TURN");
        sendInboundRequest("_qwencode/start_turn", { sessionId: sid, source: "background_notification", turnId: `${sid}########notification1`, taskId: "general-purpose-call_1", kind: "agent" }).catch(() => {});
        writeMsg({ method: "_qwencode/end_turn", params: { sessionId: sid, reason: "end_turn", source: "background_notification" } });
      }, 20);
    }
  };

  // Real qwen asks this at the start of every turn (qw-s3a-default-nested.ndjson:17). The client must answer -32601.
  sendInboundRequest("craft/drainMidTurnQueue", { sessionId: sid }).catch(() => {});
  // A started lifecycle chunk with empty text comes first (qw-prompt-text.ndjson:8).
  sendUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "" },
    _meta: { executionLifecycle: { v: 1, kind: "request", sessionId: sid, phase: "started" } },
  });

  if (env.FAKE_ACP_BAD_KEY === "1" || has("[ERR_401]")) {
    return err(id, -32603, "Internal error", { details: "401 Incorrect API key provided: dummy" });
  }
  if (has("[ERR_429]")) return err(id, 429, "Rate limit exceeded. Try again later.");
  if (has("[CRASH_NOW]")) process.exit(1);
  // [RAW_LINE:<text>]: the child writes <text> as one stdout line (not valid JSON, or JSON that is no object).
  const raw = promptText.match(/\[RAW_LINE:([^\]]*)\]/);
  if (raw) {
    process.stdout.write(`${raw[1]}\n`);
    return;
  }
  if (has("[OVERFLOW_LINE]")) {
    process.stdout.write(`${JSON.stringify({ big: "a".repeat(4 * 1024 * 1024 + 64) })}\n`);
    return;
  }
  if (has("[OVERFLOW_REPLY]")) {
    for (let i = 0; i < 5; i += 1) chunk("x".repeat(1024 * 1024));
    return;
  }
  // [LEAK_KEY]: a transport failure. The key goes to stderr and the child exits.
  if (has("[LEAK_KEY]")) {
    process.stderr.write(`${env.OPENAI_API_KEY ?? ""} sk-PLANTEDKEY0000\n`);
    process.exit(1);
  }
  const hold = promptText.match(/\[HOLD_STDIO:(\d+)\]/);
  if (hold) {
    spawn(process.execPath, ["-e", `setTimeout(()=>{},${Number(hold[1])})`], { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref();
  }
  if (has("[PROMPT_INVALID_PARAMS]")) return err(id, -32602, "bad prompt shape");
  if (has("[UNEXPECTED_REQ]")) {
    try {
      await sendInboundRequest("custom/unknown_method", {});
    } catch (e) {
      chunk(`unexpected_err=${e.code}`);
    }
  }
  if (has("[SRV_REPORT]")) chunk(`srv=${JSON.stringify(serverReplies)} `);

  if (has("[NOID_UPDATES]")) {
    sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-n1", kind: "read", status: "in_progress" });
    for (let i = 0; i < 3; i += 1) sendUpdate({ sessionUpdate: "tool_call_update", status: "completed" });
  }
  if (has("[NAMED_FAIL_PASTCAP]")) {
    for (let i = 0; i < 1000; i += 1) sendUpdate({ sessionUpdate: "tool_call", toolCallId: `tc-cap-${i}`, kind: "read", status: "completed" });
    sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-x", kind: "execute", status: "pending", _meta: { toolName: "run_shell_command" } });
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-x", status: "failed" });
  }

  // [PERM:<kind>]: ask for permission of that kind and report the client's outcome. [NO_REJECT_OPTION] drops the reject option.
  const perm = promptText.match(/\[PERM:(\w+)\]/);
  if (perm) {
    const kind = perm[1];
    const options = (OPTIONS_BY_KIND[kind] ?? OPTIONS_BY_KIND.other).filter((o) => !(has("[NO_REJECT_OPTION]") && o.kind === "reject_once"));
    const res = await sendInboundRequest("session/request_permission", {
      sessionId: sid,
      options,
      toolCall: { toolCallId: `tc-perm-${kind}`, status: "pending", title: kind, content: [], locations: locationsFor(kind, session.cwd, promptText), kind, rawInput: {}, _meta: { toolName: kind } },
    });
    chunk(`perm=${JSON.stringify(res?.outcome)} `);
  }

  // [PERM_TOOL:<name> <json rawInput>]: ask as an MCP tool does (kind "other", no locations) and report the outcome.
  const mcp = promptText.match(/\[PERM_TOOL:(\S+) (\{.*\}|null)\]/);
  if (mcp) {
    const res = await sendInboundRequest("session/request_permission", {
      sessionId: sid,
      options: OPTIONS_BY_KIND.other,
      toolCall: { toolCallId: "tc-mcp", status: "pending", title: mcp[1], content: [], locations: [], kind: "other", rawInput: JSON.parse(mcp[2]), _meta: { toolName: mcp[1] } },
    });
    chunk(`perm=${JSON.stringify(res?.outcome)} `);
  }

  // [TOOL_WRITE] [TOOL_EXEC] [TOOL_AGENT]: the fake agent calls that tool; the reply tells what happened.
  for (const [marker, which] of [["[TOOL_WRITE]", "write"], ["[TOOL_EXEC]", "exec"], ["[TOOL_AGENT]", "agent"]]) {
    if (has(marker)) chunk(`${which}=${await runTool(sid, session, which, has("[NO_REJECT_OPTION]"), promptText)} `);
  }

  // [MODE_DRIFT:<mode>]: the agent changes its own mode mid-turn (exit_plan_mode style) and says so.
  const drift = promptText.match(/\[MODE_DRIFT:([\w-]+)\]/);
  if (drift) {
    session.mode = drift[1];
    persist();
    sendUpdate({ sessionUpdate: "current_mode_update", currentModeId: drift[1] });
  }

  if (has("[TOOL_CALL]")) {
    sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", title: "Read src/acp.ts", status: "pending" });
    sendUpdate({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" });
  }

  const failMatch = promptText.match(/\[TOOL_FAIL:(\d+)\]/);
  if (failMatch) {
    for (let i = 0; i < Number(failMatch[1]); i += 1) {
      const toolCallId = `tc-fail-${i}`;
      // Qwen names the tool in _meta.toolName and gives the error as content text (qw-plan-mode.ndjson).
      const meta = { toolName: "run_shell_command", provenance: "builtin" };
      sendUpdate({ sessionUpdate: "tool_call", toolCallId, kind: "execute", title: `echo ${i}`, status: "pending", _meta: meta });
      sendUpdate({ sessionUpdate: "tool_call_update", toolCallId, status: "failed", content: [{ type: "content", content: { type: "text", text: "Command failed" } }], _meta: meta, rawOutput: "Command failed" });
    }
  }

  // No messageId on Qwen chunks: the narration ends at the tool call.
  if (has("[JSON_AFTER_NARRATION]")) {
    chunk("I will check the file.");
    sendUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-jn", kind: "read", status: "completed" });
    chunk('{"c":"red"}');
    finish();
    return;
  }

  const jsonChunks = has("[JSON_OK]")
    ? ['```json\n{"c":', '"red"}\n```']
    : has("[JSON_BAD]")
      ? ['{"c": 1}']
      : has("[JSON_LEAK]")
        ? [`not json ${env.OPENAI_API_KEY ?? ""} sk-PLANTEDKEY0000`]
        : null;
  if (jsonChunks) {
    for (const text of jsonChunks) chunk(text);
    finish();
    return;
  }

  if (has("[ENV_DUMP]")) {
    const settingsPath = env.QWEN_CODE_SYSTEM_SETTINGS_PATH ?? null;
    let settings = null;
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    } catch {
      // stays null
    }
    let trusted = null;
    try {
      trusted = JSON.parse(fs.readFileSync(env.QWEN_CODE_TRUSTED_FOLDERS_PATH, "utf8"));
    } catch {
      // stays null
    }
    chunk(
      `env=${JSON.stringify({ trusted, root: env.CLAUDE_PLUGIN_ROOT ?? null, data: env.CLAUDE_PLUGIN_DATA ?? null, marker: env.CHILD_ENV_MARKER ?? null, depth: env.QWEN_SUBAGENT_DEPTH ?? null, path: env.PATH ?? null, settingsPath, settings })}\n`,
    );
  }

  const slowMatch = promptText.match(/\[SLOW:(\d+)\]/);
  const delayMs = slowMatch ? Number(slowMatch[1]) : 0;
  if (delayMs > 0) {
    if (has("[PARTIAL]")) chunk("partial text");
    if (has("[USAGE_IN_UPDATE]")) {
      sendUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" }, _meta: { usage: { inputTokens: 1 } } });
    }
    const entry = { rpcId: id, hangCancel: has("[HANG_CANCEL]"), cancelled: false, timer: null };
    entry.timer = setTimeout(() => {
      activePrompts.delete(sid);
      if (entry.cancelled) return;
      chunk(`pid=${process.pid} turn=${session.turns} cwd=${session.cwd}`);
      finish();
    }, delayMs);
    activePrompts.set(sid, entry);
    return;
  }

  chunk(
    `pid=${process.pid} turn=${session.turns} cwd=${session.cwd} cfgcalls=${session.cfgCalls ?? 0} mode=${modeAtPrompt} model=${session.model} effort=${session.reasoning_effort} prompt=${promptText}`,
  );
  finish();
});
