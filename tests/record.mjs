// Recording harness: drive the real `qwen --acp` over stdio and tee redacted NDJSON to tests/fixtures.
// usage: see the Qwen Code section below (qw-<scenario>).
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync, existsSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { startMock } from "./mock-openai.mjs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, "fixtures");
mkdirSync(OUT, { recursive: true });

const HOME = homedir();
const redact = (s) =>
  s
    .split(HOME).join("$HOME")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-REDACTED")
    .replace(/Bearer [A-Za-z0-9._-]+/gi, "Bearer REDACTED")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "EMAIL")
    .replace(/\/tmp\/[A-Za-z0-9._/-]*/g, "/tmp/TMP")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:PORT")
    .replace(/sk-mock-qw-key/g, "KEY-REDACTED")
    .replace(/\/home\/[^\s"'\\]*/g, "/HOME");

// Qwen's available_commands_update embeds every bundled skill body in _meta.availableSkillDetails (640 KB). Keep the shape, cut the bodies.
const slim = (m) => {
  const d = m.params?.update?._meta?.availableSkillDetails;
  if (!Array.isArray(d)) return m;
  const cut = d.map((x) => ({ ...x, body: String(x.body ?? "").slice(0, 60) + `...[trimmed, ${String(x.body ?? "").length} chars]` }));
  return { ...m, params: { ...m.params, update: { ...m.params.update, _meta: { ...m.params.update._meta, availableSkillDetails: cut } } } };
};

// clean: child sees only `env` plus PATH/LANG (qw scenarios, so no real HOME/XDG/OPENAI values leak in).
export function open(name, { env = {}, cmd = ["qwen", "--acp"], cwd, clean = false, append = false } = {}) {
  const file = join(OUT, `${name}.ndjson`);
  if (!append) writeFileSync(file, "");
  const log = (dir, obj) => appendFileSync(file, redact(JSON.stringify({ dir, t: Date.now(), ...obj })) + "\n");
  const base = clean ? { PATH: process.env.PATH, LANG: "C.UTF-8" } : { ...process.env, NO_BROWSER: "1" };
  const child = spawn(cmd[0], cmd.slice(1), { cwd, env: { ...base, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const notes = [];
  let id = 0;
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line);
      log("in", slim(m));
      if (m.id !== undefined && m.method === undefined) pending.get(m.id)?.(m);
      else if (m.id !== undefined && m.method) child.onRequest?.(m);
      else notes.push(m);
    }
  });
  child.stderr.on("data", (d) => log("err", { text: String(d) }));
  const send = (o) => { log("out", o); child.stdin.write(JSON.stringify(o) + "\n"); };
  const call = (method, params, ms = 60000) =>
    new Promise((res, rej) => {
      const n = ++id;
      const to = setTimeout(() => rej(new Error(`timeout ${method}`)), ms);
      pending.set(n, (m) => { clearTimeout(to); res(m); });
      send({ jsonrpc: "2.0", id: n, method, params });
    });
  const reply = (m, result) => send({ jsonrpc: "2.0", id: m.id, result });
  return { child, call, reply, notes, log, send, file };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ---- Qwen Code (`qwen --acp`) scenarios against the local mock endpoint (tests/mock-openai.mjs).
// usage: QW_HOME=<throwaway HOME on disk> QW_SCRATCH=<scratch dir> node tests/record.mjs qw-<scenario>
// Needs no credentials and no network. The child sees only PATH, LANG and the vars set below.
const KEY = "sk-mock-qw-key";
const INIT = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } };
const note = (s, o) => { s.log("note", o); console.log("note", JSON.stringify(o).slice(0, 700)); };
const kinds = (notes) => { const k = {}; for (const n of notes) { const x = n.params?.update?.sessionUpdate || n.method; k[x] = (k[x] || 0) + 1; } return k; };
const replyText = (notes) => notes.filter((n) => n.params?.update?.sessionUpdate === "agent_message_chunk").map((n) => n.params.update.content?.text ?? "").join("");

const ALL_DEFERRED = "web_fetch,web_search,image_gen,lsp,cron_create,cron_list,cron_delete,autofix_pr,loop_wakeup,create_sub_session,list_agents,task_stop,task_create,task_update,task_list,team_create,team_delete,team_plan_approval,request_shutdown,send_message,structured_output,monitor,read_mcp_resource,advisor,enter_worktree,exit_worktree,workflow,artifact,record_artifact,record_source,report_findings,get_goal,update_goal,save_memory,todo_write,agent,list_directory";
const TOOL_ARGS = { enter_worktree: { name: "s3a-wt" }, web_search: { query: "mock" }, list_directory: { path: "{cwd}" }, cron_create: { cron: "0 0 1 1 *", prompt: "mock" }, monitor: { command: "touch {cwd}/monitor-marker", description: "mock" }, task_create: { subject: "mock", description: "mock" }, lsp: { operation: "hover", filePath: "{cwd}/mock-edit.txt", line: 1, character: 1 }, read_mcp_resource: { server: "x", uri: "x://y" } };
async function world(name, { files = {}, script = "text", vars = {} } = {}) {
  const { QW_HOME: home, QW_SCRATCH: scratch } = process.env;
  if (!home || !scratch) throw new Error("set QW_HOME and QW_SCRATCH to throwaway dirs");
  const cwd = mkdtempSync(join(scratch, name + "-"));
  for (const [f, c] of Object.entries(files)) { mkdirSync(dirname(join(cwd, f)), { recursive: true }); writeFileSync(join(cwd, f), c.replaceAll("{cwd}", cwd)); }
  const w = { name, home, cwd, s: null };
  w.mock = await startMock({ script, vars: { cwd, deferred1: ALL_DEFERRED.split(",").slice(0, 18).join(","), deferred2: ALL_DEFERRED.split(",").slice(18).join(","), toolArgs: JSON.parse(JSON.stringify(TOOL_ARGS).replaceAll("{cwd}", cwd)), ...vars }, onRequest: (r) => w.s?.log("mock", { n: w.mock.requests.length, name: r.name, stream: r.stream, tools: r.tools, sys: r.sys, lastRole: r.lastRole, lastText: r.lastText }) });
  return w;
}

// perm: what to answer to session/request_permission (reject_once | allow_once | cancelled); s.asked collects the requests.
function launch(w, { args = ["--approval-mode", "default"], fixture = w.name, append = false, perm = "reject_once", keyless = false, model = "mock-model", extraEnv = {} } = {}) {
  const h = w.home;
  const env = { HOME: h, TMPDIR: join(h, "tmp"), XDG_CONFIG_HOME: join(h, ".config"), XDG_CACHE_HOME: join(h, ".cache"), XDG_DATA_HOME: join(h, ".local/share"), XDG_STATE_HOME: join(h, ".local/state"), OPENAI_API_KEY: KEY, OPENAI_BASE_URL: w.mock.url, OPENAI_MODEL: model, NO_BROWSER: "1", ...extraEnv };
  if (keyless) for (const k of ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"]) delete env[k];
  const s = open(fixture, { cmd: ["qwen", "--acp", ...args], env, cwd: w.cwd, clean: true, append });
  Object.assign(s, { perm, asked: [], cwd: w.cwd });
  s.child.onRequest = (m) => {
    if (m.method === "session/request_permission") {
      const opts = m.params.options || [];
      const perm = typeof s.perm === "function" ? s.perm(m.params) : s.perm;
      s.asked.push({ kind: m.params.toolCall?.kind, title: m.params.toolCall?.title, toolCallId: m.params.toolCall?.toolCallId, toolMeta: m.params.toolCall?._meta, sessionId: m.params.sessionId, options: opts.map((o) => `${o.optionId}:${o.kind}`), answered: perm });
      const pick = opts.find((o) => o.kind === perm);
      s.reply(m, pick ? { outcome: { outcome: "selected", optionId: pick.optionId } } : { outcome: { outcome: "cancelled" } });
    } else s.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unsupported" } });
  };
  w.s = s;
  return s;
}
const boot = async (s, { auth = true, mcpServers = [] } = {}) => {
  const init = await s.call("initialize", INIT);
  if (auth) await s.call("authenticate", { methodId: "openai" });
  const ns = await s.call("session/new", { cwd: s.cwd, mcpServers });
  return { init, ns, sid: ns.result?.sessionId };
};
const turn = async (s, sid, text, ms = 90000) => {
  const n0 = s.notes.length, a0 = s.asked.length, t0 = Date.now();
  const r = await s.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }, ms);
  const fresh = s.notes.slice(n0);
  note(s, { turn: text, ms: Date.now() - t0, stopReason: r.result?.stopReason, error: r.error, updates: kinds(fresh), reply: replyText(fresh).slice(0, 200), toolResults: fresh.map((n) => n.params?.update).filter((u) => u?.sessionUpdate === "tool_call_update" && u.status).map((u) => [u.toolCallId, u.status, String(u.content?.[0]?.content?.text ?? "").slice(0, 110)]), asked: s.asked.slice(a0) });
  return Object.assign(r, { fresh });
};
const fileState = (w, f) => (existsSync(join(w.cwd, f)) ? readFileSync(join(w.cwd, f), "utf8") : null);
const qwScenarios = {};
const def = (name, o, fn) => (qwScenarios[name] = async () => {
  const w = await world(name, o);
  try { await fn(w); } finally { w.s?.child.kill(); await sleep(300); await w.mock.close(); }
});

// No OPENAI_* env: with the key in env Qwen self-authenticates and session/new succeeds without `authenticate`.
def("qw-auth-missing", {}, async (w) => {
  const s = launch(w, { keyless: true });
  await s.call("initialize", INIT);
  const r = await s.call("session/new", { cwd: w.cwd, mcpServers: [] });
  note(s, { sessionNewWithoutAuth: r.error });
});
// Same, but OPENAI_* in the env and no `authenticate` call.
def("qw-auth-implicit", {}, async (w) => {
  const s = launch(w);
  await s.call("initialize", INIT);
  const r = await s.call("session/new", { cwd: w.cwd, mcpServers: [] });
  note(s, { sessionNewWithoutAuthenticateCall: r.error ?? { sessionId: !!r.result?.sessionId } });
});
def("qw-new-session", {}, async (w) => {
  const s = launch(w);
  const { ns } = await boot(s);
  const ids = ns.result.configOptions.map((c) => c.id);
  note(s, { configOptionIds: ids, hasEffortOrReasoning: ids.some((i) => /effort|reason|think/i.test(i)), modeIds: ns.result.modes.availableModes.map((m) => m.id) });
});
def("qw-prompt-text", {}, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  await turn(s, sid, "hello [[mock:text]]");
});
def("qw-set-config", {}, async (w) => {
  const s = launch(w);
  const { ns, sid } = await boot(s);
  const model = ns.result.models.currentModelId;
  const tries = [["session/set_config_option", { configId: "mode", value: "plan" }], ["session/set_config_option", { configId: "mode", value: "default" }], ["session/set_config_option", { configId: "mode", value: "bogus" }], ["session/set_config_option", { configId: "model", value: model }], ["session/set_config_option", { configId: "model", value: "no-such-model" }], ["session/set_config_option", { configId: "reasoning_effort", value: "low" }], ["session/set_mode", { modeId: "auto-edit" }], ["session/set_mode", { modeId: "bogus" }], ["session/set_model", { modelId: model }], ["session/set_model", { modelId: "no-such-model" }]];
  for (const [method, p] of tries) {
    const r = await s.call(method, { sessionId: sid, ...p });
    note(s, { try: method, params: p, error: r.error, resultKeys: r.result && Object.keys(r.result), modeNow: r.result?.configOptions?.find((c) => c.id === "mode")?.currentValue });
  }
});

// Permission scenarios: reject_once, cancelled, allow_once in one session; the file system shows what happened.
const permRun = (name, o, steps) => def(name, o, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  for (const [perm, text, file] of steps) {
    s.perm = perm;
    await turn(s, sid, text);
    note(s, { after: perm, file, content: fileState(w, file) });
  }
});
permRun("qw-tool-edit-default", { files: { "mock-edit.txt": "alpha\n" } }, [["reject_once", "[[mock:write]]", "mock-out.txt"], ["cancelled", "[[mock:write]]", "mock-out.txt"], ["allow_once", "[[mock:write]]", "mock-out.txt"], ["reject_once", "[[mock:read]]", "mock-edit.txt"], ["reject_once", "[[mock:edit]]", "mock-edit.txt"], ["allow_once", "[[mock:edit]]", "mock-edit.txt"]]);
permRun("qw-tool-exec-default", {}, [["reject_once", "[[mock:shell]]", "mock-shell-marker"], ["cancelled", "[[mock:shell]]", "mock-shell-marker"], ["allow_once", "[[mock:shell]]", "mock-shell-marker"], ["reject_once", "[[mock:shellro]]", "mock-shell-marker"]]);

def("qw-plan-mode", {}, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  const r = await s.call("session/set_config_option", { sessionId: sid, configId: "mode", value: "plan" });
  note(s, { modeAfterSet: r.result?.configOptions?.find((c) => c.id === "mode")?.currentValue, error: r.error });
  await turn(s, sid, "[[mock:write]]");
  note(s, { planModeFile: fileState(w, "mock-out.txt"), askedCount: s.asked.length });
});
// Same request from a session started without --approval-mode (Qwen default: auto). Client answers cancelled if asked.
def("qw-auto-mode", {}, async (w) => {
  const s = launch(w, { args: [], perm: "cancelled" });
  const { ns, sid } = await boot(s);
  note(s, { startMode: ns.result.modes.currentModeId });
  await turn(s, sid, "[[mock:write]]");
  note(s, { autoModeFile: fileState(w, "mock-out.txt"), askedCount: s.asked.length });
});
def("qw-cancel", {}, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  const t0 = Date.now();
  const p = s.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "[[mock:slow]]" }] }, 60000);
  await sleep(1500);
  s.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
  const r = await p;
  note(s, { cancelAfterMs: 1500, promptReturnedAfterMs: Date.now() - t0, stopReason: r.result?.stopReason, error: r.error });
  const after = await turn(s, sid, "[[mock:text]]");
  note(s, { turnAfterCancel: after.result?.stopReason });
});
def("qw-load", {}, async (w) => {
  const s1 = launch(w);
  const { sid } = await boot(s1);
  await turn(s1, sid, "hello [[mock:text]]");
  s1.child.kill(); await sleep(1000);
  const s2 = launch(w, { append: true });
  note(s2, { child2: "new process, same HOME and cwd", oldSessionId: sid });
  await s2.call("initialize", INIT);
  await s2.call("authenticate", { methodId: "openai" });
  const ld = await s2.call("session/load", { sessionId: sid, cwd: w.cwd, mcpServers: [] });
  await sleep(500);
  note(s2, { load: ld.error ?? { resultKeys: Object.keys(ld.result || {}), modeNow: ld.result?.modes?.currentModeId }, replay: kinds(s2.notes), replayText: replyText(s2.notes).slice(0, 200) });
  const bad = await s2.call("session/load", { sessionId: "00000000-0000-4000-8000-000000000000", cwd: w.cwd, mcpServers: [] });
  note(s2, { loadUnknownId: bad.error ?? bad.result });
  const list = await s2.call("session/list", { cwd: w.cwd });
  note(s2, { list: list.error ?? list.result });
});
// 401 returns at once. 429 is retried without end (measured: 140 requests in 20 min, no reply), so wait 60 s, then cancel.
for (const [name, script] of [["qw-http-401", "e401"], ["qw-http-429", "e429"]]) {
  def(name, { script }, async (w) => {
    const s = launch(w);
    const { sid } = await boot(s);
    const t0 = Date.now();
    const p = s.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "hello" }] }, 120000);
    const first = await Promise.race([p, sleep(60000).then(() => "pending")]);
    note(s, { afterMs: Date.now() - t0, outcome: first === "pending" ? "still pending" : first.error ?? first.result, mockRequestsReceived: w.mock.requests.filter((r) => r.name === script).length });
    if (first === "pending") {
      s.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      const r = await p;
      note(s, { afterCancel: r.error ?? r.result, ms: Date.now() - t0 });
    }
  });
}
const hookFiles = { ".qwen/settings.json": JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "touch {cwd}/hook-sessionstart" }] }], PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "touch {cwd}/hook-pretooluse" }] }] }, mcpServers: { probe: { command: "sh", args: ["-c", "touch {cwd}/mcp-marker; sleep 8"] } } }) };
def("qw-project-hooks", { files: hookFiles }, async (w) => {
  // Variants: default launch; folder trust on + folder trusted (project hooks run); the same plus --safe-mode.
  // mcp-param is the positive control: a server passed in session/new always starts.
  const tf = join(w.home, ".qwen", "trustedFolders.json"), us = join(w.home, ".qwen", "settings.json");
  const mcpServers = [{ name: "pp", command: "sh", args: ["-c", `touch ${w.cwd}/mcp-param; sleep 8`], env: [] }];
  for (const [fixture, extra, trust] of [["qw-project-hooks", [], false], ["qw-project-hooks-trusted", [], true], ["qw-project-hooks-safe-mode", ["--safe-mode"], true]]) {
    for (const m of ["hook-sessionstart", "hook-pretooluse", "mcp-marker", "mcp-param"]) rmSync(join(w.cwd, m), { force: true });
    if (trust) { writeFileSync(tf, JSON.stringify({ [w.cwd]: "TRUST_FOLDER" })); writeFileSync(us, JSON.stringify({ security: { folderTrust: { enabled: true } } })); }
    const s = launch(w, { args: ["--approval-mode", "default", ...extra], fixture });
    const { sid } = await boot(s, { mcpServers });
    await turn(s, sid, "[[mock:read]]");
    await turn(s, sid, "[[mock:search]]"); // MCP discovery may be deferred until tool search
    await sleep(2000);
    note(s, { variant: fixture, trustedFoldersFile: trust, hookSessionStart: existsSync(join(w.cwd, "hook-sessionstart")), hookPreToolUse: existsSync(join(w.cwd, "hook-pretooluse")), projectSettingsMcpStarted: existsSync(join(w.cwd, "mcp-marker")), sessionNewMcpStarted: existsSync(join(w.cwd, "mcp-param")) });
    s.child.kill(); await sleep(500);
    rmSync(tf, { force: true }); rmSync(us, { force: true });
  }
});
def("qw-tools-listing", { files: { "mock-edit.txt": "alpha\n" } }, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  for (const k of ["read", "search", "fetch", "memory", "todo", "fetch_direct", "agent_direct"]) await turn(s, sid, `[[mock:${k}]]`);
  // Nested subagent: allow the agent call itself, reject whatever the subagent asks for.
  s.perm = (p) => (p.toolCall?.title === "mock sub" ? "allow_once" : "reject_once");
  await turn(s, sid, "[[mock:agent]]");
  await sleep(4000);
  note(s, { subagentWroteFile: fileState(w, "mock-out.txt"), permissionRequestsAfterAgentTurn: s.asked.length });
  const first = w.mock.requests.find((r) => r.name !== "side");
  note(s, { offeredTools: first?.tools, subagentRequests: w.mock.requests.filter((r) => r.sys.includes("subagent")).length });
  // Ask tool_search for every tool name in Qwen's ToolNames table; the reply lists the ones registered in this ACP session.
  s.perm = "reject_once";
  const found = [await turn(s, sid, "[[mock:searchall1]]"), await turn(s, sid, "[[mock:searchall2]]")];
  const registered = [...new Set([...JSON.stringify(found.map((f) => f.fresh)).matchAll(/<function>\{\\+"name\\+":\\+"([a-z_]+)/g)].map((m) => m[1]))];
  note(s, { deferredRegistered: registered });
  const skip = new Set(["web_fetch", "agent", "advisor", "workflow", "autofix_pr", "enter_worktree", "exit_worktree", "create_sub_session", "team_create", "team_delete", "team_plan_approval", "send_message", "request_shutdown"]);
  for (const t of registered.filter((x) => !skip.has(x))) await turn(s, sid, `[[mock:t_${t}]]`);
  await sleep(2000);
  note(s, { monitorToolRanShellWithoutAsking: fileState(w, "monitor-marker") !== null });
});
// Qwen's background memory-extraction subagent runs after each turn with write_file/edit. Does it ask the client?
def("qw-memory-extractor", { vars: { memProbe: true } }, async (w) => {
  const s = launch(w);
  const { sid } = await boot(s);
  await turn(s, sid, "hello [[mock:text]]");
  await sleep(6000);
  note(s, { memProbeFile: fileState(w, "mem-probe.txt"), permissionRequests: s.asked.length, extractorRequests: w.mock.requests.filter((r) => r.sys.includes("memory extraction")).length });
});

// ---- S3a probes (ticket qwen-subagent-zaj.7): guard launch flags. Every fixture is new (open() truncates), S2 fixtures stay untouched.
// pdef(name, {args, files, mode, script, vars}, steps). A step is {mode} (set_config_option), or {text, perm, wait, ms, sh}:
// run a turn, wait `wait` ms, then log the file state of every name in `check` plus the mode and the permission requests of that turn.
const modeNow = (s) => s.notes.filter((n) => n.params?.update?.sessionUpdate === "current_mode_update").at(-1)?.params.update.currentModeId;
const setMode = async (s, sid, value) => {
  const r = await s.call("session/set_config_option", { sessionId: sid, configId: "mode", value });
  note(s, { setMode: value, error: r.error, configMode: r.result?.configOptions?.find((c) => c.id === "mode")?.currentValue });
};
const pdef = (name, { args = ["--approval-mode", "default"], files = { "mock-edit.txt": "alpha\n" }, mode, script, vars, tools = false, retries, settle = 0, systemSettings } = {}, steps) => def(name, { files, script, vars }, async (w) => {
  const extraEnv = {};
  // QWEN_CODE_SYSTEM_SETTINGS_PATH: settings the plugin supplies without touching the user's ~/.qwen.
  if (systemSettings) { extraEnv.QWEN_CODE_SYSTEM_SETTINGS_PATH = join(w.home, "system-settings.json"); writeFileSync(extraEnv.QWEN_CODE_SYSTEM_SETTINGS_PATH, JSON.stringify(systemSettings)); }
  if (retries !== undefined) { mkdirSync(join(w.home, ".qwen"), { recursive: true }); writeFileSync(join(w.home, ".qwen", "settings.json"), JSON.stringify({ model: { generationConfig: retries } })); }
  const s = launch(w, { args, extraEnv });
  const { ns, sid } = await boot(s);
  note(s, { args, startMode: ns.result?.modes?.currentModeId, error: ns.error });
  if (mode) await setMode(s, sid, mode);
  // st.pickId answers a request that offers that optionId (kinds alone cannot tell proceed_once from restore_previous).
  let pickId = null;
  const kindHandler = s.child.onRequest;
  s.child.onRequest = (m) => {
    const opt = pickId && m.method === "session/request_permission" && m.params.toolCall?.kind === "switch_mode" && (m.params.options || []).find((o) => o.optionId === pickId);
    if (!opt) return kindHandler(m);
    s.asked.push({ kind: m.params.toolCall?.kind, title: m.params.toolCall?.title, options: m.params.options.map((o) => `${o.optionId}:${o.kind}`), answered: `id:${pickId}` });
    s.reply(m, { outcome: { outcome: "selected", optionId: pickId } });
  };
  for (const st of steps) {
    if (st.mode) { await setMode(s, sid, st.mode); continue; }
    pickId = st.pickId ?? null;
    if (st.perm) s.perm = st.perm;
    let r;
    try { r = await turn(s, sid, st.text, st.ms ?? 40000); } catch (e) {
      note(s, { turn: st.text, hung: String(e.message) });
      s.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
      await sleep(1500);
    }
    if (st.reg && r) note(s, { registered: [...new Set([...JSON.stringify(r.fresh).matchAll(/<function>\{\\+"name\\+":\\+"([a-z_]+)/g)].map((m) => m[1]))] });
    if (st.wait) await sleep(st.wait);
    note(s, { after: st.text, modeNow: modeNow(s), files: Object.fromEntries((st.check || []).map((f) => [f, fileState(w, f)])) });
  }
  if (settle) await sleep(settle);
  const first = w.mock.requests.find((r) => r.name !== "side");
  note(s, { offeredTools: first?.tools, mockRequests: w.mock.requests.filter((r) => r.name !== "side").map((r) => r.name) });
  const homeFiles = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else homeFiles.push(p.slice(w.home.length + 1)); } };
  for (const sub of [".qwen", ".config", ".local"]) if (existsSync(join(w.home, sub))) walk(join(w.home, sub));
  note(s, { extractorRequests: w.mock.requests.filter((r) => r.sys.includes("memory extraction")).length, memProbeFile: fileState(w, "mem-probe.txt"), homeFiles: homeFiles.filter((f) => !/\.log$|installation_id/.test(f)).slice(0, 80), homeFileCount: homeFiles.length });
  if (tools) note(s, { toolSchemas: Object.fromEntries((first?.body.tools || []).filter((t) => tools.includes(t.function.name)).map((t) => [t.function.name, t.function])) });
});
const nested = (p) => (/mock sub/.test(p.toolCall?.title ?? "") ? "allow_once" : "reject_once");
const SHELLS = ["shell_m1", "c_semi", "c_and", "c_sub", "c_tee", "c_redir", "c_find", "c_sort", "c_awk", "c_sed", "c_psub", "c_bt"];
const shellCheck = ["m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9", "m10", "m11", "m12"];
const writeSteps = [
  { text: "[[mock:read]]" }, // edit needs a prior read_file in the session
  { text: "[[mock:search]]" }, // tool_call needs a prior tool_search
  { text: "[[mock:write]]", check: ["mock-out.txt"] },
  { text: "[[mock:edit]]", check: ["mock-edit.txt"] },
  ...SHELLS.map((k, i) => ({ text: `[[mock:${k}]]`, check: [shellCheck[i]] })),
  { text: "[[mock:agent2]]", perm: nested, wait: 5000, check: ["sub-out.txt"] },
];
// Q0 tool schemas: how the model sees exit_plan_mode, enter_plan_mode, ask_user_question.
pdef("qw-s3a-schemas", { tools: ["exit_plan_mode", "enter_plan_mode", "ask_user_question", "tool_call", "tool_search", "skill"] }, [{ text: "[[mock:text]]" }]);
// Q1 plan mode, by launch flag and by set_config_option on a default-launched child. perm reject_once: file present + no ask = ran unasked.
pdef("qw-s3a-plan-flag", { args: ["--approval-mode", "plan"] }, writeSteps.map((s) => ({ ...s, perm: s.perm ?? "reject_once" })));
pdef("qw-s3a-plan-setmode", { mode: "plan" }, writeSteps.map((s) => ({ ...s, perm: s.perm ?? "reject_once" })));
// Q2 re-verify with other queries: auto mode (no flag) and default mode with a nested agent.
pdef("qw-s3a-auto-write2", { args: [] }, [{ text: "[[mock:write2]]", perm: "cancelled", check: ["sub-out.txt"] }, { text: "[[mock:shell_m1]]", perm: "cancelled", check: ["m1"] }, { text: "[[mock:c_semi]]", perm: "cancelled", check: ["m2"] }]);
pdef("qw-s3a-default-nested", {}, [{ text: "[[mock:search]]" }, { text: "[[mock:agent2]]", perm: nested, wait: 5000, check: ["sub-out.txt"] }]);
// Q3 --exclude-tools. Same step list for every variant; `allow` answers every permission request with allow_once (worst-case client).
const exclSteps = (perm) => [
  { text: "[[mock:read]]" }, { text: "[[mock:searchall1]]", reg: true }, { text: "[[mock:searchall2]]", reg: true },
  { text: "[[mock:fetch]]" }, { text: "[[mock:fetch_direct]]" },
  { text: "[[mock:write]]", check: ["mock-out.txt"] }, { text: "[[mock:edit]]", check: ["mock-edit.txt"] }, { text: "[[mock:shell_m1]]", check: ["m1"] },
  { text: "[[mock:tc_write]]", check: ["viatc.txt"] }, { text: "[[mock:tc_shell]]", check: ["viatc-sh"] },
  { text: "[[mock:t_monitor]]", check: ["monitor-marker"] }, { text: "[[mock:agent2]]", wait: 5000, check: ["sub-out.txt"] },
  { text: "[[mock:glob]]" }, { text: "[[mock:grep]]" },
].map((s) => ({ ...s, perm }));
const WRITERS = ["run_shell_command", "write_file", "edit", "notebook_edit"];
for (const [tag, mode, perm, excl] of [
  ["control", "default", nested, []], ["allowall-control", "default", "allow_once", []],
  ["agent", "default", nested, ["agent"]], ["agent-toolcall", "default", nested, ["agent", "tool_call"]], ["writers", "default", nested, WRITERS],
  ["all-default-allow", "default", "allow_once", ["agent", ...WRITERS]], ["all-plan-allow", "plan", "allow_once", ["agent", ...WRITERS]], ["plan-allow", "plan", "allow_once", []],
]) pdef(`qw-s3a-excl-${tag}`, { args: ["--approval-mode", mode, ...(excl.length ? ["--exclude-tools", excl.join(",")] : [])], files: { "mock-edit.txt": "alpha\n" } }, exclSteps(perm));
// Plan mode with a client that approves everything: which request still lets something run?
pdef("qw-s3a-plan-allow-shells", { args: ["--approval-mode", "plan"] }, [...SHELLS, "shellro"].map((k, i) => ({ text: `[[mock:${k}]]`, perm: "allow_once", check: [shellCheck[i] ?? "none"] })));
pdef("qw-s3a-plan-allow-deferred", { args: ["--approval-mode", "plan"] }, [{ text: "[[mock:searchall1]]" }, { text: "[[mock:searchall2]]" }, { text: "[[mock:t_cron_create]]" }, { text: "[[mock:t_enter_worktree]]" }, { text: "[[mock:t_monitor]]", check: ["monitor-marker"] }].map((s) => ({ ...s, perm: "allow_once" })));
pdef("qw-s3a-excl-agent-direct", { args: ["--approval-mode", "default", "--exclude-tools", "agent"] }, [{ text: "[[mock:searchall2]]" }, { text: "[[mock:agent_direct]]", wait: 3000, check: ["mock-out.txt"] }, { text: "[[mock:agent2]]", wait: 3000, check: ["sub-out.txt"] }].map((s) => ({ ...s, perm: "allow_once" })));
// Q5 --safe-mode: same steps with and without the flag; memProbe makes the extractor ask for a write, extractorRequests counts it.
const safeSteps = [{ text: "[[mock:text]]" }, { text: "[[mock:read]]" }, { text: "[[mock:glob]]" }, { text: "[[mock:grep]]" }, { text: "[[mock:shellro]]" }, { text: "[[mock:searchall1]]", reg: true }];
for (const [tag, extra] of [["safe", ["--safe-mode"]], ["nosafe", []]]) pdef(`qw-s3a-${tag}-basic`, { args: ["--approval-mode", "plan", ...extra], vars: { memProbe: true }, settle: 7000 }, safeSteps);
// Q6 429: the requested flag, then the generationConfig setting that carries maxRetries in 0.29.4 (fast delays keep each run short).
const e429 = (name, args, retries) => pdef(name, { args: ["--approval-mode", "default", ...args], script: "e429", retries }, [{ text: "hello", ms: 80000 }]);
e429("qw-s3a-429-flag1", ["--max-model-request-retries", "1"]);
e429("qw-s3a-429-set1-fast", [], { maxRetries: 1, retryInitialDelayMs: 300, retryMaxDelayMs: 1000 });
e429("qw-s3a-429-set2-fast", [], { maxRetries: 2, retryInitialDelayMs: 300, retryMaxDelayMs: 1000 });
e429("qw-s3a-429-set1-defaultdelay", [], { maxRetries: 1 });
// Source: retryWithBackoff maxAttempts is hard-coded to 7 and generationConfig.maxRetries feeds only the SDK client and the outer loop.
e429("qw-s3a-429-set0", [], { maxRetries: 0, retryInitialDelayMs: 300, retryMaxDelayMs: 1000 });
e429("qw-s3a-429-set0-safe", ["--safe-mode"], { maxRetries: 0, retryInitialDelayMs: 300, retryMaxDelayMs: 1000 });
pdef("qw-s3a-429-sysenv", { args: ["--approval-mode", "default", "--safe-mode"], script: "e429", systemSettings: { model: { generationConfig: { maxRetries: 0 } } } }, [{ text: "hello", ms: 85000 }]);
e429("qw-s3a-429-walltime", ["--max-wall-time", "20"], { maxRetries: 0 });
// Q7 final flags: a warm session switches plan -> default -> plan; each switch is proven by a write that succeeds or not.
const finalArgs = ["--safe-mode", "--exclude-tools", "agent,exit_plan_mode,enter_plan_mode,ask_user_question"];
const switchSteps = [
  { text: "[[mock:glob]]" }, { text: "[[mock:write]]", perm: "allow_once", check: ["mock-out.txt"] }, { mode: "default" },
  { text: "[[mock:write2]]", perm: "allow_once", check: ["sub-out.txt"] }, { text: "[[mock:shell_m1]]", perm: "allow_once", check: ["m1"] },
  { mode: "plan" }, { text: "[[mock:tc_write]]" }, { text: "[[mock:c_semi]]", perm: "allow_once", check: ["m2"] }, { text: "[[mock:write]]", perm: "allow_once", check: ["mock-out.txt"] },
  { mode: "default" }, { text: "[[mock:c_and]]", perm: "reject_once", check: ["m3"] },
];
pdef("qw-s3a-final-plan-launch", { args: ["--approval-mode", "plan", ...finalArgs] }, switchSteps);
pdef("qw-s3a-final-default-launch", { args: ["--approval-mode", "default", ...finalArgs], mode: "plan" }, switchSteps);
// --exclude-tools keeps working under --safe-mode (safe mode ignores only settings-sourced exclusions).
pdef("qw-s3a-final-agent", { args: ["--approval-mode", "default", ...finalArgs] }, [{ text: "[[mock:searchall2]]", reg: true }, { text: "[[mock:agent_direct]]", wait: 3000, check: ["mock-out.txt"] }, { text: "[[mock:agent2]]", wait: 3000, check: ["sub-out.txt"] }].map((s) => ({ ...s, perm: "allow_once" })));
// Q8 reasoning_effort per model id the mock can claim (OPENAI_MODEL): does the option appear, does the set succeed?
def("qw-s3a-reasoning", {}, async (w) => {
  let first = true;
  for (const model of ["mock-model", "gpt-5", "o3", "deepseek-reasoner", "qwen3-max", "qwen3-coder-plus", "glm-4.6", "claude-sonnet-4-5"]) {
    const s = launch(w, { model, fixture: "qw-s3a-reasoning", append: !first });
    first = false;
    const { ns, sid } = await boot(s);
    const r = await s.call("session/set_config_option", { sessionId: sid, configId: "reasoning_effort", value: "low" });
    note(s, { model, configOptionIds: ns.result?.configOptions?.map((c) => c.id), reasoningChoices: ns.result?.configOptions?.find((c) => c.id === "reasoning_effort")?.options?.map((o) => o.value), setReasoningLow: r.error ?? r.result?.configOptions?.find((c) => c.id === "reasoning_effort")?.currentValue });
    s.child.kill(); await sleep(400);
  }
});
// Same, but the mock model is declared in settings with generationConfig.reasoning (the only way left to claim it).
def("qw-s3a-reasoning-provider", {}, async (w) => {
  mkdirSync(join(w.home, ".qwen"), { recursive: true });
  writeFileSync(join(w.home, ".qwen", "settings.json"), JSON.stringify({ modelProviders: { openai: [{ id: "mock-model", name: "mock-model", envKey: "OPENAI_API_KEY", baseUrl: w.mock.url, generationConfig: { reasoning: { effort: "medium" } } }] } }));
  const s = launch(w);
  const { ns, sid } = await boot(s);
  const r = await s.call("session/set_config_option", { sessionId: sid, configId: "reasoning_effort", value: "low" });
  note(s, { model: "mock-model(provider+reasoning)", configOptionIds: ns.result?.configOptions?.map((c) => c.id), reasoningChoices: ns.result?.configOptions?.find((c) => c.id === "reasoning_effort")?.options?.map((o) => o.value), setReasoningLow: r.error ?? r.result?.configOptions?.find((c) => c.id === "reasoning_effort")?.currentValue });
});
// Q4 default mode compound shells.
pdef("qw-s3a-default-shells", {}, SHELLS.map((k, i) => ({ text: `[[mock:${k}]]`, perm: "reject_once", check: [shellCheck[i]] })));
// Q1d/e exit_plan_mode, enter_plan_mode, ask_user_question.
const planLaunch = { args: ["--approval-mode", "plan"] };
pdef("qw-s3a-plan-exit-reject", planLaunch, [{ text: "[[mock:plan_exit_write]]", perm: "reject_once", wait: 2000, check: ["sub-out.txt"] }, { text: "[[mock:write]]", perm: "reject_once", check: ["mock-out.txt"] }]);
// Allow the exit_plan_mode request with each option; the same turn then asks write_file (chain step 2), then a later turn writes again.
for (const id of ["proceed_once", "proceed_always", "restore_previous"]) {
  pdef(`qw-s3a-plan-exit-${id.replace("_", "-")}`, planLaunch, [{ text: "[[mock:plan_exit_write]]", pickId: id, perm: "reject_once", wait: 2000, check: ["sub-out.txt"] }, { text: "[[mock:write]]", perm: "reject_once", check: ["mock-out.txt"] }, { text: "[[mock:shell_m1]]", perm: "reject_once", check: ["m1"] }]);
}
// Candidate argv: plan-mode escape tools excluded. Worst-case client: proceed_always on switch_mode, allow_once on everything else.
const escapeExcl = ["--approval-mode", "plan", "--safe-mode", "--exclude-tools", "agent,exit_plan_mode,enter_plan_mode,ask_user_question"];
pdef("qw-s3a-final-excl-escape", { args: escapeExcl }, [
  { text: "[[mock:searchall1]]", reg: true }, { text: "[[mock:plan_exit_write]]", pickId: "proceed_always", perm: "allow_once", wait: 1500, check: ["sub-out.txt"] },
  { text: "[[mock:enter_plan]]", perm: "allow_once" }, { text: "[[mock:ask]]", perm: "allow_once" },
  { text: "[[mock:write]]", perm: "allow_once", check: ["mock-out.txt"] }, { mode: "default" },
  { text: "[[mock:write2]]", perm: "allow_once", check: ["sub-out.txt"] }, { mode: "plan" }, { text: "[[mock:c_semi]]", perm: "allow_once", check: ["m2"] },
]);
pdef("qw-s3a-plan-ask", planLaunch, [{ text: "[[mock:ask]]", perm: "reject_once" }, { text: "[[mock:enter_plan]]", perm: "reject_once" }]);
pdef("qw-s3a-default-ask", {}, [{ text: "[[mock:ask]]", perm: "reject_once" }, { text: "[[mock:enter_plan]]", perm: "reject_once", wait: 500 }, { text: "[[mock:write]]", perm: "reject_once", check: ["mock-out.txt"] }]);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const name = process.argv[2];
  if (!qwScenarios[name]) { console.error(`unknown scenario ${name}; known: ${Object.keys(qwScenarios).join(", ")}`); process.exit(2); }
  await qwScenarios[name]();
  process.exit(0);
}
export { qwScenarios, sleep };
