import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

export type TaskType = "search" | "review" | "code";
// Any string: the live reasoning_effort list of the model decides (resolveThoughtLevel).
export type ThoughtLevel = string;

export type ErrorCode =
  | "invalid_request"
  | "qwen_missing"
  | "auth_required"
  | "model_not_found"
  | "session_busy"
  | "quota_exhausted"
  | "timeout"
  | "protocol_error"
  | "schema_mismatch";

export interface ValidatedRequest {
  prompt: string;
  sessionId?: string;
  taskTypeExplicit?: TaskType;
  effectiveTaskTypeDefault: TaskType;
  model?: string;
  thoughtLevel?: ThoughtLevel;
  cwdExplicit?: string;
  cwdNormalized: string;
  verbose: boolean;
  readOnly?: boolean;
  denyExec: boolean;
  timeoutMs?: number;
  digest: boolean;
  skills?: string[];
  json?: {
    schema: Record<string, unknown>;
    validate: (input: unknown) => { valid: boolean; errorMessage?: string };
  };
}

export interface ToolCallSummary {
  kind?: string;
  title?: string;
  status?: string;
}

export interface ToolError {
  tool: string;
  error: string;
  count: number;
}

export interface QwenRunSuccess {
  session_id: string;
  model: string;
  thought_level: string | null;
  auth_method: AuthMethod;
  response: string;
  tool_calls_count: number;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
  structured_output?: unknown;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  stop_reason: string;
}

export interface QwenRunError {
  error_code: ErrorCode;
  message: string;
  hint: string;
  session_id: string | null;
  usage: Record<string, unknown> | null;
  duration_ms: number;
  partial_response?: string;
  tool_calls?: ToolCallSummary[];
  tool_errors?: ToolError[];
  warnings?: string[];
}

export const ERROR_HINTS: Record<ErrorCode, string> = {
  invalid_request: "Fix the named parameter or omit session_id.",
  qwen_missing: "Install Qwen Code and ensure qwen is on PATH.",
  auth_required:
    "Set OPENAI_API_KEY in the environment of the server, or sign in with /auth in Qwen Code.",
  model_not_found:
    "Pass an exact model ID, name or base ID, or a unique part of a name or base ID; the message lists the live models.",
  session_busy: "Wait for the active turn or omit session_id.",
  quota_exhausted: "Wait for the rate limit or quota to reset, or pick another model.",
  timeout: "Increase timeout_ms or narrow the prompt scope; partial_response holds the reply so far.",
  protocol_error: "Check QWEN_SUBAGENT_LOG_FILE and qwen --version.",
  schema_mismatch: "Follow up with session_id asking for JSON only.",
};

const DIGEST_CONTRACT =
  "\n\n---\nOUTPUT CONTRACT (digest): Return ONLY a compressed digest — key findings, decisions, and file:line references. Do NOT echo file contents or restate the input. Omit preamble and narration.\n";

const SKILL_NAME = /^[A-Za-z0-9_.:-]{1,100}$/;

// One or more names, separated by spaces or commas, also as typed (/name, $name).
export function parseSkills(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).filter(Boolean).map((name) => name.replace(/^[/$]/, "")))];
}

export function resolveSkills(
  requested: string[] | undefined,
  envReviewSkill: string | undefined,
  effectiveTaskType: TaskType | null,
): string[] {
  // A bad name in the setting stays in the list, so that it is reported as not found.
  return requested ?? (effectiveTaskType === "review" ? parseSkills(envReviewSkill ?? "") : []);
}

export type Skill = { name: string; dir: string; text: string };

// The folders and the order in which Qwen itself looks for a skill. --safe-mode turns that lookup off.
export function findSkill(skill: string, cwd: string): Skill | undefined {
  const name = skill.slice(skill.lastIndexOf(":") + 1);
  const home = os.homedir();
  const bases = [
    path.join(cwd, ".qwen"),
    path.join(cwd, ".agents"),
    path.resolve((process.env.QWEN_HOME || "~/.qwen").replace(/^~(?=$|[/\\])/, () => home)),
    path.join(home, ".agents"),
  ];
  for (const base of bases) {
    try {
      const dir = fs.realpathSync(path.join(base, "skills", name));
      return { name: skill, dir, text: fs.readFileSync(path.join(dir, "SKILL.md"), "utf8") };
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

export function appendSkillContract(prompt: string, skill: Skill): string {
  return `${prompt}\n\n---\nSKILL: Follow the skill \`${skill.name}\` below for this task. It is already loaded. Its folder is ${skill.dir}; resolve relative paths against it.\n\n${skill.text}`;
}

export function appendOutputContract(
  prompt: string,
  digest: boolean,
  jsonSchema?: Record<string, unknown>,
): string {
  let out = digest ? prompt + DIGEST_CONTRACT : prompt;
  if (jsonSchema) {
    out +=
      "\n\n---\nOUTPUT CONTRACT (json): Return ONLY one JSON value that validates against this JSON Schema. No prose, no code fence.\n" +
      JSON.stringify(jsonSchema);
  }
  return out;
}

// The final agent message: the last messageId group. A chunk without a messageId joins the current group.
export function finalMessageText(chunks: { messageId?: string; text: string }[]): string {
  let currentId: string | undefined;
  let group = "";
  for (const c of chunks) {
    if (c.messageId !== undefined) {
      // Id-less chunks before the first id belong to that first message.
      if (currentId !== undefined && c.messageId !== currentId) group = "";
      currentId = c.messageId;
    }
    group += c.text;
  }
  return group;
}

export function parseJsonReply(text: string): unknown | undefined {
  const t = text.trim().replace(/^```json\s*\n?([\s\S]*?)\n?```$/, "$1");
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

export function checkJsonReply(
  text: string,
  validate: NonNullable<ValidatedRequest["json"]>["validate"],
): { ok: true; value: unknown } | { ok: false; message: string } {
  const value = parseJsonReply(text);
  const check = value === undefined ? undefined : validate(value);
  if (check?.valid) return { ok: true, value };
  return {
    ok: false,
    message: `${check ? check.errorMessage : "reply is not JSON"}; reply starts: ${text.slice(0, 200)}`,
  };
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const DEFAULT_THOUGHT: Record<TaskType, ThoughtLevel> = {
  search: "medium",
  review: "high",
  code: "medium",
};
const VALID_TASK_TYPES = new Set<string>(Object.keys(DEFAULT_THOUGHT));

// qw-auth-missing.ndjson: the message is "Authentication required: Authentication failed: Missing API key ..." or its second half.
const RE_UNAUTHENTICATED = /\bAuthentication required\b|\bAuthentication failed: Missing API key\b/i;
const RE_QUOTA_EXHAUSTED = /\bHTTP\s*429\b|\bquota exceeded\b/i;
const RE_NOT_FOUND = /\bnot found\b|\bunknown session\b/i;

function invalidError(message: string): { ok: false; error: QwenRunError } {
  return {
    ok: false,
    error: {
      error_code: "invalid_request",
      message,
      hint: ERROR_HINTS.invalid_request,
      session_id: null,
      usage: null,
      duration_ms: 0,
    },
  };
}

export function validateRequest(
  raw: unknown,
): { ok: true; value: ValidatedRequest } | { ok: false; error: QwenRunError } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return invalidError("Request arguments must be an object.");
  }
  const obj = raw as Record<string, unknown>;

  if (typeof obj.prompt !== "string" || obj.prompt.trim().length === 0) {
    return invalidError("prompt must be a non-empty string.");
  }

  let sessionId: string | undefined;
  if (obj.session_id !== undefined) {
    if (
      typeof obj.session_id !== "string" ||
      obj.session_id.trim().length === 0
    ) {
      return invalidError("session_id must be a non-empty string when set.");
    }
    sessionId = obj.session_id;
  }

  let taskTypeExplicit: TaskType | undefined;
  if (obj.task_type !== undefined) {
    if (
      typeof obj.task_type !== "string" ||
      !VALID_TASK_TYPES.has(obj.task_type)
    ) {
      return invalidError("task_type must be one of: search, review, code.");
    }
    taskTypeExplicit = obj.task_type as TaskType;
  }

  let model: string | undefined;
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || obj.model.trim().length === 0) {
      return invalidError("model must be a non-empty string when set.");
    }
    model = obj.model.trim();
  }

  let thoughtLevel: ThoughtLevel | undefined;
  if (obj.thought_level !== undefined) {
    if (typeof obj.thought_level !== "string" || obj.thought_level.trim().length === 0) {
      return invalidError("thought_level must be a non-empty string when set.");
    }
    thoughtLevel = obj.thought_level;
  }

  let cwdExplicit: string | undefined;
  if (obj.cwd !== undefined) {
    if (
      typeof obj.cwd !== "string" ||
      obj.cwd.trim().length === 0 ||
      !path.isAbsolute(obj.cwd)
    ) {
      return invalidError("cwd must be a non-empty absolute path when set.");
    }
    cwdExplicit = path.resolve(obj.cwd);
  }

  if (obj.verbose !== undefined && typeof obj.verbose !== "boolean") {
    return invalidError("verbose must be a boolean when set.");
  }
  if (obj.deny_exec !== undefined && typeof obj.deny_exec !== "boolean") {
    return invalidError("deny_exec must be a boolean when set.");
  }
  if (obj.read_only !== undefined && typeof obj.read_only !== "boolean") {
    return invalidError("read_only must be a boolean when set.");
  }
  if (obj.digest !== undefined && typeof obj.digest !== "boolean") {
    return invalidError("digest must be a boolean when set.");
  }
  const skills = typeof obj.skill === "string" ? parseSkills(obj.skill) : undefined;
  if (obj.skill !== undefined && !(skills?.length && skills.every((name) => SKILL_NAME.test(name)))) {
    return invalidError("skill must hold one or more names of [A-Za-z0-9_.:-], 1-100 characters each, when set.");
  }

  let json: ValidatedRequest["json"];
  if (obj.json_schema !== undefined) {
    if (
      typeof obj.json_schema !== "object" ||
      obj.json_schema === null ||
      Array.isArray(obj.json_schema)
    ) {
      return invalidError("json_schema must be an object when set.");
    }
    const schema = obj.json_schema as Record<string, unknown>;
    try {
      json = { schema, validate: new AjvJsonSchemaValidator().getValidator(schema) };
    } catch (e) {
      return invalidError(
        `json_schema is not a valid JSON Schema: ${(e as Error).message}`,
      );
    }
  }

  let timeoutMs: number | undefined;
  if (obj.timeout_ms !== undefined) {
    if (
      typeof obj.timeout_ms !== "number" ||
      !Number.isInteger(obj.timeout_ms) ||
      obj.timeout_ms < 1 ||
      obj.timeout_ms > MAX_TIMEOUT_MS
    ) {
      return invalidError(
        `timeout_ms must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
      );
    }
    timeoutMs = obj.timeout_ms;
  }

  return {
    ok: true,
    value: {
      prompt: obj.prompt,
      sessionId,
      taskTypeExplicit,
      effectiveTaskTypeDefault: taskTypeExplicit ?? "code",
      model,
      thoughtLevel,
      cwdExplicit,
      cwdNormalized: cwdExplicit ?? path.resolve(process.cwd()),
      verbose: obj.verbose ?? false,
      readOnly: obj.read_only,
      denyExec: obj.deny_exec ?? false,
      timeoutMs,
      digest: obj.digest ?? false,
      skills,
      json,
    },
  };
}

// The guard argv (ticket qwen-subagent-zaj, Revision 4). Never start qwen without --approval-mode: the default mode
// is auto and writes run unasked. --exclude-tools removes the escapes from plan mode; do NOT exclude tool_call.
export const DEFAULT_ACP_CMD: string[] = [
  "qwen",
  "--acp",
  "--approval-mode",
  "plan",
  "--safe-mode",
  "--exclude-tools",
  "agent,exit_plan_mode,enter_plan_mode,ask_user_question",
];

// The argv of a read-write session with folder trust on: the same, but Qwen has its `agent` tool.
export const AGENT_ACP_CMD: string[] = DEFAULT_ACP_CMD.map((arg) => arg.replace(/^agent,/, ""));

// Without folder trust a subagent edits without asking, anywhere. A file that does not read or parse counts as off.
export function folderTrustOn(settingsPath: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(settingsPath, "utf8")).security?.folderTrust?.enabled === true;
  } catch {
    return false;
  }
}

export function parseAcpCmd(
  raw: string | undefined,
  subagents = false,
): { ok: true; cmd: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, cmd: [...(subagents ? AGENT_ACP_CMD : DEFAULT_ACP_CMD)] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      message: "QWEN_SUBAGENT_ACP_CMD must be a valid JSON string array.",
    };
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    return {
      ok: false,
      message:
        "QWEN_SUBAGENT_ACP_CMD must be a non-empty JSON array of non-empty strings.",
    };
  }
  return { ok: true, cmd: parsed };
}

// Qwen marks a failed tool call as status "failed" and names the tool in _meta.toolName (no exit code).
// `knownTool` is the name an earlier update of the same call carried.
export function toolFailure(
  update: Record<string, unknown>,
  knownTool?: string,
): { tool: string; error: string } | null {
  if (update.status !== "failed") return null;
  const named = (update._meta as { toolName?: unknown } | null | undefined)?.toolName;
  const tool =
    typeof named === "string"
      ? named
      : (knownTool ?? (typeof update.kind === "string" ? update.kind : "tool"));
  return { tool, error: "failed" };
}

export function summarizeToolErrors(
  failures: Iterable<{ tool: string; error: string }>,
): ToolError[] {
  const byKey = new Map<string, ToolError>();
  for (const f of failures) {
    const key = `${f.tool}\0${f.error}`;
    const seen = byKey.get(key);
    if (seen) seen.count += 1;
    else byKey.set(key, { tool: f.tool, error: f.error, count: 1 });
  }
  return [...byKey.values()];
}

export type TurnReport = Pick<QwenRunSuccess, "tool_calls" | "tool_errors" | "warnings">;

// A refused permission request is otherwise invisible: Qwen takes it as a user cancel and can end the turn normally.
// Names come from the agent, so they are redacted and capped.
export function refusalWarning(names: readonly string[]): string {
  const shown = names.slice(0, 10).map((n) => redactSecrets(n).slice(0, 100)).join(", ");
  const more = names.length > 10 ? ` +${names.length - 10} more` : "";
  return `Refused a permission request for: ${shown}${more}. Qwen may have skipped that call or ended its turn early.`;
}

/** Per-turn report shared by the success result and the schema_mismatch error. */
export function turnReport(
  turn: {
    toolCalls: Iterable<ToolCallSummary>;
    toolErrors: Iterable<{ tool: string; error: string }>;
    refused?: Iterable<string>;
  },
  verbose: boolean,
): TurnReport {
  const report: TurnReport = {};
  if (verbose) report.tool_calls = Array.from(turn.toolCalls);
  const toolErrors = summarizeToolErrors(turn.toolErrors);
  if (toolErrors.length > 0) report.tool_errors = toolErrors;
  const refused = Array.from(turn.refused ?? []);
  if (refused.length > 0) report.warnings = [refusalWarning(refused)];
  return report;
}

export function parseCancelGraceMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim().length === 0) return 5000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 5000;
  return Math.floor(n);
}

// A model as the agent lists it (models.availableModels, or configOptions[id=model] without baseModelId).
export interface LiveModel {
  modelId: string;
  name: string;
  baseModelId?: string;
}

// Order: exact modelId, exact baseModelId or name, unique case-insensitive substring of name or baseModelId.
// No request leaves the session model untouched. An ambiguous substring is model_not_found too.
export function resolveModel(
  requested: string | undefined,
  live: readonly LiveModel[],
): { ok: true; model: string | undefined } | { ok: false; error_code: "model_not_found"; message: string } {
  if (requested === undefined) return { ok: true, model: undefined };
  const ids = live.map((m) => m.modelId);
  const notFound = (message: string) => ({
    ok: false as const,
    error_code: "model_not_found" as const,
    message: `${message} Live models: ${ids.length > 0 ? ids.join(", ") : "none"}.`,
  });

  const exact =
    live.find((m) => m.modelId === requested) ??
    live.find((m) => m.baseModelId === requested || m.name === requested);
  if (exact) return { ok: true, model: exact.modelId };

  const needle = requested.toLowerCase();
  const subs = live.filter((m) =>
    [m.name, m.baseModelId ?? ""].some((s) => s.toLowerCase().includes(needle)),
  );
  if (subs.length === 1) return { ok: true, model: subs[0]!.modelId };
  return notFound(
    subs.length > 1
      ? `Model "${requested}" is ambiguous: it matches ${subs.map((m) => m.modelId).join(", ")}.`
      : `Model "${requested}" was not found in live models.`,
  );
}

export type ThoughtMode = "turn1" | "cached_followup" | "cold_load";

export function resolveThoughtLevel(opts: {
  mode: ThoughtMode;
  requestedThoughtLevel?: ThoughtLevel;
  taskType: TaskType | null;
  sessionThoughtLevel: string | null;
  liveCurrentThoughtLevel: string | null;
  supportedThoughtLevels: readonly string[] | null;
}):
  | { ok: true; thoughtLevel: string | null; warning?: string }
  | { ok: false; error_code: "invalid_request"; message: string } {
  const supported = opts.supportedThoughtLevels;

  if (opts.requestedThoughtLevel !== undefined) {
    // Qwen lists reasoning_effort only for some models: no option means the value is accepted, ignored and reported.
    if (!supported?.length) {
      return {
        ok: true,
        thoughtLevel: null,
        warning: `thought_level "${opts.requestedThoughtLevel}" was ignored: the active model has no reasoning_effort option.`,
      };
    }
    if (!supported.includes(opts.requestedThoughtLevel)) {
      return {
        ok: false,
        error_code: "invalid_request",
        message: `thought_level "${opts.requestedThoughtLevel}" is not supported by the active model. Live values: ${supported.join(", ")}.`,
      };
    }
    return { ok: true, thoughtLevel: opts.requestedThoughtLevel };
  }

  if (!supported?.length) {
    return { ok: true, thoughtLevel: null };
  }

  const taskDefault = opts.taskType ? DEFAULT_THOUGHT[opts.taskType] : null;

  let candidates: Array<string | null>;
  if (opts.mode === "turn1") {
    candidates = [taskDefault, opts.liveCurrentThoughtLevel];
  } else if (opts.mode === "cached_followup") {
    candidates = [
      opts.sessionThoughtLevel,
      taskDefault,
      opts.liveCurrentThoughtLevel,
    ];
  } else {
    // cold_load
    candidates =
      opts.taskType === null
        ? [opts.liveCurrentThoughtLevel]
        : [taskDefault, opts.liveCurrentThoughtLevel];
  }

  for (const candidate of candidates) {
    if (candidate !== null && supported.includes(candidate)) {
      return { ok: true, thoughtLevel: candidate };
    }
  }

  return { ok: true, thoughtLevel: null };
}

export function buildTurn1Prompt(prompt: string, effectiveTaskType: TaskType): string {
  const conciseHint =
    effectiveTaskType === "search"
      ? "Return concise findings unless the prompt asks for full output."
      : "Return concise findings with file:line references unless the prompt asks for full output.";

  let nextPrompt = prompt;
  if (effectiveTaskType === "search" && !/\bweb[ _]search\b/i.test(prompt)) {
    nextPrompt = `Use your web search tool to verify current facts and include source URLs.\n\n${nextPrompt}`;
  }
  return `${nextPrompt}\n\n${conciseHint}`;
}

// Plugin config (userConfig, exported as QWEN_SUBAGENT_CFG_<NAME>) beats QWEN_SUBAGENT_<NAME>.
export function readSetting(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const cfg = env[`QWEN_SUBAGENT_CFG_${name}`]?.trim();
  // Other hosts that read the Claude manifest leave its placeholders unexpanded.
  if (cfg && cfg !== "inherit" && !cfg.startsWith("${user_config.")) return cfg;
  return env[`QWEN_SUBAGENT_${name}`];
}

export type SessionMode = "read-only" | "read-write";

// The qwen approval mode each session mode runs in. Default mode asks the client for every edit and exec.
export const MODE_ID: Record<SessionMode, string> = { "read-only": "plan", "read-write": "default" };

// First matching rule wins. session/load resets the agent's mode, so a cold load (no stored mode) falls back to read-only.
export function sessionMode(a: {
  readOnly?: boolean;
  taskTypeExplicit?: TaskType;
  storedMode: SessionMode | null;
  coldLoad: boolean;
}): SessionMode {
  if (a.readOnly !== undefined) return a.readOnly ? "read-only" : "read-write";
  if (a.taskTypeExplicit !== undefined) {
    return a.taskTypeExplicit === "code" ? "read-write" : "read-only";
  }
  if (a.storedMode !== null) return a.storedMode;
  return a.coldLoad ? "read-only" : "read-write";
}

// Shell commands run in read-write sessions unless the user turns ALLOW_EXEC off: unset, empty, "1" and "true" mean on.
export const allowExec = (env: Record<string, string | undefined> = process.env): boolean =>
  ["", "1", "true"].includes(readSetting("ALLOW_EXEC", env)?.trim().toLowerCase() ?? "");

export interface PermissionOption {
  optionId: string;
  kind: string;
}

export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

// True when target is dir or lies below it. Both arguments are real paths: the caller resolves symlinks.
export function isInsideDir(dir: string, target: string): boolean {
  const rel = path.relative(dir, target);
  return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

// The client policy, the second layer of the guard: read-only sessions answer fetch only; read-write sessions answer
// edit only when editInside (every edit path lies inside the session cwd), fetch, execute only with allowExec and
// no denyExec, and the `other` request that agentCall marks as the start of a subagent. A session that may execute may
// also read and search outside the cwd, because a shell can do so anyway and a skill reads its own folder. Everything
// else is rejected. Only an allow_once option is ever selected, never allow_always or an id that starts with
// proceed_always.
export function permissionDecision(
  kind: string,
  options: readonly PermissionOption[],
  policy: { sessionMode: SessionMode; allowExec: boolean; denyExec: boolean; editInside: boolean; agentCall?: boolean },
): PermissionOutcome {
  const rw = policy.sessionMode === "read-write";
  const allowed =
    kind === "fetch" ||
    (rw && kind === "edit" && policy.editInside) ||
    (rw && kind === "other" && policy.agentCall === true) ||
    (rw && policy.allowExec && !policy.denyExec && ["execute", "read", "search"].includes(kind));
  const pick =
    (allowed &&
      options.find((o) => o.kind === "allow_once" && !o.optionId.startsWith("proceed_always"))) ||
    options.find((o) => o.kind === "reject_once");
  return pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" };
}

// Redacted from every message and log line; OPENAI_API_KEY is the one variable the child authenticates with.
const KEY_ENVS = ["OPENAI_API_KEY"] as const;

export const hasApiKey = (env: Record<string, string | undefined> = process.env): boolean =>
  (env.OPENAI_API_KEY ?? "") !== "";

export type AuthMethod = "api-key" | "configured";

// Qwen reports no login kind: the key in the environment decides, else the agent's own settings.
export const authMethod = (env: Record<string, string | undefined> = process.env): AuthMethod =>
  hasApiKey(env) ? "api-key" : "configured";

export const isAuthRequired = (text: string): boolean => RE_UNAUTHENTICATED.test(text);

// Remove the exact key values from the environment and any sk- token.
export function redactSecrets(
  text: string,
  env: Record<string, string | undefined> = process.env,
): string {
  let out = text;
  for (const k of KEY_ENVS) {
    const v = env[k];
    if (v) out = out.split(v).join("[redacted]");
  }
  return out.replace(/\bsk-[A-Za-z0-9_-]{6,}/g, "[redacted]");
}

export interface RpcErrorShape {
  code?: number;
  message?: string;
  data?: unknown;
}

export function classifyError(
  rpcError: RpcErrorShape | null,
  stderrSlice: string,
  phase: "initialize" | "session_setup" | "session_load" | "prompt",
): { error_code: ErrorCode; message: string; evictSession: boolean } {
  const rpcMsg = rpcError?.message ?? "";
  const rpcCode = rpcError?.code;
  const done = (error_code: ErrorCode, message: string, evictSession = false) => ({
    error_code,
    message: redactSecrets(message),
    evictSession,
  });

  const data = rpcError?.data;
  const details =
    data && typeof data === "object" ? (data as { details?: unknown }).details : undefined;
  // qw-http-401.ndjson: -32603 "Internal error" with data.details "401 Incorrect API key ...".
  if (rpcCode === -32603 && typeof details === "string" && details.startsWith("401")) {
    return done("auth_required", `${rpcMsg || "Internal error"}: ${details}`);
  }
  // qw-s3a-429-set0.ndjson: the rate limit surfaces as JSON-RPC code 429.
  if (rpcCode === 429) return done("quota_exhausted", rpcMsg || "Quota exhausted.");

  // An RPC error carries its own class; stderr is a second pipe that can lag behind it, so it counts only for a
  // transport failure (no RPC error), which is read after close.
  const text = rpcError ? rpcMsg : stderrSlice;
  if (text) {
    if (isAuthRequired(text)) {
      return done("auth_required", rpcMsg || "qwen is not authenticated.");
    }
    if (RE_QUOTA_EXHAUSTED.test(text)) {
      return done("quota_exhausted", rpcMsg || "Quota exhausted.");
    }
  }

  // 3. Narrow -32602 and -32002 / not-found
  if (rpcCode === -32602 && (phase === "session_setup" || phase === "session_load")) {
    return done("invalid_request", rpcMsg || "Invalid session parameter.");
  }

  if (
    phase === "session_load" &&
    (rpcCode === -32002 || RE_NOT_FOUND.test(rpcMsg))
  ) {
    return done("invalid_request", rpcMsg || "Session not found.", true);
  }

  const base = rpcMsg || `ACP error during ${phase}.`;
  if (rpcError) {
    return done("protocol_error", typeof details === "string" ? `${base}: ${details}` : base);
  }
  const tail = stderrSlice.trim();
  return done("protocol_error", tail ? `${base} (stderr: ${tail})` : base);
}
