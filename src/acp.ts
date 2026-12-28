import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  allowExec,
  authMethod,
  buildTurn1Prompt,
  classifyError,
  ERROR_HINTS,
  hasApiKey,
  isAuthRequired,
  isInsideDir,
  MODE_ID,
  parseAcpCmd,
  parseCancelGraceMs,
  permissionDecision,
  redactSecrets,
  toolFailure,
  turnReport,
  checkJsonReply,
  finalMessageText,
  resolveModel,
  resolveThoughtLevel,
  sessionMode,
  validateRequest,
  appendOutputContract,
  appendSkillContract,
  readSetting,
  findSkill,
  resolveSkills,
  folderTrustOn,
  type Skill,
  type QwenRunError,
  type QwenRunSuccess,
  type ErrorCode,
  type LiveModel,
  type PermissionOption,
  type PermissionOutcome,
  type RpcErrorShape,
  type SessionMode,
  type ThoughtMode,
  type TaskType,
  type ToolCallSummary,
  type TurnReport,
  type ValidatedRequest,
} from "./routing.js";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_TOOL_CALLS = 1000;
const CLOSING_WAIT_MS = 3000;
const SHUTTING_DOWN = "Server is shutting down.";
const AUTH_PENDING = Symbol("auth_pending");

// The plugin sets the variable; the fallback is the file next to dist/.
const systemSettingsPath = (): string =>
  process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH ?? path.join(__dirname, "..", "qwen-settings.json");

export async function raceAbort<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    // The handler comes first: a pre-aborted signal must still consume a later rejection of the promise.
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

// True when every location of a permission request lies inside cwd once symlinks resolve: realpath of the
// nearest existing ancestor plus the missing tail. No locations, a bad path or any error gives false (fail closed).
export function editInsideCwd(locations: unknown, cwd: string): boolean {
  if (!Array.isArray(locations) || locations.length === 0) return false;
  try {
    const root = fs.realpathSync(cwd);
    return locations.every((loc: { path?: unknown } | null) => {
      // Qwen sends absolute paths (fixtures). A dot-dot after a symlink resolves in the kernel, not lexically.
      if (typeof loc?.path !== "string" || !path.isAbsolute(loc.path)) return false;
      if (loc.path.split(/[\\/]/).includes("..")) return false;
      let existing = path.resolve(loc.path);
      const tail: string[] = [];
      for (;;) {
        try {
          existing = fs.realpathSync(existing);
          break;
        } catch {
          // A dangling link or a loop exists but does not resolve: a write through it can land anywhere.
          if (fs.lstatSync(existing, { throwIfNoEntry: false })) return false;
          const up = path.dirname(existing);
          if (up === existing) return false;
          tail.unshift(path.basename(existing));
          existing = up;
        }
      }
      return isInsideDir(root, path.join(existing, ...tail));
    });
  } catch {
    return false;
  }
}

export interface ProgressInfo {
  message: string;
  isToolTransition: boolean;
}

export type AcpRunResult =
  | { ok: true; data: QwenRunSuccess }
  | { ok: false; error: QwenRunError };

interface SessionRecord {
  cwd: string;
  taskType: TaskType | null;
  mode: SessionMode;
  model: string;
  thoughtLevel: string | null;
  supportedThoughtLevels: readonly string[] | null;
  conn: ChildConn | null;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

interface ActiveTurnState {
  sessionId: string;
  cwd: string;
  cancelling: boolean;
  overflowed: boolean;
  responseChunks: { messageId?: string; text: string }[];
  responseBytes: number;
  toolCallsMap: Map<string, ToolCallSummary>;
  toolErrorsMap: Map<string, { tool: string; error: string }>;
  toolNames: Map<string, string>;
  refused: Set<string>;
  toolCallsCount: number;
  usage: Record<string, unknown> | null;
  // Index in responseChunks where the text after the last tool_call starts: the final message (Qwen chunks have no messageId).
  finalFrom: number;
  // subagents: this turn may start subagents (read-write with folder trust on).
  policy: { sessionMode: SessionMode; allowExec: boolean; denyExec: boolean; subagents: boolean };
  onProgress?: (info: ProgressInfo) => void;
  onOverflow: () => void;
}

interface ParsedConfigInfo {
  liveModels: LiveModel[];
  currentModel: string | null;
  supportedThoughtLevels: readonly string[] | null;
  currentThoughtLevel: string | null;
  currentMode: string | null;
}

type LiveConfig = Pick<
  ParsedConfigInfo,
  "currentModel" | "currentThoughtLevel" | "supportedThoughtLevels"
>;

class RpcError extends Error {
  readonly code?: number;
  readonly data?: unknown;
  constructor(code: number | undefined, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

// initialize answered with a protocol version other than 1; run maps it to protocol_error.
class ProtocolVersionError extends Error {
  constructor(version: unknown) {
    super(`qwen reported ACP protocol version ${String(version)}; expected 1`);
  }
}

class ChildConn {
  readonly child: ChildProcessWithoutNullStreams;
  readonly cmdKey: string;
  readonly pid: number | undefined;
  readonly readyPromise: Promise<void>;
  readonly closedPromise: Promise<void>;
  activeCount = 0;
  retired = false;
  closing = false;
  liveModels: LiveModel[] = [];
  // initialize.authMethods[0].id: the method authenticate names.
  authMethodId: string | null = null;
  authPromise: Promise<unknown> | undefined;

  private nextRpcId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  readonly activeTurns = new Map<string, ActiveTurnState>();
  readonly replayingSessions = new Set<string>();
  private readonly onProtocolFatal: (conn: ChildConn, reason: string) => void;
  private readonly onUnexpectedExit: (conn: ChildConn) => void;

  private lineChunks: Buffer[] = [];
  private lineBytes = 0;
  private stderrChunks: Buffer[] = [];
  private stderrRingBytes = 0;
  private stderrTotalBytes = 0;
  private killTimer: NodeJS.Timeout | null = null;
  private resolveClosed!: () => void;
  private closedSettled = false;

  constructor(
    cmd: string[],
    onProtocolFatal: (conn: ChildConn, reason: string) => void,
    onUnexpectedExit: (conn: ChildConn) => void,
  ) {
    this.cmdKey = JSON.stringify(cmd);
    this.onProtocolFatal = onProtocolFatal;
    this.onUnexpectedExit = onUnexpectedExit;

    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = () => {
        if (!this.closedSettled) {
          this.closedSettled = true;
          resolve();
        }
      };
    });

    const [exe, ...args] = cmd;
    this.child = spawn(exe!, args, {
      // Child tooling expands ${CLAUDE_PLUGIN_ROOT} in other plugins' hooks; ours would break them.
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE_PLUGIN_")),
        ),
        // maxRetries 0: a 429 surfaces as JSON-RPC code 429 instead of a retry for ever (qw-s3a-429-sysenv.ndjson).
        QWEN_CODE_SYSTEM_SETTINGS_PATH: systemSettingsPath(),
        // An empty list, always: a folder that the user trusts would let subagents edit without asking.
        QWEN_CODE_TRUSTED_FOLDERS_PATH: path.join(__dirname, "..", "qwen-trusted-folders.json"),
        // A server that this child starts, directly or through another agent, hides its tool.
        QWEN_SUBAGENT_DEPTH: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.pid = this.child.pid;

    // Prevent unhandled EPIPE on stdin if child exits mid-write
    this.child.stdin.on("error", () => {});

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.appendStderr(chunk);
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(chunk);
    });

    let spawned = false;

    this.child.once("exit", () => {
      this.closing = true;
      this.onUnexpectedExit(this);
      this.rejectAllPending(new Error("ACP child exited unexpectedly."));
    });

    this.child.once("close", () => {
      this.closing = true;
      if (this.killTimer) {
        clearTimeout(this.killTimer);
        this.killTimer = null;
      }
      this.resolveClosed();
      this.rejectAllPending(new Error("ACP child closed."));
    });

    this.readyPromise = new Promise<void>((resolve, reject) => {
      const onPreSpawnError = (err: NodeJS.ErrnoException) => {
        this.closing = true;
        this.onUnexpectedExit(this);
        if (!spawned) {
          this.resolveClosed();
        }
        reject(err);
      };

      this.child.once("error", onPreSpawnError);

      this.child.once("spawn", () => {
        spawned = true;
        this.child.off("error", onPreSpawnError);
        this.child.on("error", (err) => {
          this.closing = true;
          this.onUnexpectedExit(this);
          this.rejectAllPending(err);
        });

        this.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "qwen-subagent", version: pkg.version },
        })
          .then((init) => {
            const res = init as { protocolVersion?: unknown; authMethods?: Array<{ id?: unknown }> } | null;
            if (res?.protocolVersion !== 1) return reject(new ProtocolVersionError(res?.protocolVersion));
            const id = res.authMethods?.[0]?.id;
            if (typeof id === "string") this.authMethodId = id;
            resolve();
          })
          .catch(reject);
      });
    });

    // Prevent unhandled rejection when caller aborts before awaiting
    this.readyPromise.catch(() => {});
  }

  getStderrOffset(): number {
    return this.stderrTotalBytes;
  }

  getStderrSince(offset: number): string {
    const all = Buffer.concat(this.stderrChunks);
    const ringStart = this.stderrTotalBytes - all.length;
    const sliceStart = Math.max(0, offset - ringStart);
    return all.subarray(sliceStart).toString("utf8");
  }

  private appendStderr(chunk: Buffer): void {
    this.stderrTotalBytes += chunk.length;
    if (chunk.length >= MAX_STDERR_BYTES) {
      this.stderrChunks = [chunk.subarray(chunk.length - MAX_STDERR_BYTES)];
      this.stderrRingBytes = MAX_STDERR_BYTES;
      return;
    }
    this.stderrChunks.push(chunk);
    this.stderrRingBytes += chunk.length;
    while (this.stderrRingBytes > MAX_STDERR_BYTES && this.stderrChunks.length > 0) {
      const excess = this.stderrRingBytes - MAX_STDERR_BYTES;
      const head = this.stderrChunks[0]!;
      if (head.length <= excess) {
        this.stderrChunks.shift();
        this.stderrRingBytes -= head.length;
      } else {
        this.stderrChunks[0] = head.subarray(excess);
        this.stderrRingBytes -= excess;
      }
    }
  }

  private handleStdoutChunk(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start);
      const slice = chunk.subarray(start, nlIdx === -1 ? chunk.length : nlIdx);
      this.lineBytes += slice.length;
      if (this.lineBytes > MAX_LINE_BYTES) {
        this.lineChunks = [];
        this.lineBytes = 0;
        this.onProtocolFatal(this, "ACP stdout line exceeded 4 MiB limit.");
        return;
      }
      this.lineChunks.push(slice);
      if (nlIdx === -1) break;
      const lineBuf = Buffer.concat(this.lineChunks);
      this.lineChunks = [];
      this.lineBytes = 0;
      start = nlIdx + 1;

      const lineStr = lineBuf.toString("utf8").trim();
      if (lineStr.length === 0) continue;

      let msg: unknown;
      try {
        msg = JSON.parse(lineStr);
      } catch {
        // A value that is not an object (null, 42, [], "x") gets the same answer as a line that does not parse.
      }
      if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
        this.onProtocolFatal(this, "Malformed JSON line from ACP child.");
        return;
      }
      this.handleInboundMessage(msg as Record<string, unknown>);
    }
  }

  private handleInboundMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // Inbound response to our request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as RpcErrorShape;
        pending.reject(
          new RpcError(
            typeof errObj.code === "number" ? errObj.code : undefined,
            typeof errObj.message === "string"
              ? errObj.message
              : "ACP JSON-RPC error",
            errObj.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Inbound request from ACP child
    if (hasId && hasMethod) {
      if (msg.method === "session/request_permission") {
        const outcome = this.resolvePermission(msg.params);
        this.writeJson({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
      } else {
        this.writeJson({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        });
      }
      return;
    }

    // Inbound notification (_qwencode/end_turn and the like need no reply)
    if (hasMethod && msg.method === "session/update") {
      this.handleSessionUpdate(msg.params);
    }
  }

  private handleSessionUpdate(params: unknown): void {
    if (!params || typeof params !== "object") return;
    const p = params as Record<string, unknown>;
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : "";
    if (!sessionId || this.replayingSessions.has(sessionId)) return;

    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.cancelling || turn.overflowed) return;

    const update = p.update as Record<string, unknown> | undefined;
    if (!update || typeof update !== "object") return;

    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      // The usage rides on a trailing chunk with empty text (qw-prompt-text.ndjson).
      const usage = (update._meta as { usage?: unknown } | null | undefined)?.usage;
      if (usage && typeof usage === "object") turn.usage = usage as Record<string, unknown>;
      const content = update.content as Record<string, unknown> | undefined;
      const text = typeof content?.text === "string" ? content.text : "";
      if (text.length > 0) {
        const nextBytes = turn.responseBytes + Buffer.byteLength(text, "utf8");
        if (nextBytes > MAX_REPLY_BYTES) {
          turn.overflowed = true;
          turn.cancelling = true;
          turn.onOverflow();
          return;
        }
        turn.responseBytes = nextBytes;
        turn.responseChunks.push(
          typeof update.messageId === "string" ? { messageId: update.messageId, text } : { text },
        );
        turn.onProgress?.({
          message: `Receiving response (${turn.responseBytes} bytes)`,
          isToolTransition: false,
        });
      }
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      if (kind === "tool_call") turn.finalFrom = turn.responseChunks.length;
      const toolCallId =
        typeof update.toolCallId === "string" ? update.toolCallId : "";
      const existing = toolCallId ? turn.toolCallsMap.get(toolCallId) : undefined;
      if (existing) {
        if (typeof update.kind === "string") existing.kind = update.kind;
        if (typeof update.title === "string") existing.title = update.title;
        if (typeof update.status === "string") existing.status = update.status;
      } else {
        const store = toolCallId !== "" && turn.toolCallsMap.size < MAX_TOOL_CALLS;
        if (store) {
          const entry: ToolCallSummary = {};
          if (typeof update.kind === "string") entry.kind = update.kind;
          if (typeof update.title === "string") entry.title = update.title;
          if (typeof update.status === "string") entry.status = update.status;
          turn.toolCallsMap.set(toolCallId, entry);
        }
        if (store || kind === "tool_call") turn.toolCallsCount += 1;
      }

      const toolName = (update._meta as { toolName?: unknown } | null | undefined)?.toolName;
      if (turn.toolCallsMap.has(toolCallId) && typeof toolName === "string") turn.toolNames.set(toolCallId, toolName);
      const failure = toolFailure(update, turn.toolNames.get(toolCallId) ?? existing?.kind);
      if (failure && toolCallId && turn.toolErrorsMap.size < MAX_TOOL_CALLS) {
        turn.toolErrorsMap.set(toolCallId, failure);
      }

      const title =
        typeof update.title === "string"
          ? update.title
          : existing?.title ?? "tool";
      const status =
        typeof update.status === "string" ? update.status : existing?.status ?? "";
      turn.onProgress?.({
        message: status ? `${title} (${status})` : title,
        isToolTransition: true,
      });
      return;
    }
  }

  // The turn of the asking session sets the policy; a request outside any turn gets the strictest one.
  private resolvePermission(params: unknown): PermissionOutcome {
    const p = (params && typeof params === "object" ? params : {}) as {
      sessionId?: unknown;
      options?: unknown;
      toolCall?: { kind?: unknown; locations?: unknown; rawInput?: { isolation?: unknown }; _meta?: { toolName?: unknown } };
    };
    const options = (Array.isArray(p.options) ? p.options : []).filter(
      (o): o is PermissionOption =>
        typeof o?.optionId === "string" && typeof o?.kind === "string",
    );
    const turn = typeof p.sessionId === "string" ? this.activeTurns.get(p.sessionId) : undefined;
    const toolName = p.toolCall?._meta?.toolName;
    const input = p.toolCall?.rawInput;
    const policy = {
      ...(turn?.policy ?? { sessionMode: "read-only" as const, allowExec: false, denyExec: true }),
      // Not with isolation: "worktree": Qwen runs `git worktree add`, and with it the repository's checkout hook.
      agentCall: turn?.policy.subagents === true && toolName === "agent" && input !== undefined && input.isolation === undefined,
      editInside: turn !== undefined && editInsideCwd(p.toolCall?.locations, turn.cwd),
    };
    const kind = typeof p.toolCall?.kind === "string" ? p.toolCall.kind : "";
    const outcome = permissionDecision(kind, options, policy);
    const allowed = outcome.outcome === "selected" && options.some((o) => o.optionId === outcome.optionId && o.kind === "allow_once");
    // Never the title: for a shell request it holds the command.
    if (!allowed) turn?.refused.add(typeof toolName === "string" ? toolName : kind || "unknown");
    return outcome;
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closing) {
      return Promise.reject(new Error("ACP child is closing."));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.writeJson({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    if (this.closing) return;
    this.writeJson({ jsonrpc: "2.0", method, params });
  }

  private writeJson(payload: Record<string, unknown>): void {
    if (!this.child.stdin.destroyed && this.child.stdin.writable) {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  kill(escalationMs: number): void {
    this.closing = true;
    const pid = this.pid;
    if (typeof pid !== "number" || pid <= 0 || this.closedSettled) {
      return;
    }

    const sendSignal = (sig: NodeJS.Signals) => {
      try {
        if (process.platform === "win32") {
          if (sig === "SIGKILL") {
            const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
            });
            killer.on("error", () => this.child.kill());
          } else {
            this.child.kill(sig);
          }
        } else {
          try {
            process.kill(-pid, sig);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
              this.child.kill(sig);
            }
          }
        }
      } catch {
        // Ignore ESRCH / already dead
      }
    };

    sendSignal("SIGTERM");
    if (this.killTimer) {
      clearTimeout(this.killTimer);
    }
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      if (!this.closedSettled) {
        sendSignal("SIGKILL");
      }
    }, escalationMs);
    this.killTimer.unref();
  }
}

function parseConfigInfo(res: unknown): ParsedConfigInfo {
  const obj = (res && typeof res === "object" ? res : {}) as Record<
    string,
    unknown
  >;
  const configOptions = Array.isArray(obj.configOptions)
    ? (obj.configOptions as Array<Record<string, unknown>>)
    : [];

  const optionValues = (option: Record<string, unknown> | undefined): string[] | null =>
    Array.isArray(option?.options)
      ? (option.options as Array<Record<string, unknown>>)
          .map((o) => o?.value)
          .filter((v): v is string => typeof v === "string")
      : null;
  const currentValue = (option: Record<string, unknown> | undefined): string | null =>
    typeof option?.currentValue === "string" ? option.currentValue : null;

  const modelOption = configOptions.find((c) => c?.id === "model");
  // models.availableModels carries baseModelId; configOptions[id=model] is the fallback.
  const listed = (obj.models as { availableModels?: unknown } | undefined)?.availableModels;
  const fromModels: LiveModel[] = (Array.isArray(listed) ? listed : []).flatMap((m: Record<string, unknown>) =>
    typeof m?.modelId === "string"
      ? [
          {
            modelId: m.modelId,
            name: typeof m.name === "string" ? m.name : m.modelId,
            ...(typeof (m._meta as { baseModelId?: unknown } | undefined)?.baseModelId === "string"
              ? { baseModelId: (m._meta as { baseModelId: string }).baseModelId }
              : {}),
          },
        ]
      : [],
  );
  const liveModels: LiveModel[] =
    fromModels.length > 0
      ? fromModels
      : (Array.isArray(modelOption?.options) ? (modelOption.options as Array<Record<string, unknown>>) : []).flatMap(
          (o) =>
            typeof o?.value === "string"
              ? [{ modelId: o.value, name: typeof o.name === "string" ? o.name : o.value }]
              : [],
        );
  const currentModel = currentValue(modelOption);

  const thoughtOption = configOptions.find((c) => c?.id === "reasoning_effort");
  const supportedThoughtLevels = optionValues(thoughtOption);
  const currentThoughtLevel = currentValue(thoughtOption);

  const currentMode = currentValue(configOptions.find((c) => c?.id === "mode"));

  return {
    liveModels,
    currentModel,
    supportedThoughtLevels:
      supportedThoughtLevels && supportedThoughtLevels.length > 0
        ? supportedThoughtLevels
        : null,
    currentThoughtLevel,
    currentMode,
  };
}

export class AcpRunner {
  private activeChild: ChildConn | null = null;
  private readonly retiringChildren = new Set<ChildConn>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly activeSessions = new Set<string>();
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  private logEvent(
    event:
      | "spawn"
      | "turn_start"
      | "turn_end"
      | "cancel"
      | "kill"
      | "shutdown"
      | "crash",
    fields: {
      session_id?: string | null;
      pid?: number | null;
      duration_ms?: number | null;
      error_code?: ErrorCode | "cancelled" | null;
    } = {},
  ): void {
    const logPath = readSetting("LOG_FILE");
    if (!logPath || logPath.trim().length === 0) return;
    const line = redactSecrets(JSON.stringify({
      ts: new Date().toISOString(),
      event,
      session_id: fields.session_id ?? null,
      pid: fields.pid ?? null,
      duration_ms: fields.duration_ms ?? null,
      error_code: fields.error_code ?? null,
    }));
    try {
      fs.appendFileSync(logPath, `${line}\n`, "utf8");
    } catch {
      // Ignore log write errors
    }
  }

  private makeError(
    error_code: ErrorCode,
    message: string,
    session_id: string | null,
    usage: Record<string, unknown> | null,
    startTime: number,
    report: TurnReport = {},
  ): AcpRunResult {
    return {
      ok: false,
      error: {
        error_code,
        message: redactSecrets(message),
        hint: ERROR_HINTS[error_code],
        session_id,
        usage,
        duration_ms: Date.now() - startTime,
        ...report,
      },
    };
  }

  private getSessionIdForError(sessionId: string | undefined): string | null {
    if (!sessionId) return null;
    return this.sessions.has(sessionId) ? sessionId : null;
  }

  // One live child. A child with another argv is retired for good: loaded back into it, a session would lose the
  // turns made elsewhere. A retired child finishes its running turns first.
  private retireOtherArgv(cmd: string[]): void {
    const active = this.activeChild;
    if (!active || active.cmdKey === JSON.stringify(cmd)) return;
    this.retireConn(active);
    if (active.activeCount === 0) {
      this.logEvent("kill", { pid: active.pid ?? null });
      active.kill(1000);
    }
  }

  private acquireChild(cmd: string[]): ChildConn {
    this.retireOtherArgv(cmd);
    const active = this.activeChild;
    if (active && !active.closing && !active.retired) return active;
    const conn = new ChildConn(
      cmd,
      (c) => {
        this.retireConn(c);
        this.logEvent("kill", { pid: c.pid ?? null, error_code: "protocol_error" });
        c.kill(0);
      },
      (c) => {
        if (this.activeChild === c) this.activeChild = null;
        if (!c.retired && !this.shuttingDown) {
          this.logEvent("crash", { pid: c.pid ?? null });
        }
      },
    );
    this.activeChild = conn;
    this.logEvent("spawn", { pid: conn.pid ?? null });
    conn.closedPromise.then(() => {
      this.retiringChildren.delete(conn);
      if (this.activeChild === conn) this.activeChild = null;
    });
    return conn;
  }

  private retireConn(conn: ChildConn): void {
    conn.retired = true;
    if (this.activeChild === conn) {
      this.activeChild = null;
    }
    this.retiringChildren.add(conn);
  }

  private releaseCaller(conn: ChildConn): void {
    conn.activeCount = Math.max(0, conn.activeCount - 1);
    if (conn.retired && conn.activeCount === 0 && !conn.closing) {
      this.logEvent("kill", { pid: conn.pid ?? null });
      conn.kill(0);
    }
  }

  private async applySessionConfig(
    conn: ChildConn,
    sessionId: string,
    live: LiveConfig,
    target: {
      model: string | undefined;
      mode: SessionMode;
      reapply: boolean;
      thoughtMode: ThoughtMode;
      requestedThoughtLevel: ValidatedRequest["thoughtLevel"];
      taskType: TaskType | null;
    },
    raceWithAbort: <T>(p: Promise<T>) => Promise<T>,
    cachedRecord?: SessionRecord,
  ): Promise<
    | {
        ok: true;
        model: string;
        thoughtLevel: string | null;
        supportedThoughtLevels: readonly string[] | null;
        warning?: string;
      }
    | {
        ok: false;
        error_code: "invalid_request" | "model_not_found" | "protocol_error";
        message: string;
      }
  > {
    let liveCurrentThought = live.currentThoughtLevel;
    let supportedThoughtLevels = live.supportedThoughtLevels;
    let modelSwitched = false;
    let model = live.currentModel;

    // The mode is set on every turn: the agent may have changed it (current_mode_update) since the last one.
    // The reply is read back, and a failed call fails closed: no prompt runs in a mode the agent did not apply.
    const wantMode = MODE_ID[target.mode];
    let modeRes: unknown;
    try {
      modeRes = await raceWithAbort(
        conn.request("session/set_config_option", { sessionId, configId: "mode", value: wantMode }),
      );
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      return {
        ok: false,
        error_code: "protocol_error",
        message: `qwen could not set mode "${wantMode}": ${err.message}`,
      };
    }
    const appliedMode = parseConfigInfo(modeRes).currentMode;
    if (appliedMode !== wantMode) {
      return {
        ok: false,
        error_code: "protocol_error",
        message: `qwen did not apply mode "${wantMode}" (current: "${appliedMode ?? "none"}").`,
      };
    }

    // No requested model leaves the session model untouched.
    if (target.model !== undefined && (target.reapply || target.model !== live.currentModel)) {
      let setModelRes: unknown;
      try {
        setModelRes = await raceWithAbort(
          conn.request("session/set_config_option", {
            sessionId,
            configId: "model",
            value: target.model,
          }),
        );
      } catch (err) {
        if (err instanceof RpcError && err.code === -32602) {
          return {
            ok: false,
            error_code: "model_not_found",
            message: `Model "${target.model}" was rejected by qwen. Live models: ${conn.liveModels.map((m) => m.modelId).join(", ")}.`,
          };
        }
        throw err;
      }
      modelSwitched = true;
      const updated = parseConfigInfo(setModelRes);
      supportedThoughtLevels = updated.supportedThoughtLevels;
      liveCurrentThought = updated.currentThoughtLevel;
      model = updated.currentModel;
    }

    const thoughtRes = resolveThoughtLevel({
      mode: target.thoughtMode,
      requestedThoughtLevel: target.requestedThoughtLevel,
      taskType: target.taskType,
      sessionThoughtLevel: cachedRecord?.thoughtLevel ?? null,
      liveCurrentThoughtLevel: liveCurrentThought,
      supportedThoughtLevels,
    });
    if (!thoughtRes.ok) {
      if (modelSwitched && cachedRecord) cachedRecord.conn = null;
      return thoughtRes;
    }

    const targetThoughtLevel = thoughtRes.thoughtLevel;
    if (
      targetThoughtLevel !== null &&
      (target.reapply || targetThoughtLevel !== liveCurrentThought)
    ) {
      try {
        const setThoughtRes = await raceWithAbort(
          conn.request("session/set_config_option", {
            sessionId,
            configId: "reasoning_effort",
            value: targetThoughtLevel,
          }),
        );
        const updated = parseConfigInfo(setThoughtRes);
        if (updated.supportedThoughtLevels) {
          supportedThoughtLevels = updated.supportedThoughtLevels;
        }
      } catch (err) {
        if (modelSwitched && cachedRecord) cachedRecord.conn = null;
        throw err;
      }
    }

    return {
      ok: true,
      model: model ?? target.model ?? "unknown",
      thoughtLevel: targetThoughtLevel,
      supportedThoughtLevels,
      ...(thoughtRes.warning ? { warning: thoughtRes.warning } : {}),
    };
  }

  async run(
    rawInput: unknown,
    opts: {
      signal?: AbortSignal;
      onProgress?: (info: ProgressInfo) => void;
    } = {},
  ): Promise<AcpRunResult> {
    const startTime = Date.now();

    if (this.shuttingDown) {
      return this.makeError(
        "protocol_error",
        SHUTTING_DOWN,
        null,
        null,
        startTime,
      );
    }

    const validated = validateRequest(rawInput);
    if (!validated.ok) {
      return { ok: false, error: { ...validated.error, duration_ms: Date.now() - startTime } };
    }
    const req: ValidatedRequest = validated.value;

    const fail = (code: ErrorCode, message: string) =>
      this.makeError(code, message, this.getSessionIdForError(req.sessionId), null, startTime);

    const cached = req.sessionId ? this.sessions.get(req.sessionId) : undefined;
    const mode = sessionMode({
      readOnly: req.readOnly,
      taskTypeExplicit: req.taskTypeExplicit,
      storedMode: cached?.mode ?? null,
      coldLoad: req.sessionId !== undefined && !cached,
    });
    const subagents = mode === "read-write" && folderTrustOn(systemSettingsPath());
    const cmdParsed = parseAcpCmd(readSetting("ACP_CMD"), subagents);
    if (!cmdParsed.ok) return fail("protocol_error", cmdParsed.message);

    if (cached && req.cwdExplicit !== undefined && req.cwdExplicit !== cached.cwd) {
      return this.makeError(
        "invalid_request",
        `cwd "${req.cwdExplicit}" does not match cached session cwd "${cached.cwd}".`,
        req.sessionId!,
        null,
        startTime,
      );
    }

    // Some hosts start the server in its plugin directory, which is never the project.
    if (!cached && req.cwdExplicit === undefined && process.cwd() === path.resolve(__dirname, "..")) {
      return fail(
        "invalid_request",
        "No cwd was given, and this server runs in its own plugin directory. Pass cwd with the absolute path of the project.",
      );
    }

    const effectiveTaskType: TaskType | null = req.sessionId
      ? req.taskTypeExplicit ?? cached?.taskType ?? null
      : req.effectiveTaskTypeDefault;
    const skillCwd = cached?.cwd ?? req.cwdNormalized;
    const skills: Skill[] = [];
    const missing: string[] = [];
    for (const name of resolveSkills(req.skills, readSetting("REVIEW_SKILL"), effectiveTaskType)) {
      const found = findSkill(name, skillCwd);
      if (!found) missing.push(`"${name}"`);
      else if (!skills.some(({ dir }) => dir === found.dir)) skills.push(found);
    }
    if (missing.length) {
      return fail(
        "invalid_request",
        `SKILL_NOT_FOUND: no skill ${missing.join(", ")} in .qwen/skills or .agents/skills, in ${skillCwd} or the home directory.`,
      );
    }

    if (req.sessionId) {
      if (this.activeSessions.has(req.sessionId)) {
        return this.makeError(
          "session_busy",
          `Session ${req.sessionId} is currently running another turn.`,
          req.sessionId,
          null,
          startTime,
        );
      }
      this.activeSessions.add(req.sessionId);
    }

    const timeoutController = new AbortController();
    const overflowController = new AbortController();
    let timedOut = false;
    let replyOverflowed = false;
    const timeoutTimer =
      req.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            timeoutController.abort();
          }, req.timeoutMs)
        : null;
    if (timeoutTimer) timeoutTimer.unref();

    const signals = [timeoutController.signal, overflowController.signal];
    if (opts.signal) signals.push(opts.signal);
    const combinedSignal = AbortSignal.any(signals);

    const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => raceAbort(combinedSignal, promise);

    let claimedSessionId = req.sessionId;
    let keepSessionLockedUntilOrphanSettles = false;
    let conn: ChildConn | null = null;
    let callerRegistered = false;
    let waitingOnPreReadyAbort = false;
    let stderrOffset = 0;
    const reportOf = (turn: ActiveTurnState): TurnReport =>
      turnReport(
        { toolCalls: turn.toolCallsMap.values(), toolErrors: turn.toolErrorsMap.values(), refused: turn.refused },
        req.verbose,
      );
    let turnState: ActiveTurnState | null = null;
    let promptInFlight = false;
    let currentPhase: "session_setup" | "session_load" | "prompt" = "session_setup";
    let activePromptPromise: Promise<unknown> | null = null;

    // A call that fails after the session setup begins but before the prompt logs turn_end and no turn_start.
    const logTurnEnd = (sessionId: string | null, errorCode: ErrorCode | "cancelled") =>
      this.logEvent("turn_end", {
        session_id: sessionId,
        pid: conn?.pid ?? null,
        duration_ms: Date.now() - startTime,
        error_code: errorCode,
      });

    const cleanupClaimedSession = () => {
      if (claimedSessionId && !keepSessionLockedUntilOrphanSettles) {
        this.activeSessions.delete(claimedSessionId);
      }
    };

    try {
      // Before the wait below, so that it also covers a child that this call retires.
      this.retireOtherArgv(cmdParsed.cmd);
      // Wait for closing prior connection before session/load
      if (cached?.conn && cached.conn.closing) {
        waitingOnPreReadyAbort = true;
        const closed = await raceWithAbort(
          Promise.race([
            cached.conn.closedPromise.then(() => true),
            new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), CLOSING_WAIT_MS);
              t.unref();
            }),
          ]),
        );
        waitingOnPreReadyAbort = false;
        if (!closed) return fail("protocol_error", "Previous ACP child did not close in time.");
      }

      if (this.shuttingDown) return fail("protocol_error", SHUTTING_DOWN);

      conn = this.acquireChild(cmdParsed.cmd);
      conn.activeCount += 1;
      callerRegistered = true;
      stderrOffset = conn.getStderrOffset();

      waitingOnPreReadyAbort = true;
      try {
        await raceWithAbort(conn.readyPromise);
      } catch (err) {
        if (combinedSignal.aborted && err === combinedSignal.reason) throw err;
        const spawnErr = err as NodeJS.ErrnoException;
        if (spawnErr.code === "ENOENT") {
          return fail("qwen_missing", `Could not spawn "${cmdParsed.cmd[0]}": ENOENT.`);
        }
        if (conn.closing) {
          await conn.closedPromise;
        } else {
          this.retireConn(conn);
        }
        if (err instanceof ProtocolVersionError) return fail("protocol_error", err.message);
        const classified = classifyError(
          err instanceof RpcError ? { code: err.code, message: err.message, data: err.data } : null,
          conn.getStderrSince(stderrOffset),
          "initialize",
        );
        return fail(classified.error_code, classified.message);
      }
      waitingOnPreReadyAbort = false;

      // Check shutdown again after awaiting ready
      if (this.shuttingDown) {
        if (conn.activeCount <= 1) {
          this.retireConn(conn);
        }
        return fail("protocol_error", SHUTTING_DOWN);
      }

      const liveConn = conn;
      // Wraps the setup calls (session/new, session/load), never session/prompt. "Authentication
      // required" means no usable login: with OPENAI_API_KEY set, authenticate once per child
      // (with the method id initialize advertised) and repeat the call once. A call that started before
      // an authenticate finished acts; one that started after it finished fails for real. Overlapping
      // calls share the child's one authenticate.
      const withAuth = async <T>(call: () => Promise<T>): Promise<T> => {
        const prior = liveConn.authPromise;
        // race() picks the first settled entry in order: a settled prior wins, a pending one loses.
        const authDone =
          prior !== undefined &&
          (await Promise.race([prior, AUTH_PENDING]).catch(() => null)) !== AUTH_PENDING;
        try {
          return await call();
        } catch (err) {
          if (
            authDone ||
            liveConn.authMethodId === null ||
            !(err instanceof RpcError) ||
            err.code !== -32000 ||
            !isAuthRequired(err.message) ||
            !hasApiKey()
          ) {
            throw err;
          }
          liveConn.authPromise ??= liveConn.request("authenticate", { methodId: liveConn.authMethodId });
          await raceWithAbort(liveConn.authPromise);
          return call();
        }
      };

      let sessionId: string;
      let live: LiveConfig;
      let modelPick: { requested?: string; direct?: string };
      let thoughtMode: ThoughtMode;
      let errSid: string | null;
      let reapply = false;
      let turnPrompt = req.prompt;

      if (!req.sessionId) {
        // Turn 1: session/new
        turnPrompt = buildTurn1Prompt(req.prompt, req.effectiveTaskTypeDefault);

        const newRes = await raceWithAbort(
          withAuth(() =>
            liveConn.request("session/new", { cwd: req.cwdNormalized, mcpServers: [] }),
          ),
        );
        const newObj = (newRes && typeof newRes === "object" ? newRes : {}) as Record<
          string,
          unknown
        >;
        if (typeof newObj.sessionId !== "string" || newObj.sessionId.length === 0) {
          logTurnEnd(null, "protocol_error");
          return this.makeError(
            "protocol_error",
            "session/new did not return a valid sessionId.",
            null,
            null,
            startTime,
          );
        }
        sessionId = newObj.sessionId;
        claimedSessionId = sessionId;
        this.activeSessions.add(sessionId);

        const info = parseConfigInfo(newRes);
        conn.liveModels = info.liveModels;
        live = info;
        modelPick = { requested: req.model };
        thoughtMode = "turn1";
        errSid = null;
      } else if (cached && cached.conn === conn) {
        // Warm cached follow-up
        sessionId = req.sessionId;

        live = {
          currentModel: cached.model,
          currentThoughtLevel: cached.thoughtLevel,
          supportedThoughtLevels: cached.supportedThoughtLevels,
        };
        modelPick =
          req.model !== undefined ? { requested: req.model } : { direct: cached.model };
        thoughtMode = "cached_followup";
        errSid = sessionId;
      } else {
        // Crash recovery or cold uncached session/load
        sessionId = req.sessionId;
        const loadCwd = cached?.cwd ?? req.cwdNormalized;

        conn.replayingSessions.add(sessionId);
        let loadRes: unknown;
        currentPhase = "session_load";
        try {
          loadRes = await raceWithAbort(
            withAuth(() =>
              liveConn.request("session/load", {
                sessionId,
                cwd: loadCwd,
                mcpServers: [],
              }),
            ),
          );
        } finally {
          conn.replayingSessions.delete(sessionId);
        }
        currentPhase = "session_setup";

        const info = parseConfigInfo(loadRes);
        conn.liveModels = info.liveModels;

        errSid = this.getSessionIdForError(sessionId);
        // session/load resets model, effort and mode: apply all three again.
        modelPick = { requested: req.model ?? cached?.model };
        reapply = true;
        live = info;
        thoughtMode = cached ? "cached_followup" : "cold_load";
      }

      const modelRes =
        modelPick.direct !== undefined
          ? { ok: true as const, model: modelPick.direct }
          : resolveModel(modelPick.requested, conn.liveModels);
      if (!modelRes.ok) {
        logTurnEnd(errSid, modelRes.error_code);
        return this.makeError(modelRes.error_code, modelRes.message, errSid, null, startTime);
      }
      const targetModel = modelRes.model;

      const cfgRes = await this.applySessionConfig(
        conn,
        sessionId,
        live,
        {
          model: targetModel,
          mode,
          reapply,
          thoughtMode,
          requestedThoughtLevel: req.thoughtLevel,
          taskType: effectiveTaskType,
        },
        raceWithAbort,
        cached,
      );
      if (!cfgRes.ok) {
        logTurnEnd(errSid, cfgRes.error_code);
        return this.makeError(cfgRes.error_code, cfgRes.message, errSid, null, startTime);
      }
      const targetThoughtLevel = cfgRes.thoughtLevel;
      const supportedThoughtLevels = cfgRes.supportedThoughtLevels;

      this.sessions.set(sessionId, {
        cwd: cached?.cwd ?? req.cwdNormalized,
        taskType: effectiveTaskType,
        mode,
        model: cfgRes.model,
        thoughtLevel: targetThoughtLevel,
        supportedThoughtLevels,
        conn,
      });

      turnState = {
        sessionId,
        cwd: cached?.cwd ?? req.cwdNormalized,
        cancelling: false,
        overflowed: false,
        responseChunks: [],
        responseBytes: 0,
        toolCallsMap: new Map(),
        toolErrorsMap: new Map(),
        toolNames: new Map(),
        refused: new Set(),
        toolCallsCount: 0,
        usage: null,
        finalFrom: 0,
        policy: { sessionMode: mode, allowExec: allowExec(), denyExec: req.denyExec, subagents },
        onProgress: opts.onProgress,
        onOverflow: () => {
          replyOverflowed = true;
          overflowController.abort();
        },
      };
      conn.activeTurns.set(sessionId, turnState);

      this.logEvent("turn_start", {
        session_id: sessionId,
        pid: conn.pid ?? null,
        duration_ms: null,
        error_code: null,
      });

      promptInFlight = true;
      currentPhase = "prompt";
      activePromptPromise = liveConn.request("session/prompt", {
        sessionId,
        prompt: [
          {
            type: "text",
            text: appendOutputContract(
              skills.reduce(appendSkillContract, turnPrompt),
              req.digest,
              req.json?.schema,
            ),
          },
        ],
      });

      const promptRes = await raceWithAbort(activePromptPromise);
      promptInFlight = false;
      const promptObj = (
        promptRes && typeof promptRes === "object" ? promptRes : {}
      ) as Record<string, unknown>;
      const stopReason =
        typeof promptObj.stopReason === "string"
          ? promptObj.stopReason
          : "end_turn";
      const usage = turnState.usage;

      const response = turnState.responseChunks.map((c) => c.text).join("");
      const report = reportOf(turnState);
      const check = req.json ? checkJsonReply(finalMessageText(turnState.responseChunks.slice(turnState.finalFrom)), req.json.validate) : null;
      const duration_ms = Date.now() - startTime;

      this.logEvent("turn_end", {
        session_id: sessionId,
        pid: conn.pid ?? null,
        duration_ms,
        error_code: check && !check.ok ? "schema_mismatch" : null,
      });

      if (check && !check.ok) {
        return this.makeError("schema_mismatch", check.message, sessionId, usage, startTime, report);
      }
      const data: QwenRunSuccess = {
        session_id: sessionId,
        model: cfgRes.model,
        thought_level: targetThoughtLevel,
        auth_method: authMethod(),
        response,
        tool_calls_count: turnState.toolCallsCount,
        ...report,
        usage,
        duration_ms,
        stop_reason: stopReason,
      };
      if (cfgRes.warning) data.warnings = [cfgRes.warning, ...(report.warnings ?? [])];
      if (check) data.structured_output = check.value;
      return { ok: true, data };
    } catch (err) {
      const sid = claimedSessionId ? this.getSessionIdForError(claimedSessionId) : null;

      if (combinedSignal.aborted && err === combinedSignal.reason) {
        const cancelCode: ErrorCode | "cancelled" = replyOverflowed
          ? "protocol_error"
          : timedOut
            ? "timeout"
            : "cancelled";

        if (conn && turnState && promptInFlight) {
          turnState.cancelling = true;
          conn.notify("session/cancel", { sessionId: turnState.sessionId });
          this.logEvent("cancel", {
            session_id: turnState.sessionId,
            pid: conn.pid ?? null,
            duration_ms: Date.now() - startTime,
            error_code: cancelCode,
          });

          const graceMs = parseCancelGraceMs(readSetting("CANCEL_GRACE_MS"));
          const settled = await Promise.race([
            conn.closedPromise.then(() => true),
            activePromptPromise
              ? activePromptPromise.then(
                  () => true,
                  () => true,
                )
              : Promise.resolve(true),
            new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), graceMs);
              t.unref();
            }),
          ]);

          if (!settled && !conn.closing) {
            this.retireConn(conn);
            if (conn.activeCount <= 1) {
              this.logEvent("kill", { pid: conn.pid ?? null });
              conn.kill(0);
            } else if (claimedSessionId && activePromptPromise) {
              keepSessionLockedUntilOrphanSettles = true;
              const lockedSid = claimedSessionId;
              const lockedConn = conn;
              Promise.race([
                activePromptPromise.then(
                  () => {},
                  () => {},
                ),
                lockedConn.closedPromise,
              ]).then(() => {
                this.activeSessions.delete(lockedSid);
              });
            }
          }
        } else if (conn && waitingOnPreReadyAbort) {
          // Waiting on closing child or shared startup handshake: only kill if no other waiters
          if (conn.activeCount <= 1) {
            this.retireConn(conn);
          }
        } else if (conn && !promptInFlight) {
          // Pre-prompt abort during session/load or set_config_option: releaseCaller kills the last caller's child.
          this.retireConn(conn);
        }

        // An abort in the closing-wait or during initialize: the session setup never began, so no turn event.
        if (conn && !waitingOnPreReadyAbort) logTurnEnd(claimedSessionId ?? null, cancelCode);

        const failed = this.makeError(
          timedOut && !replyOverflowed ? "timeout" : "protocol_error",
          replyOverflowed
            ? "ACP response exceeded 4 MiB limit."
            : timedOut
              ? `qwen_run timed out after ${req.timeoutMs} ms.`
              : "qwen_run was cancelled by the client.",
          sid,
          null,
          startTime,
          turnState ? reportOf(turnState) : {},
        );
        const partialText = turnState?.responseChunks.map((c) => c.text).join("") ?? "";
        if (timedOut && !replyOverflowed && partialText && !failed.ok) {
          failed.error.partial_response = partialText;
        }
        return failed;
      }

      if (conn && conn.closing) {
        await conn.closedPromise;
      }
      // classifyError decides whether the stderr tail counts: it ignores it for an RPC error.
      const classified = classifyError(
        err instanceof RpcError ? { code: err.code, message: err.message, data: err.data } : null,
        conn ? conn.getStderrSince(stderrOffset) : "",
        currentPhase,
      );

      if (classified.evictSession && claimedSessionId) {
        this.sessions.delete(claimedSessionId);
      }
      // The next call starts a fresh child, which reads the login again. A 401 at the prompt keeps the child:
      // it holds the session, and a new child (same environment) would fail the same way.
      if (conn && classified.error_code === "auth_required" && currentPhase !== "prompt") {
        this.retireConn(conn);
      }

      const finalSid = classified.evictSession ? null : sid;
      logTurnEnd(finalSid, classified.error_code);

      return this.makeError(
        classified.error_code,
        classified.message,
        finalSid,
        null,
        startTime,
        turnState ? reportOf(turnState) : {},
      );
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (conn && turnState) {
        conn.activeTurns.delete(turnState.sessionId);
      }
      if (conn && callerRegistered) {
        this.releaseCaller(conn);
      }
      cleanupClaimedSession();
    }
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;

    this.shutdownPromise = (async () => {
      const targets = new Set<ChildConn>();
      if (this.activeChild) targets.add(this.activeChild);
      for (const c of this.retiringChildren) targets.add(c);
      this.activeChild = null;

      this.logEvent("shutdown", {
        session_id: null,
        pid: null,
        duration_ms: null,
        error_code: null,
      });

      const closes: Array<Promise<void>> = [];
      for (const c of targets) {
        c.kill(1000);
        closes.push(c.closedPromise);
      }

      await Promise.race([
        Promise.all(closes),
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 1500);
          t.unref();
        }),
      ]);
    })();

    return this.shutdownPromise;
  }
}
