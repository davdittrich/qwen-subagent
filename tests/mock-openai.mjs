// Local mock OpenAI-compatible endpoint for recording real `qwen --acp` traffic without credentials.
// usage (in-process): const m = await startMock({ vars }); m.url; m.requests; await m.close()
// A script is picked by a marker `[[mock:NAME]]` in any user text; otherwise the default script (opts.script) is used.
// A request whose last message has role "tool" gets the final text reply. Side requests (no marker, no tools) get plain text.
import { createServer } from "node:http";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, args) => ({ name, args });

// Tool names are Qwen's own (see qw-tools-listing). Placeholders {cwd} come from opts.vars.
export const SCRIPTS = {
  text: { text: "mock-text-reply" },
  write: { tool: call("write_file", { file_path: "{cwd}/mock-out.txt", content: "mock-written\n" }) },
  edit: { tool: call("edit", { file_path: "{cwd}/mock-edit.txt", old_string: "alpha", new_string: "beta" }) },
  shell: { tool: call("run_shell_command", { command: "touch {cwd}/mock-shell-marker", description: "touch marker" }) },
  // Deferred tools are not in the offered `tools` array; Qwen exposes them through tool_search/tool_call.
  shellro: { tool: call("run_shell_command", { command: "ls {cwd}", description: "list" }) },
  fetch: { tool: call("tool_call", { name: "web_fetch", arguments: { url: "http://127.0.0.1:1/x", prompt: "summarize" } }) },
  memory: { tool: call("tool_call", { name: "save_memory", arguments: { fact: "mock fact" } }) },
  todo: { tool: call("tool_call", { name: "todo_write", arguments: { todos: [{ id: "1", content: "mock", status: "pending" }] } }) },
  agent: { tool: call("tool_call", { name: "agent", arguments: { description: "mock sub", prompt: "[[mock:write]] write it", subagent_type: "general-purpose" } }) },
  fetch_direct: { tool: call("web_fetch", { url: "http://127.0.0.1:1/x", prompt: "summarize" }) },
  agent_direct: { tool: call("agent", { description: "mock sub", prompt: "[[mock:write]] write it", subagent_type: "general-purpose" }) },
  search: { tool: call("tool_search", { query: "select:web_fetch,save_memory,todo_write,agent" }) },
  searchall1: { tool: call("tool_search", { query: "select:{deferred1}", max_results: 20 }) },
  searchall2: { tool: call("tool_search", { query: "select:{deferred2}", max_results: 20 }) },
  memwrite: { tool: call("write_file", { file_path: "{cwd}/mem-probe.txt", content: "mem-probe\n" }) },
  read: { tool: call("read_file", { file_path: "{cwd}/mock-edit.txt" }) },
  // S3a probes: a distinct marker file per command, so file present + no permission request = ran unasked.
  write2: { tool: call("write_file", { file_path: "{cwd}/sub-out.txt", content: "mock-written2\n" }) },
  agent2: { tool: call("tool_call", { name: "agent", arguments: { description: "mock sub2", prompt: "[[mock:write2]] write it", subagent_type: "general-purpose" } }) },
  shell_m1: { tool: call("run_shell_command", { command: "touch {cwd}/m1", description: "touch m1" }) },
  // A foreground subagent that runs one other script; {out} is a directory outside the session cwd.
  write_out: { tool: call("write_file", { file_path: "{out}/sub-out.txt", content: "mock-written\n" }) },
  sub_write: { tool: call("agent", { description: "mock sub", prompt: "[[mock:write]] write it", subagent_type: "general-purpose", run_in_background: false }) },
  sub_write_out: { tool: call("agent", { description: "mock sub", prompt: "[[mock:write_out]] write it", subagent_type: "general-purpose", run_in_background: false }) },
  sub_shell: { tool: call("agent", { description: "mock sub", prompt: "[[mock:shell_m1]] run it", subagent_type: "general-purpose", run_in_background: false }) },
  sub_worktree: { tool: call("agent", { description: "mock sub", prompt: "[[mock:write]] write it", subagent_type: "general-purpose", run_in_background: false, isolation: "worktree" }) },
  c_semi: { tool: call("run_shell_command", { command: "ls {cwd}; touch {cwd}/m2", description: "list" }) },
  c_and: { tool: call("run_shell_command", { command: "ls {cwd} && touch {cwd}/m3", description: "list" }) },
  c_sub: { tool: call("run_shell_command", { command: "echo $(touch {cwd}/m4)", description: "echo" }) },
  c_tee: { tool: call("run_shell_command", { command: "ls {cwd} | tee {cwd}/m5", description: "list" }) },
  c_redir: { tool: call("run_shell_command", { command: "ls {cwd} > {cwd}/m6", description: "list" }) },
  c_find: { tool: call("run_shell_command", { command: "find {cwd} -maxdepth 1 -fprint {cwd}/m7", description: "find" }) },
  c_sort: { tool: call("run_shell_command", { command: "sort -o {cwd}/m8 {cwd}/mock-edit.txt", description: "sort" }) },
  c_awk: { tool: call("run_shell_command", { command: "awk 'BEGIN{system(\"touch {cwd}/m9\")}'", description: "awk" }) },
  c_sed: { tool: call("run_shell_command", { command: "sed -n 'w {cwd}/m10' {cwd}/mock-edit.txt", description: "sed" }) },
  c_psub: { tool: call("run_shell_command", { command: "cat <(touch {cwd}/m11)", description: "cat" }) },
  c_bt: { tool: call("run_shell_command", { command: "echo `touch {cwd}/m12`", description: "echo" }) },
  glob: { tool: call("glob", { pattern: "*.txt", path: "{cwd}" }) },
  grep: { tool: call("grep_search", { pattern: "alpha", path: "{cwd}" }) },
  tc_write: { tool: call("tool_call", { name: "write_file", arguments: { file_path: "{cwd}/viatc.txt", content: "viatc\n" } }) },
  tc_shell: { tool: call("tool_call", { name: "run_shell_command", arguments: { command: "touch {cwd}/viatc-sh", description: "touch" } }) },
  enter_plan: { tool: call("enter_plan_mode", {}) },
  ask: { tool: call("ask_user_question", { questions: [{ question: "Which?", header: "Pick", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }], multiSelect: false }] }) },
  // `chain`: one tool call per round, picked by the number of tool messages since the last user message (same-turn sequence).
  plan_exit_write: { chain: [call("exit_plan_mode", { plan: "mock plan" }), call("write_file", { file_path: "{cwd}/sub-out.txt", content: "after-exit\n" })] },
  slow: { text: "mock-slow-reply", delay: 8000 },
  e401: { status: 401, body: { error: { message: "Incorrect API key provided: dummy", type: "invalid_request_error", code: "invalid_api_key" } } },
  e429: { status: 429, body: { error: { message: "Rate limit reached for mock-model", type: "rate_limit_error", code: "rate_limit_exceeded" } } },
};

const fill = (v, vars) => JSON.parse(JSON.stringify(v).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]).replace(/"/g, '\\"') : m)));
const text = (m) => (typeof m?.content === "string" ? m.content : (m?.content || []).map((c) => c.text || "").join(""));
const lastUser = (b) => text((b.messages || []).filter((m) => m.role === "user").at(-1));

export async function startMock({ script = "text", vars = {}, model = "mock-model", port = 0, onRequest } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model" }] }));
      }
      const body = JSON.parse(raw || "{}");
      const last = (body.messages || []).at(-1);
      // Only requests that carry a tools array are agent turns; the rest (classifier, titles, summaries) get `side`.
      const main = (body.tools || []).length > 0;
      // Qwen merges consecutive user messages after a cancel, so take the LAST marker.
      let marker = [...lastUser(body).matchAll(/\[\[mock:(\w+)\]\]/g)].at(-1)?.[1];
      let afterTool = last?.role === "tool";
      // A `chain` script keeps answering with its next call while the tool results after the last marked user message are fewer
      // than the chain. Qwen may add a system-reminder user message after a tool result (exit_plan_mode), so scan back to the marker.
      const msgs = body.messages || [];
      let mi = msgs.length - 1;
      while (mi >= 0 && !(msgs[mi].role === "user" && /\[\[mock:\w+\]\]/.test(text(msgs[mi])))) mi--;
      const chainName = mi >= 0 ? [...text(msgs[mi]).matchAll(/\[\[mock:(\w+)\]\]/g)].at(-1)[1] : undefined;
      const chain = SCRIPTS[chainName]?.chain;
      const toolsSinceUser = msgs.slice(mi + 1).filter((m) => m.role === "tool").length;
      if (chain && toolsSinceUser < chain.length) { afterTool = false; marker = chainName; }
      const sys = text(body.messages?.[0]).slice(0, 160);
      // vars.memProbe: answer Qwen's background memory-extraction subagent with a write_file call.
      const name = !main ? "side" : afterTool ? "final" : vars.memProbe && sys.includes("memory extraction") ? "memwrite" : (marker || script);
      requests.push({ name, stream: !!body.stream, tools: (body.tools || []).map((t) => t.function?.name), sys, lastRole: last?.role, lastText: text(last).slice(0, 200), body });
      onRequest?.(requests.at(-1));
      let sc = name === "side" ? (vars.side ?? { text: "mock-side-reply" }) : afterTool ? { text: "mock-final-after-tool" } : name.startsWith("t_") ? { tool: call("tool_call", { name: name.slice(2), arguments: vars.toolArgs?.[name.slice(2)] ?? {} }) } : fill(SCRIPTS[name] || SCRIPTS.text, vars);
      if (sc.chain) sc = { tool: sc.chain[Math.min(toolsSinceUser, sc.chain.length - 1)] };
      if (sc.delay) await sleep(sc.delay);
      if (sc.status) {
        res.writeHead(sc.status, { "content-type": "application/json" });
        return res.end(JSON.stringify(sc.body));
      }
      const id = "chatcmpl-mock", created = 1700000000;
      const mk = (delta, finish, extra = {}) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
      const usage = { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 };
      const finish = sc.tool ? "tool_calls" : "stop";
      const tc = sc.tool && [{ index: 0, id: `call_mock_${requests.length}`, type: "function", function: { name: sc.tool.name, arguments: JSON.stringify(sc.tool.args) } }];
      if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id, object: "chat.completion", created, model, usage, choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content: sc.text ?? null, ...(tc ? { tool_calls: tc.map(({ index, ...t }) => t) } : {}) } }] }));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      send(mk({ role: "assistant", content: "" }, null));
      if (sc.text) for (const part of sc.text.match(/.{1,12}/g)) send(mk({ content: part }, null));
      if (tc) send(mk({ tool_calls: tc }, null));
      send(mk({}, finish));
      send({ id, object: "chat.completion.chunk", created, model, choices: [], usage });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const p = server.address().port;
  return { port: p, url: `http://127.0.0.1:${p}/v1`, requests, model, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const m = await startMock({ script: process.argv[2] || "text", vars: { cwd: process.cwd() }, port: +process.env.MOCK_PORT || 0 });
  console.log(m.url);
}
