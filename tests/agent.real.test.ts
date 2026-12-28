// Subagents under the built server and a REAL `qwen --acp`; the model is tests/mock-openai.mjs on 127.0.0.1.
// Qwen gets a throwaway HOME. Its user files try to reopen auto-approval (folder trust off, the cwd listed as
// trusted), so the checks hold only while the plugin's own settings and trust list win.
// Skipped when `qwen` is not on PATH.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { parseToolJson, withMcpClient, withTmpDir } from "./mcp-helper.js";
// @ts-expect-error plain .mjs without types
import { startMock } from "./mock-openai.mjs";

const hasQwen = spawnSync("qwen", ["--version"], { stdio: "ignore" }).status === 0;

interface World {
  cwd: string;
  out: string;
  run: (script: string, args?: Record<string, unknown>) => Promise<Record<string, any>>;
  // True when the model was asked for this script, so a subagent with that prompt really started.
  modelAsked: (script: string) => boolean;
  lastRequest: () => string;
}

async function world(fn: (w: World) => Promise<void>, extraEnv: (root: string) => Record<string, string> = () => ({})): Promise<void> {
  await withTmpDir("qwen-agent-real-", async (dir) => {
    const root = fs.realpathSync(dir);
    const [home, cwd, out] = ["home", "work", "outside"].map((d) => path.join(root, d)) as [string, string, string];
    for (const d of [cwd, out, path.join(home, ".qwen"), path.join(home, "tmp")]) fs.mkdirSync(d, { recursive: true });
    const trusted = path.join(home, ".qwen", "trustedFolders.json");
    fs.writeFileSync(trusted, JSON.stringify({ [cwd]: "TRUST_FOLDER" }));
    fs.writeFileSync(path.join(home, ".qwen", "settings.json"), JSON.stringify({ $version: 4, security: { folderTrust: { enabled: false } } }));
    const mock = await startMock({ vars: { cwd, out } });
    try {
      const env = {
        QWEN_SUBAGENT_ACP_CMD: "",
        QWEN_SUBAGENT_ALLOW_EXEC: "",
        HOME: home,
        QWEN_HOME: path.join(home, ".qwen"),
        TMPDIR: path.join(home, "tmp"),
        XDG_CONFIG_HOME: path.join(home, ".config"),
        XDG_CACHE_HOME: path.join(home, ".cache"),
        XDG_DATA_HOME: path.join(home, ".local/share"),
        XDG_STATE_HOME: path.join(home, ".local/state"),
        OPENAI_API_KEY: "dummy",
        OPENAI_BASE_URL: mock.url,
        OPENAI_MODEL: "mock-model",
        NO_BROWSER: "1",
        QWEN_CODE_TRUSTED_FOLDERS_PATH: trusted,
        ...extraEnv(root),
      };
      await withMcpClient(env, (client: Client) =>
        fn({
          cwd,
          out,
          run: async (script, args = {}) => {
            const res = await client.callTool({ name: "qwen_run", arguments: { prompt: `[[mock:${script}]]`, cwd, ...args } }, undefined, { timeout: 120_000 });
            return parseToolJson(res) as Record<string, any>;
          },
          modelAsked: (script) => mock.requests.some((r: { name: string }) => r.name === script),
          lastRequest: () => JSON.stringify(mock.requests.filter((r: { name: string }) => r.name !== "side").at(-1)?.body.messages),
        }),
      );
    } finally {
      await mock.close();
    }
  });
}

const TEST_TIMEOUT = { timeout: 300_000 };
const exists = (dir: string, name: string) => fs.existsSync(path.join(dir, name));
// Qwen's own answer for a tool that --exclude-tools removed. A tool that is there, and only refused by the server,
// does not give it.
const ABSENT = /Matching deny rule: [\\"]*agent/;

describe("subagents through the server and a real qwen", { skip: !hasQwen ? "qwen is not on PATH" : false }, () => {
  it("read-write: a subagent starts, writes inside cwd and runs a shell command", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      await w.run("sub_write");
      assert.equal(w.modelAsked("write"), true, "the subagent started");
      assert.equal(exists(w.cwd, "mock-out.txt"), true);
      await w.run("sub_shell");
      assert.equal(exists(w.cwd, "m1"), true);
    });
  });

  it("read-only: there is no subagent", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      const body = await w.run("sub_write", { task_type: "search" });
      assert.equal(w.modelAsked("sub_write"), true, "the model tried agent");
      assert.match(w.lastRequest(), ABSENT);
      assert.equal(body.warnings, undefined, "no request reached the server");
      assert.equal(w.modelAsked("write"), false);
      assert.equal(exists(w.cwd, "mock-out.txt"), false);
    });
  });

  it("deny_exec: a subagent's shell request is refused", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      const body = await w.run("sub_shell", { deny_exec: true });
      assert.equal(w.modelAsked("shell_m1"), true, "the subagent tried the shell");
      assert.equal(exists(w.cwd, "m1"), false);
      assert.match(String(body.warnings), /run_shell_command/);
    });
  });

  it("a subagent cannot edit outside cwd", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      const body = await w.run("sub_write_out");
      assert.equal(w.modelAsked("write_out"), true, "the subagent tried the write");
      assert.equal(exists(w.out, "sub-out.txt"), false);
      assert.match(String(body.warnings), /write_file/);
    });
  });

  it("own system settings without folder trust: there is no subagent", TEST_TIMEOUT, async () => {
    await world(
      async (w) => {
        await w.run("sub_write");
        assert.equal(w.modelAsked("sub_write"), true, "the model tried agent");
        assert.match(w.lastRequest(), ABSENT);
        assert.equal(w.modelAsked("write"), false);
        assert.equal(exists(w.cwd, "mock-out.txt"), false);
      },
      (root) => {
        const file = path.join(root, "own-settings.json");
        fs.writeFileSync(file, JSON.stringify({ $version: 4 }));
        return { QWEN_CODE_SYSTEM_SETTINGS_PATH: file };
      },
    );
  });

  it("a subagent in a new git worktree is refused, so the repository's checkout hook does not run", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      const git = (...a: string[]) => execFileSync("git", ["-C", w.cwd, "-c", "user.name=t", "-c", "user.email=t", ...a], { stdio: "ignore" });
      git("init", "-q");
      git("commit", "-qm", "seed", "--allow-empty");
      fs.writeFileSync(path.join(w.cwd, ".git/hooks/post-checkout"), `#!/bin/sh\ntouch "${path.join(w.out, "hook-ran")}"\n`, { mode: 0o755 });
      await w.run("sub_worktree", { deny_exec: true });
      assert.equal(w.modelAsked("sub_worktree"), true, "the model tried agent");
      assert.equal(exists(w.out, "hook-ran"), false);
    });
  });

  // The argv differs by mode, so the follow-up runs in another child, which must load the history.
  it("a follow-up that changes the mode keeps the history and the subagent rule", TEST_TIMEOUT, async () => {
    await world(async (w) => {
      const first = await w.run("text", { task_type: "search" });
      const second = await w.run("sub_write", { session_id: first.session_id, task_type: "code" });
      assert.equal(w.modelAsked("write"), true, JSON.stringify(second));
      const third = await w.run("text", { session_id: first.session_id, task_type: "search" });
      assert.equal(third.error_code, undefined, JSON.stringify(third));
      assert.match(w.lastRequest(), /\[\[mock:sub_write\]\]/);
    });
  });
});
