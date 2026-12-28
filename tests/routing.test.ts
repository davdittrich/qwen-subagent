import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import {
  validateRequest,
  parseAcpCmd,
  parseCancelGraceMs,
  resolveModel,
  resolveThoughtLevel,
  buildTurn1Prompt,
  classifyError,
  redactSecrets,
  hasApiKey,
  ERROR_HINTS,
  appendOutputContract,
  appendSkillContract,
  findSkill,
  readSetting,
  resolveSkills,
  parseSkills,
  parseJsonReply,
  checkJsonReply,
  sessionMode,
} from "../src/routing.js";
import * as routing from "../src/routing.js";

// The shipped child argv (ticket qwen-subagent-zaj, Revision 4).
const SHIPPED_ARGV = [
  "qwen",
  "--acp",
  "--approval-mode",
  "plan",
  "--safe-mode",
  "--exclude-tools",
  "agent,exit_plan_mode,enter_plan_mode,ask_user_question",
];
// Live models as qwen reports them (fixtures qw-new-session: modelId $runtime|openai|<name>(openai), baseModelId in _meta).
const live = (...names: string[]) =>
  names.map((n) => ({ modelId: `$runtime|openai|${n}(openai)`, name: n, baseModelId: n }));
const QWEN_LIVE = live("qwen3-coder-plus", "qwen3-coder-flash", "qwen3-max", "qwen3.7-max");
const idOf = (name: string) => `$runtime|openai|${name}(openai)`;

describe("release version", () => {
  const read = <T = { version: string }>(rel: string) =>
    JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")) as T;

  it("keeps every manifest and the lock file in step with package.json", () => {
    const want = read("package.json").version;
    for (const rel of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json", ".antigravity-plugin/plugin.json", "package-lock.json"]) {
      assert.equal(read(rel).version, want, rel);
    }
    assert.equal(read<{ packages: Record<string, { version: string }> }>("package-lock.json").packages[""]!.version, want);
  });

  it("points both MCP files at the committed bundle", () => {
    type Mcp = { mcpServers: Record<string, { args: string[]; cwd?: string }> };
    const codex = read<Mcp>(read<{ mcpServers: string }>(".codex-plugin/plugin.json").mcpServers).mcpServers["qwen-subagent"]!;
    assert.deepEqual([codex.args, codex.cwd], [["./dist/server.cjs"], "."]);
    assert.deepEqual(read<Mcp>("mcp_config.json").mcpServers["qwen-subagent"]!.args, ["${PLUGIN_ROOT}/dist/server.cjs"]);
    assert.ok(readFileSync(new URL("../dist/server.cjs", import.meta.url)).length > 0);
  });
});

describe("readSetting", () => {
  it("lets a non-empty plugin config value override the environment variable", () => {
    const env = { QWEN_SUBAGENT_CFG_LOG_FILE: " /c.log ", QWEN_SUBAGENT_LOG_FILE: "/e.log" };
    assert.equal(readSetting("LOG_FILE", env), "/c.log");
    assert.equal(readSetting("LOG_FILE", { QWEN_SUBAGENT_LOG_FILE: "/e.log" }), "/e.log");
    assert.equal(
      readSetting("LOG_FILE", { QWEN_SUBAGENT_CFG_LOG_FILE: "  ", QWEN_SUBAGENT_LOG_FILE: "/e.log" }),
      "/e.log",
    );
    assert.equal(readSetting("LOG_FILE", {}), undefined);
  });
});

describe("skill pointer", () => {
  it("resolves an explicit skill first, then the env default for review only", () => {
    assert.deepEqual(resolveSkills(["a:b"], "x:y", "review"), ["a:b"]);
    assert.deepEqual(resolveSkills(undefined, "x:y z", "review"), ["x:y", "z"]);
    assert.deepEqual(resolveSkills(undefined, "x:y", "search"), []);
    assert.deepEqual(resolveSkills(undefined, undefined, "review"), []);
    assert.deepEqual(resolveSkills(undefined, "  ", "review"), []);
    assert.deepEqual(resolveSkills(undefined, "a b@c", "review"), ["a", "b@c"]);
  });

  it("reads one or more names in order, as a user of any host types them", () => {
    assert.deepEqual(parseSkills("a:b-c_d.e"), ["a:b-c_d.e"]);
    assert.deepEqual(parseSkills(" /kaizen, $good-code\nx:y kaizen "), ["kaizen", "good-code", "x:y"]);
  });

  // --safe-mode turns off Qwen's own skill loading, so the server finds the skill where Qwen would.
  it("puts the text of a found skill in the prompt: project before user, .qwen before .agents, any plugin prefix", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "qwen skills-"));
    const [project, home, qwenHome] = ["project", "home", "home/custom"].map((d) => path.join(root, d)) as [string, string, string];
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, QWEN_HOME: process.env.QWEN_HOME };
    const text = () => findSkill("plug:demo-skill", project)?.text.match(/text-of-(\S+)/)?.[1];
    try {
      process.env.HOME = process.env.USERPROFILE = home;
      delete process.env.QWEN_HOME;
      assert.equal(findSkill("demo-skill", project), undefined);
      // From the last place in Qwen's order to the first: each new copy wins over the ones before it.
      const places: Array<[string, string]> = [
        ["user-agents", path.join(home, ".agents")],
        ["user-qwen", path.join(home, ".qwen")],
        ["user-qwen-home", qwenHome],
        ["project-agents", path.join(project, ".agents")],
        ["project-qwen", path.join(project, ".qwen")],
      ];
      for (const [label, base] of places) {
        if (base === qwenHome) process.env.QWEN_HOME = "~/custom";
        const dir = path.join(base, "skills", "demo-skill");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "SKILL.md"), `text-of-${label}\n`);
        assert.equal(text(), label);
        assert.ok(appendSkillContract("p", findSkill("demo-skill", project)!).includes(fs.realpathSync(dir)), label);
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a skill name with unsafe characters", () => {
    for (const skill of ["a b`c", "a`b", "", " , ", "/", "x".repeat(101), 5]) {
      const r = validateRequest({ prompt: "p", skill });
      assert.equal(r.ok, false, String(skill));
    }
    const r = validateRequest({ prompt: "p", skill: "a b" });
    assert.deepEqual(r.ok && r.value.skills, ["a", "b"]);
  });
});

describe("appendOutputContract", () => {
  it("leaves the prompt unchanged with neither option", () => {
    assert.equal(appendOutputContract("p", false), "p");
  });

  it("appends the digest contract once, last", () => {
    const out = appendOutputContract("p", true);
    assert.ok(out.startsWith("p\n\n---\nOUTPUT CONTRACT (digest)"));
    assert.equal(out.split("OUTPUT CONTRACT (digest)").length - 1, 1);
    assert.ok(!out.includes("OUTPUT CONTRACT (json)"));
  });

  it("appends the json contract after the digest contract", () => {
    const schema = { type: "object" };
    const json = appendOutputContract("p", false, schema);
    assert.ok(json.startsWith("p\n\n---\nOUTPUT CONTRACT (json)"));
    assert.ok(json.endsWith("\n" + JSON.stringify(schema)));
    assert.ok(!json.includes("OUTPUT CONTRACT (digest)"));
    const both = appendOutputContract("p", true, schema);
    assert.ok(both.indexOf("OUTPUT CONTRACT (digest)") < both.indexOf("OUTPUT CONTRACT (json)"));
    assert.ok(both.endsWith("\n" + JSON.stringify(schema)));
  });
});

describe("parseJsonReply", () => {
  it("parses bare and fenced JSON", () => {
    assert.deepEqual(parseJsonReply('{"c":"red"}'), { c: "red" });
    assert.deepEqual(parseJsonReply('```json\n{"c":"red"}\n```\n'), { c: "red" });
  });

  it("returns undefined for prose, even prose that contains JSON", () => {
    assert.equal(parseJsonReply("no json here"), undefined);
    assert.equal(parseJsonReply("{broken"), undefined);
    assert.equal(parseJsonReply('Here: {"c":"red"} done'), undefined);
    assert.equal(parseJsonReply("see [1,2] ok"), undefined);
  });
});

describe("checkJsonReply", () => {
  const r = validateRequest({
    prompt: "p",
    json_schema: { type: "object", properties: { c: { type: "string" } }, required: ["c"] },
  });
  const validate = r.ok ? r.value.json!.validate : () => ({ valid: false });

  it("returns the parsed value when the reply validates", () => {
    assert.deepEqual(checkJsonReply('```json\n{"c":"red"}\n```', validate), {
      ok: true,
      value: { c: "red" },
    });
  });

  it("explains a non-JSON reply and quotes its start", () => {
    const c = checkJsonReply("x".repeat(300), validate);
    assert.equal(c.ok, false);
    if (!c.ok) assert.equal(c.message, `reply is not JSON; reply starts: ${"x".repeat(200)}`);
  });

  it("reports the validator message for JSON that breaks the schema", () => {
    const c = checkJsonReply('{"c": 1}', validate);
    assert.equal(c.ok, false);
    if (!c.ok) assert.match(c.message, /; reply starts: \{"c": 1\}$/);
  });
});

describe("finalMessageText", () => {
  it("selects the last agent message for json_schema", () => {
    const finalMessageText = (routing as Record<string, unknown>).finalMessageText as (
      chunks: { messageId?: string; text: string }[],
    ) => string;
    assert.equal(
      finalMessageText([
        { messageId: "a", text: "I will " },
        { messageId: "a", text: "look." },
        { messageId: "b", text: '{"c":' },
        { messageId: "b", text: '"red"}' },
      ]),
      '{"c":"red"}',
    );
    // no ids: one group; an id-less chunk joins the current group
    assert.equal(finalMessageText([{ text: "x" }, { text: "y" }]), "xy");
    assert.equal(finalMessageText([{ messageId: "a", text: "x" }, { text: "y" }]), "xy");
    // id-less chunks before the first id belong to that first message
    assert.equal(finalMessageText([{ text: "{" }, { messageId: "a", text: "}" }]), "{}");
    assert.equal(finalMessageText([]), "");
  });
});

describe("validateRequest digest and json_schema", () => {
  it("accepts digest boolean and rejects other types", () => {
    const ok = validateRequest({ prompt: "p", digest: true });
    assert.equal(ok.ok && ok.value.digest, true);
    const bad = validateRequest({ prompt: "p", digest: "yes" });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.error.error_code, "invalid_request");
  });

  it("rejects non-object and uncompilable json_schema", () => {
    for (const json_schema of ["x", [1], null]) {
      const r = validateRequest({ prompt: "p", json_schema });
      assert.equal(r.ok, false);
    }
    const r = validateRequest({ prompt: "p", json_schema: { $ref: "#/nope" } });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error.message, /^json_schema is not a valid JSON Schema: /);
  });
});

describe("validateRequest", () => {
  it("accepts minimal valid request with defaults", () => {
    const res = validateRequest({ prompt: "Review this" });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.prompt, "Review this");
      assert.equal(res.value.taskTypeExplicit, undefined);
      assert.equal(res.value.readOnly, undefined);
      assert.equal(res.value.effectiveTaskTypeDefault, "code");
      assert.equal(res.value.verbose, false);
      assert.equal(res.value.cwdNormalized, path.resolve(process.cwd()));
    }
  });

  it("rejects blank prompt with invalid_request", () => {
    const res = validateRequest({ prompt: "   \n  " });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.error_code, "invalid_request");
      assert.equal(res.error.session_id, null);
      assert.equal(res.error.hint, ERROR_HINTS.invalid_request);
    }
  });

  it("rejects invalid task_type", () => {
    const res = validateRequest({ prompt: "hi", task_type: "plan" });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.error_code, "invalid_request");
    }
  });

  it("rejects blank session_id or model", () => {
    const r1 = validateRequest({ prompt: "hi", session_id: "  " });
    assert.equal(r1.ok, false);
    const r2 = validateRequest({ prompt: "hi", model: "" });
    assert.equal(r2.ok, false);
  });

  it("rejects relative or blank cwd and normalizes absolute cwd", () => {
    const r1 = validateRequest({ prompt: "hi", cwd: "relative/dir" });
    assert.equal(r1.ok, false);
    const r2 = validateRequest({ prompt: "hi", cwd: "   " });
    assert.equal(r2.ok, false);

    const abs = path.resolve("/tmp/foo/../bar");
    const r3 = validateRequest({ prompt: "hi", cwd: "/tmp/foo/../bar" });
    assert.equal(r3.ok, true);
    if (r3.ok) {
      assert.equal(r3.value.cwdNormalized, abs);
      assert.equal(r3.value.cwdExplicit, abs);
    }
  });

  it("rejects invalid thought_level", () => {
    const msg = (thought_level: unknown) => {
      const r = validateRequest({ prompt: "hi", thought_level });
      assert.equal(r.ok, false);
      return r.ok ? "" : r.error.message;
    };
    for (const bad of ["", "   ", 5, null]) {
      assert.equal(msg(bad), "thought_level must be a non-empty string when set.");
    }
    // ultra has no special meaning for Qwen: the live reasoning_effort list decides, like any other word.
    for (const word of ["xhigh", "minimal", "ultra"]) {
      const r = validateRequest({ prompt: "hi", thought_level: word });
      assert.equal(r.ok, true, word);
      if (r.ok) assert.equal(r.value.thoughtLevel, word);
    }
  });

  it("reads read_only and rejects a non-boolean", () => {
    for (const v of [true, false]) {
      const r = validateRequest({ prompt: "hi", read_only: v });
      assert.equal(r.ok, true);
      if (r.ok) assert.equal(r.value.readOnly, v);
    }
    for (const bad of ["true", 1, 0, null, {}]) {
      const r = validateRequest({ prompt: "hi", read_only: bad });
      assert.equal(r.ok, false, String(bad));
      if (!r.ok) {
        assert.equal(r.error.error_code, "invalid_request");
        assert.equal(r.error.message, "read_only must be a boolean when set.");
      }
    }
  });

  it("rejects timeout_ms outside 1..2_147_483_647 or non-integer", () => {
    for (const bad of [0, -5, 1.5, 2_147_483_648, Number.NaN, Infinity]) {
      const res = validateRequest({ prompt: "hi", timeout_ms: bad });
      assert.equal(res.ok, false, `expected ${String(bad)} to fail`);
    }
    const ok = validateRequest({ prompt: "hi", timeout_ms: 2_147_483_647 });
    assert.equal(ok.ok, true);
  });
});

describe("parseAcpCmd and parseCancelGraceMs", () => {
  it("returns default command when unset or whitespace-only", () => {
    assert.deepEqual(parseAcpCmd(undefined), { ok: true, cmd: SHIPPED_ARGV });
    assert.deepEqual(parseAcpCmd("   \t "), { ok: true, cmd: SHIPPED_ARGV });
  });

  it("ships the guard argv as DEFAULT_ACP_CMD", () => {
    assert.deepEqual(routing.DEFAULT_ACP_CMD, SHIPPED_ARGV);
    assert.deepEqual(routing.AGENT_ACP_CMD, [...SHIPPED_ARGV.slice(0, -1), "exit_plan_mode,enter_plan_mode,ask_user_question"]);
  });

  it("parses valid JSON string array", () => {
    assert.deepEqual(parseAcpCmd('["node", "/tmp/fake-acp.mjs"]'), {
      ok: true,
      cmd: ["node", "/tmp/fake-acp.mjs"],
    });
  });

  it("rejects malformed or non-string-array QWEN_SUBAGENT_ACP_CMD", () => {
    for (const bad of ["qwen --acp", "[]", "[123]", '["  "]', '{"a":1}']) {
      const res = parseAcpCmd(bad);
      assert.equal(res.ok, false, `expected ${bad} to fail`);
    }
  });

  it("parses cancel grace ms with 5000 fallback", () => {
    assert.equal(parseCancelGraceMs(undefined), 5000);
    assert.equal(parseCancelGraceMs(""), 5000);
    assert.equal(parseCancelGraceMs("0"), 5000);
    assert.equal(parseCancelGraceMs("-100"), 5000);
    assert.equal(parseCancelGraceMs("abc"), 5000);
    assert.equal(parseCancelGraceMs("200"), 200);
  });
});

describe("resolveModel", () => {
  // Revision 4: exact modelId, exact baseModelId or name, unique case-insensitive substring, else model_not_found.
  // Decision: an AMBIGUOUS substring is model_not_found too; the message lists the matching ids and the live ids.
  type Live = Array<{ modelId: string; name: string; baseModelId?: string }>;
  const pick = (requested: string | undefined, models: Live = QWEN_LIVE) => routing.resolveModel(requested, models);

  it("resolves an exact modelId, an exact name or baseModelId, in that order", () => {
    assert.deepEqual(pick(idOf("qwen3-max")), { ok: true, model: idOf("qwen3-max") });
    assert.deepEqual(pick("qwen3-max"), { ok: true, model: idOf("qwen3-max") });
    const base = [{ modelId: "id-1", name: "Display A", baseModelId: "base-a" }, { modelId: "id-2", name: "base-a-x" }];
    assert.deepEqual(pick("base-a", base), { ok: true, model: "id-1" });
    assert.deepEqual(pick("Display A", base), { ok: true, model: "id-1" });
  });

  it("an exact name beats a longer name that contains it", () => {
    const two = live("qwen3-max", "qwen3-max-preview");
    assert.deepEqual(pick("qwen3-max", two), { ok: true, model: idOf("qwen3-max") });
  });

  it("resolves a unique case-insensitive substring (flash, plus, coder-plus)", () => {
    assert.deepEqual(pick("flash"), { ok: true, model: idOf("qwen3-coder-flash") });
    assert.deepEqual(pick("PLUS"), { ok: true, model: idOf("qwen3-coder-plus") });
    assert.deepEqual(pick("coder-plus"), { ok: true, model: idOf("qwen3-coder-plus") });
  });

  it("rejects an ambiguous substring with model_not_found and names the candidates", () => {
    for (const [requested, candidates] of [["max", ["qwen3-max", "qwen3.7-max"]], ["coder", ["qwen3-coder-plus", "qwen3-coder-flash"]]] as const) {
      const r = pick(requested);
      assert.equal(r.ok, false, requested);
      if (!r.ok) {
        assert.equal(r.error_code, "model_not_found");
        for (const c of candidates) assert.ok(r.message.includes(idOf(c)), `${requested}: ${r.message}`);
        assert.ok(/ambiguous/i.test(r.message), r.message);
      }
    }
  });

  it("rejects an unknown model and lists every live id", () => {
    // "(openai)" sits only in the full model ids: it must not match, and must not read as ambiguous.
    for (const requested of ["hydrogen", "luna", "gpt-99-unknown", "(openai)"]) {
      const r = pick(requested);
      assert.equal(r.ok, false, requested);
      if (!r.ok) {
        assert.equal(r.error_code, "model_not_found");
        assert.ok(r.message.endsWith(`Live models: ${QWEN_LIVE.map((m) => m.modelId).join(", ")}.`), r.message);
        assert.doesNotMatch(r.message, /ambiguous/, requested);
      }
    }
  });

  it("leaves the session default untouched when no model is requested", () => {
    const r = pick(undefined);
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.model, undefined);
  });

  it("names none when zero models are live and one is requested", () => {
    const r = pick("qwen3-max", []);
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.message.endsWith("Live models: none."), r.message);
  });

  it("no longer knows the codex tier names", () => {
    for (const tier of ["luna", "terra", "sol", "astra"]) assert.equal(pick(tier).ok, false, tier);
  });
});

describe("resolveThoughtLevel", () => {
  it("returns null when model has no thought_level support and none was requested", () => {
    const res = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: undefined,
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: null,
      supportedThoughtLevels: null,
    });
    assert.deepEqual(res, { ok: true, thoughtLevel: null });
  });

  // Revision 4: without a reasoning_effort config option the value is accepted, ignored and reported.
  it("accepts a requested thought_level with a warning when the model has no reasoning_effort option", () => {
    const r = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: "high",
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: null,
      supportedThoughtLevels: null,
    });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.thoughtLevel, null);
      assert.match((r as { warning?: string }).warning ?? "", /thought_level/);
    }
  });

  it("still rejects a value outside a live reasoning_effort list and names the list", () => {
    const r2 = resolveThoughtLevel({
      mode: "turn1",
      requestedThoughtLevel: "minimal",
      taskType: "review",
      sessionThoughtLevel: null,
      liveCurrentThoughtLevel: "high",
      supportedThoughtLevels: ["none", "default", "low", "medium", "high"],
    });
    assert.equal(r2.ok, false);
    if (!r2.ok) {
      assert.equal(r2.error_code, "invalid_request");
      assert.equal(
        r2.message,
        'thought_level "minimal" is not supported by the active model. Live values: none, default, low, medium, high.',
      );
    }
  });

  it("uses Turn-1, cached follow-up, and cold-load fallback precedence", () => {
    const levels = ["low", "medium", "high"];
    // Turn 1: [taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "turn1",
        requestedThoughtLevel: undefined,
        taskType: "search",
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "high",
        supportedThoughtLevels: levels,
      }),
      { ok: true, thoughtLevel: "medium" },
    );

    // Cached follow-up: [sessionThoughtLevel, taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cached_followup",
        requestedThoughtLevel: undefined,
        taskType: "review",
        sessionThoughtLevel: "low",
        liveCurrentThoughtLevel: "high",
        supportedThoughtLevels: levels,
      }),
      { ok: true, thoughtLevel: "low" },
    );

    // Cold load with task_type omitted: [liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cold_load",
        requestedThoughtLevel: undefined,
        taskType: null,
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "low",
        supportedThoughtLevels: levels,
      }),
      { ok: true, thoughtLevel: "low" },
    );

    // Cold load with task_type supplied: [taskTypeDefault, liveCurrent]
    assert.deepEqual(
      resolveThoughtLevel({
        mode: "cold_load",
        requestedThoughtLevel: undefined,
        taskType: "review",
        sessionThoughtLevel: null,
        liveCurrentThoughtLevel: "low",
        supportedThoughtLevels: levels,
      }),
      { ok: true, thoughtLevel: "high" },
    );
  });
});

describe("buildTurn1Prompt", () => {
  it("prepends the web search hint to a search prompt", () => {
    assert.equal(
      buildTurn1Prompt("Find latest docs", "search"),
      "Use your web search tool to verify current facts and include source URLs.\n\nFind latest docs\n\nReturn concise findings unless the prompt asks for full output.",
    );
  });

  it("does not duplicate the web search hint when the prompt mentions web search", () => {
    for (const prompt of ["Use web search on Node 20", "Use web_search on Node 20"]) {
      assert.equal(
        buildTurn1Prompt(prompt, "search"),
        `${prompt}\n\nReturn concise findings unless the prompt asks for full output.`,
      );
    }
  });

  it("appends the file:line concise hint for code and review", () => {
    for (const taskType of ["review", "code"] as const) {
      assert.equal(
        buildTurn1Prompt("Audit src/acp.ts", taskType),
        "Audit src/acp.ts\n\nReturn concise findings with file:line references unless the prompt asks for full output.",
      );
    }
  });
});

describe("redactSecrets", () => {
  it("removes the OPENAI_API_KEY value and any sk- token", () => {
    const out = redactSecrets("key=abc123XYZ tok=sk-PLANTEDKEY0000 end", { OPENAI_API_KEY: "abc123XYZ" });
    assert.equal(out, "key=[redacted] tok=[redacted] end");
  });
});

describe("API key variable", () => {
  it("hasApiKey reads OPENAI_API_KEY", () => {
    assert.equal(hasApiKey({ OPENAI_API_KEY: "sk-test-value" }), true);
    assert.equal(hasApiKey({ CODEX_API_KEY: "sk-test-value" }), false);
    assert.equal(hasApiKey({ OPENAI_API_KEY: "" }), false);
  });
});

describe("error hints", () => {
  const all = () => Object.values(ERROR_HINTS).join("\n");

  it("names no codex term and no model tier", () => {
    assert.doesNotMatch(all(), /codex|CODEX_API_KEY|\bluna\b|\bterra\b|\bsol\b|\bastra\b/i);
  });

  it("points each code at qwen", () => {
    assert.match(ERROR_HINTS.qwen_missing, /qwen/i);
    assert.match(ERROR_HINTS.auth_required, /OPENAI_API_KEY/);
    assert.match(ERROR_HINTS.model_not_found, /live model/i);
    assert.match(ERROR_HINTS.protocol_error, /QWEN_SUBAGENT_LOG_FILE and qwen --version/);
  });

  it("does not tell a caller to lower thought_level (Qwen ignores it)", () => {
    assert.doesNotMatch(ERROR_HINTS.quota_exhausted, /thought_level/);
  });
});

describe("sessionMode", () => {
  const RO = "read-only";
  const RW = "read-write";
  // Each row sets every lower-priority input to the opposite answer, so only that row can pass.
  const rows: Array<[string, Parameters<typeof sessionMode>[0], string]> = [
    ["read_only true", { readOnly: true, taskTypeExplicit: "code", storedMode: RW, coldLoad: false }, RO],
    ["read_only false", { readOnly: false, taskTypeExplicit: "review", storedMode: RO, coldLoad: true }, RW],
    ["task_type search", { taskTypeExplicit: "search", storedMode: RW, coldLoad: false }, RO],
    ["task_type review", { taskTypeExplicit: "review", storedMode: RW, coldLoad: false }, RO],
    ["task_type code", { taskTypeExplicit: "code", storedMode: RO, coldLoad: true }, RW],
    ["stored read-only", { storedMode: RO, coldLoad: false }, RO],
    ["stored read-write", { storedMode: RW, coldLoad: false }, RW],
    ["cold load", { storedMode: null, coldLoad: true }, RO],
    ["new session default", { storedMode: null, coldLoad: false }, RW],
  ];

  it("picks the session mode by the mode table", () => {
    for (const [name, input, want] of rows) {
      assert.equal(sessionMode(input), want, name);
    }
  });
});

describe("permissionDecision", () => {
  type Opt = { optionId: string; kind: string };
  // Option sets as qwen offers them (fixtures qw-tool-edit-default, qw-tool-exec-default, qw-s3a-plan-exit-*).
  const once: Opt = { optionId: "proceed_once", kind: "allow_once" };
  const cancel: Opt = { optionId: "cancel", kind: "reject_once" };
  const OPTIONS: Record<string, Opt[]> = {
    edit: [{ optionId: "proceed_always", kind: "allow_always" }, once, cancel],
    execute: [
      { optionId: "proceed_always_project", kind: "allow_always" },
      { optionId: "proceed_always_user", kind: "allow_always" },
      once,
      cancel,
    ],
    fetch: [
      { optionId: "proceed_always_project", kind: "allow_always" },
      { optionId: "proceed_always_user", kind: "allow_always" },
      once,
      cancel,
    ],
    switch_mode: [{ optionId: "restore_previous", kind: "allow_once" }, { optionId: "proceed_always", kind: "allow_always" }, once, cancel],
    think: [once, cancel],
    other: [{ optionId: "proceed_always_project", kind: "allow_always" }, once, cancel],
  };
  const ALLOW = { outcome: "selected", optionId: "proceed_once" };
  const REJECT = { outcome: "selected", optionId: "cancel" };
  const policy = (
    sessionMode: "read-only" | "read-write",
    allowExec = false,
    denyExec = false,
    editInside = true,
  ) => ({
    sessionMode,
    allowExec,
    denyExec,
    editInside,
  });
  const decide = (kind: string, p: ReturnType<typeof policy>, options = OPTIONS[kind] ?? OPTIONS.other!) =>
    routing.permissionDecision(kind, options, p);

  // Every row is written out: kind x session type x allow_exec x deny_exec. The answer never comes from a formula.
  const table: Array<[string, "read-only" | "read-write", boolean, boolean, unknown]> = [
    ["edit", "read-only", false, false, REJECT],
    ["edit", "read-write", false, false, ALLOW],
    ["edit", "read-write", true, true, ALLOW],
    ["edit", "read-only", true, false, REJECT],
    ["execute", "read-only", false, false, REJECT],
    ["execute", "read-only", true, false, REJECT],
    ["execute", "read-write", false, false, REJECT],
    ["execute", "read-write", false, true, REJECT],
    ["execute", "read-write", true, false, ALLOW],
    ["execute", "read-write", true, true, REJECT],
    // A shell can read every file, so a session with a shell may also read outside cwd.
    ["read", "read-only", true, false, REJECT],
    ["read", "read-write", false, false, REJECT],
    ["read", "read-write", true, true, REJECT],
    ["read", "read-write", true, false, ALLOW],
    ["search", "read-only", true, false, REJECT],
    ["search", "read-write", false, false, REJECT],
    ["search", "read-write", true, true, REJECT],
    ["search", "read-write", true, false, ALLOW],
    ["fetch", "read-only", false, false, ALLOW],
    ["fetch", "read-only", true, true, ALLOW],
    ["fetch", "read-write", false, false, ALLOW],
    ["fetch", "read-write", true, true, ALLOW],
    ["think", "read-only", false, false, REJECT],
    ["think", "read-write", true, false, REJECT],
    ["switch_mode", "read-only", false, false, REJECT],
    ["switch_mode", "read-write", true, false, REJECT],
    ["other", "read-only", false, false, REJECT],
    ["other", "read-write", true, false, REJECT],
  ];
  it("answers each kind x session type x allow_exec x deny_exec as the policy says", () => {
    for (const [kind, mode, allowExec, denyExec, want] of table) {
      assert.deepEqual(decide(kind, policy(mode, allowExec, denyExec)), want, `${kind} ${mode} allow_exec=${allowExec} deny_exec=${denyExec}`);
    }
  });

  // editInside false (a path outside the cwd, or no path at all) opens nothing: only fetch stays allowed.
  const outside: Array<[string, "read-only" | "read-write", boolean, boolean, unknown]> = [
    ["edit", "read-write", false, false, REJECT],
    ["edit", "read-write", true, false, REJECT],
    ["edit", "read-only", false, false, REJECT],
    ["execute", "read-write", true, false, ALLOW],
    ["execute", "read-write", false, false, REJECT],
    ["fetch", "read-write", false, false, ALLOW],
    ["fetch", "read-only", false, false, ALLOW],
    ["think", "read-write", true, false, REJECT],
    ["other", "read-write", true, false, REJECT],
  ];
  it("allows edit in a read-write session only when editInside is true", () => {
    for (const [kind, mode, allowExec, denyExec, want] of outside) {
      assert.deepEqual(
        decide(kind, policy(mode, allowExec, denyExec, false)),
        want,
        `${kind} ${mode} allow_exec=${allowExec} deny_exec=${denyExec} editInside=false`,
      );
    }
    assert.deepEqual(decide("edit", policy("read-write", false, false, true)), ALLOW);
  });

  it("rejects an unknown or empty kind", () => {
    for (const kind of ["delete", "move", "", "edit "]) {
      assert.deepEqual(decide(kind, policy("read-write", true)), REJECT, JSON.stringify(kind));
    }
  });

  it("never selects an allow_always option or an id that starts with proceed_always", () => {
    const only = [{ optionId: "proceed_always", kind: "allow_always" }, cancel];
    assert.deepEqual(decide("edit", policy("read-write"), only), REJECT);
    // The id decides too: a mislabelled kind does not let it through.
    const mislabelled = [{ optionId: "proceed_always_user", kind: "allow_once" }, cancel];
    assert.deepEqual(decide("edit", policy("read-write"), mislabelled), REJECT);
    for (const [kind, opts] of Object.entries(OPTIONS)) {
      for (const mode of ["read-only", "read-write"] as const) {
        const r = decide(kind, policy(mode, true), opts);
        if (r.outcome === "selected") {
          assert.ok(!r.optionId.startsWith("proceed_always"), `${kind} ${mode}`);
          const picked = opts.find((o) => o.optionId === r.optionId);
          assert.ok(picked && picked.kind !== "allow_always", `${kind} ${mode}`);
        }
      }
    }
  });

  it("prefers allow_once over the other allow options, wherever it sits in the list", () => {
    const opts = [cancel, { optionId: "restore_previous", kind: "allow_once" }, { optionId: "proceed_always", kind: "allow_always" }];
    // Only an allow_once option of an allowed kind is picked; the first allow_once wins.
    assert.deepEqual(decide("edit", policy("read-write"), opts), { outcome: "selected", optionId: "restore_previous" });
  });

  it("answers cancelled when the answer is reject and no reject option exists", () => {
    const noReject = OPTIONS.edit!.filter((o) => o.kind !== "reject_once");
    assert.deepEqual(decide("edit", policy("read-only"), noReject), { outcome: "cancelled" });
    assert.deepEqual(decide("think", policy("read-write"), []), { outcome: "cancelled" });
    // Allowed kind but only allow_always on offer: a reject, and cancelled without a reject option.
    assert.deepEqual(decide("edit", policy("read-write"), [{ optionId: "proceed_always", kind: "allow_always" }]), { outcome: "cancelled" });
  });
});

describe("isInsideDir", () => {
  it("accepts the dir itself and its descendants", () => {
    for (const t of ["/a/b", "/a/b/c", "/a/b/c/d.txt", "/a/b/..foo", "/a/b/./c"]) {
      assert.equal(routing.isInsideDir("/a/b", t), true, t);
    }
  });

  it("rejects a parent, a sibling, a sibling with the same prefix, and an unrelated path", () => {
    for (const t of ["/a", "/a/c", "/a/bc/x", "/a/b/../c", "/a/b/../../etc/passwd", "/etc/passwd", "/"]) {
      assert.equal(routing.isInsideDir("/a/b", t), false, t);
    }
  });
});

describe("classifyError", () => {
  it("maps Authentication required in the message, or in stderr after a transport failure, to auth_required", () => {
    const viaMessage = classifyError({ code: -32000, message: "Authentication required" }, "", "prompt");
    assert.equal(viaMessage.error_code, "auth_required");
    const viaStderr = classifyError(null, "RequestError: Authentication required", "prompt");
    assert.equal(viaStderr.error_code, "auth_required");
  });

  it("ignores stderr for an RPC error and adds data.details", () => {
    const r = classifyError({ code: -32000, message: "Command failed" }, "RequestError: Authentication required", "prompt");
    assert.equal(r.error_code, "protocol_error");
    assert.doesNotMatch(r.message, /stderr/);
    const d = classifyError({ code: -32603, message: "Internal error", data: { details: "500 upstream failed" } }, "noise", "prompt");
    assert.equal(d.error_code, "protocol_error");
    assert.ok(d.message.includes("500 upstream failed"), d.message);
    assert.doesNotMatch(d.message, /noise/);
    // A transport failure (no RPC error) still shows the stderr tail.
    const t = classifyError(null, "child died", "prompt");
    assert.equal(t.error_code, "protocol_error");
    assert.ok(t.message.includes("(stderr: child died)"), t.message);
  });

  it("maps -32000 with other text to protocol_error", () => {
    const r = classifyError({ code: -32000, message: "Command failed" }, "", "prompt");
    assert.equal(r.error_code, "protocol_error");
  });

  // qw-auth-missing.ndjson:4 sends both phrases; the second one alone must work too.
  it("maps a missing API key to auth_required, with or without the Authentication required prefix", () => {
    const text =
      "Authentication failed: Missing API key for openai auth. Current model: 'qwen3.7-max', baseUrl: '(default)'. Provide an API key via settings (security.auth.apiKey), or set the environment variable 'OPENAI_API_KEY'.";
    for (const message of [text, `Authentication required: ${text}`]) {
      for (const phase of ["session_setup", "session_load", "prompt"] as const) {
        assert.equal(classifyError({ code: -32000, message }, "", phase).error_code, "auth_required", `${phase}: ${message.slice(0, 40)}`);
      }
    }
  });

  // qw-http-401.ndjson:12: -32603 "Internal error" with data.details "401 Incorrect API key provided: dummy".
  it("maps -32603 whose data.details starts with 401 to auth_required", () => {
    const rpc = { code: -32603, message: "Internal error", data: { details: "401 Incorrect API key provided: dummy" } };
    for (const phase of ["session_setup", "prompt"] as const) {
      assert.equal(classifyError(rpc, "", phase).error_code, "auth_required", phase);
    }
    const other = classifyError({ code: -32603, message: "Internal error", data: { details: "500 upstream failed" } }, "", "prompt");
    assert.equal(other.error_code, "protocol_error");
    const mid = classifyError({ code: -32603, message: "Internal error", data: { details: "upstream said 401 once" } }, "", "prompt");
    assert.equal(mid.error_code, "protocol_error");
  });

  // qw-s3a-429-set0.ndjson: JSON-RPC code 429 (not -32000) with this message, after about 70 to 80 s.
  it("maps JSON-RPC code 429 to quota_exhausted", () => {
    const r = classifyError({ code: 429, message: "Rate limit exceeded. Try again later." }, "", "prompt");
    assert.equal(r.error_code, "quota_exhausted");
  });

  it("maps quota text, -32602 at setup vs prompt, and -32002 at load", () => {
    const quota = classifyError(null, "Error: RESOURCE_EXHAUSTED HTTP 429", "prompt");
    assert.equal(quota.error_code, "quota_exhausted");

    const setupInvalid = classifyError({ code: -32602, message: "bad param" }, "", "session_setup");
    assert.equal(setupInvalid.error_code, "invalid_request");

    const promptProtocol = classifyError({ code: -32602, message: "bad param" }, "", "prompt");
    assert.equal(promptProtocol.error_code, "protocol_error");

    // qw-load.ndjson: unknown session id.
    const notFound = classifyError(
      { code: -32002, message: "Resource not found: session:00000000-0000-4000-8000-000000000000" },
      "",
      "session_load",
    );
    assert.equal(notFound.error_code, "invalid_request");
    assert.equal(notFound.evictSession, true);

    // -32002 alone, without not-found wording, also evicts.
    const gone = classifyError({ code: -32002, message: "Resource gone" }, "", "session_load");
    assert.equal(gone.error_code, "invalid_request");
    assert.equal(gone.evictSession, true);
  });

  it("does not evict on stderr-only not-found text (child crash during session_load)", () => {
    const crash = classifyError(null, "Session x not found", "session_load");
    assert.equal(crash.error_code, "protocol_error");
    assert.equal(crash.evictSession, false);
  });

  it("redacts the API key from the message", () => {
    const r = classifyError({ code: -32000, message: "Command failed: sk-PLANTEDKEY0000" }, "", "prompt");
    assert.ok(!r.message.includes("sk-PLANTEDKEY0000"));
  });
});
