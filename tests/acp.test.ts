import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpRunner, editInsideCwd, raceAbort } from "../src/acp.js";

describe("raceAbort", () => {
  it("gives the raced promise a handler even when the signal is already aborted", async () => {
    const seen: unknown[] = [];
    const spy = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", spy);
    try {
      const ac = new AbortController();
      ac.abort(new Error("aborted"));
      let rejectInner!: (e: Error) => void;
      const inner = new Promise<never>((_, reject) => {
        rejectInner = reject;
      });
      await assert.rejects(raceAbort(ac.signal, inner), /aborted/);
      rejectInner(new Error("late"));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(seen, []);
    } finally {
      process.off("unhandledRejection", spy);
    }
  });

  it("settles with the promise when the signal never aborts", async () => {
    const ac = new AbortController();
    assert.equal(await raceAbort(ac.signal, Promise.resolve(7)), 7);
  });

  it("rejects with the signal reason when the abort comes first", async () => {
    const ac = new AbortController();
    const pending = raceAbort(ac.signal, new Promise<never>(() => {}));
    ac.abort(new Error("stop"));
    await assert.rejects(pending, /stop/);
  });
});

describe("a stdout line that is not a JSON object", () => {
  for (const line of ["null", "42", "[]", '"x"']) {
    it(`fails the call as a protocol error: ${line}`, async () => {
      const prev = process.env.QWEN_SUBAGENT_ACP_CMD;
      const prevSettings = process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
      // Under tsx the module has no __dirname; the bundled server uses it only as this variable's fallback.
      process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = "unused";
      const script = `process.stdout.write(${JSON.stringify(line + "\n")});setInterval(()=>{},1e9)`;
      process.env.QWEN_SUBAGENT_ACP_CMD = JSON.stringify(["node", "-e", script]);
      const runner = new AcpRunner();
      try {
        const res = await runner.run({ prompt: "go", cwd: os.tmpdir(), timeout_ms: 5000 });
        assert.equal(res.ok, false);
        assert.ok(!res.ok);
        assert.equal(res.error.error_code, "protocol_error");
      } finally {
        if (prev === undefined) delete process.env.QWEN_SUBAGENT_ACP_CMD;
        else process.env.QWEN_SUBAGENT_ACP_CMD = prev;
        if (prevSettings === undefined) delete process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH;
        else process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH = prevSettings;
        await runner.shutdown();
      }
    });
  }
});

describe("editInsideCwd", () => {
  const withDirs = (fn: (cwd: string, outside: string) => void) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "acp-inside-"));
    try {
      const cwd = path.join(base, "cwd");
      const outside = path.join(base, "outside");
      fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
      fs.mkdirSync(outside);
      fs.symlinkSync(outside, path.join(cwd, "link"));
      fs.symlinkSync(path.join(base, "gone"), path.join(cwd, "dangling"));
      fn(cwd, outside);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  };
  const at = (...paths: string[]) => paths.map((p) => ({ path: p }));

  it("accepts existing and new paths inside the cwd", () => {
    withDirs((cwd) => {
      assert.equal(editInsideCwd(at(path.join(cwd, "sub")), cwd), true);
      assert.equal(editInsideCwd(at(path.join(cwd, "sub", "new", "deep.txt")), cwd), true);
      assert.equal(editInsideCwd(at(path.join(cwd, "a.txt"), path.join(cwd, "sub", "b.txt")), cwd), true);
    });
  });

  it("rejects missing, empty and malformed locations", () => {
    withDirs((cwd) => {
      assert.equal(editInsideCwd([], cwd), false);
      assert.equal(editInsideCwd(undefined, cwd), false);
      assert.equal(editInsideCwd("x", cwd), false);
      assert.equal(editInsideCwd([{}], cwd), false);
      assert.equal(editInsideCwd([null], cwd), false);
      assert.equal(editInsideCwd([{ path: "" }], cwd), false);
      assert.equal(editInsideCwd([{ path: 7 }], cwd), false);
    });
  });

  it("rejects a path outside the cwd, also when only one of several is outside", () => {
    withDirs((cwd, outside) => {
      assert.equal(editInsideCwd(at(path.join(outside, "x.txt")), cwd), false);
      assert.equal(editInsideCwd(at("../outside/x.txt"), cwd), false);
      assert.equal(editInsideCwd(at(path.join(cwd, "a.txt"), path.join(outside, "x.txt")), cwd), false);
    });
  });

  it("rejects a relative path and a dot-dot segment (a link before it makes the lexical result wrong)", () => {
    withDirs((cwd) => {
      assert.equal(editInsideCwd(at("sub/rel.txt"), cwd), false);
      assert.equal(editInsideCwd(at(`${cwd}/link/../x.txt`), cwd), false);
      assert.equal(editInsideCwd(at(`${cwd}/sub/../x.txt`), cwd), false);
    });
  });

  it("follows symlinks: a link out of the cwd and a dangling link are rejected", () => {
    withDirs((cwd) => {
      assert.equal(editInsideCwd(at(path.join(cwd, "link", "new.txt")), cwd), false);
      assert.equal(editInsideCwd(at(path.join(cwd, "dangling")), cwd), false);
    });
  });
});
