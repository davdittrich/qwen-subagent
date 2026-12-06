import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

export type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// A bare ACP client for tests that talk to an agent without the MCP server: one JSON-RPC line per message.
// onRequest answers server requests (session/request_permission); the default answer is -32601.
export class AcpRpc {
  readonly child: ChildProcess;
  readonly requests: Json[] = []; // every server request seen, in order
  readonly updates: Json[] = []; // every session/update seen
  onRequest: (m: Json) => Json | undefined = () => undefined;
  private id = 0;
  private pending = new Map<number, (m: Json) => void>();

  constructor(cmd: string[], opts: { env: Record<string, string>; cwd: string }) {
    this.child = spawn(cmd[0]!, cmd.slice(1), { env: opts.env, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.resume();
    readline.createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let m: Json;
      try {
        m = JSON.parse(line) as Json;
      } catch {
        return;
      }
      if (m.id !== undefined && m.method === undefined) this.pending.get(m.id)?.(m);
      else if (m.id !== undefined) {
        this.requests.push(m);
        const result = this.onRequest(m);
        this.send(result ? { id: m.id, result } : { id: m.id, error: { code: -32601, message: "Method not found" } });
      } else if (m.method === "session/update") this.updates.push(m.params);
    });
  }

  private send(o: Json): void {
    this.child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);
  }

  call(method: string, params: Json, timeoutMs = 60_000): Promise<Json> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out after ${timeoutMs} ms`)), timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      this.send({ id, method, params });
    });
  }

  close(): void {
    this.child.kill("SIGKILL");
  }
}

export const INIT = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
};

// The reply of a client that answers every permission request with the first option of that kind.
export const answerWith =
  (kind: "allow_once" | "reject_once" | "cancelled") =>
  (m: Json): Json | undefined => {
    if (m.method !== "session/request_permission") return undefined;
    const opt = (m.params.options as Json[]).find((o) => o.kind === kind);
    return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
  };
