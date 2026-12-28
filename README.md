# qwen-subagent

`qwen-subagent` is a plugin for Claude Code, Codex, agy and pi. It lets your
coding agent delegate a task to Qwen Code through one MCP tool, `qwen_run`.

The plugin adds four slash commands: `/qwen-subagent:qwen`,
`/qwen-subagent:qwen-search`, `/qwen-subagent:qwen-review` and
`/qwen-subagent:qwen-models`. The agent hands a task to Qwen, reads the answer
and picks up the same Qwen session on a later turn.

The server speaks the Agent Client Protocol (ACP) over stdio to a `qwen --acp`
child process.

The live smoke test has not run, because the build machine has no Qwen
credentials. The checks that remain are in
[docs/live-smoke.md](docs/live-smoke.md).

What you get:

- Three task types (`search`, `review` and `code`), each with its own session
  mode.
- Read-only sessions for `search` and `review` calls, and a read-write session
  for code. The `qwen-review` command also uses a read-write session.
- Multi-turn sessions that recover after a child crash.
- On a timeout, the partial reply comes back with the error.
- `digest` for short findings, and `json_schema` for replies that the server
  checks.
- Typed errors that each carry a hint for the next step.

## Prerequisites

- Node.js 20 or later.
- `qwen` (Qwen Code) on your `PATH`.
- Qwen credentials: `OPENAI_API_KEY` in the environment, or Qwen's own
  settings. See [Authentication](#authentication).

## Install

Install the plugin in the agent that calls `qwen_run`: Claude Code, Codex, agy
or pi. Do not add it to Qwen Code. An agent must not call itself, so the server
hides `qwen_run` from Qwen Code. It also hides `qwen_run` from an agent that
works on a task for Qwen Code, if each agent on the way passes
`QWEN_SUBAGENT_DEPTH` on.

The repository ships a built bundle (`dist/server.cjs`), so nothing needs a
local build.

### Claude Code

Add the repository as a marketplace, then install the plugin:

```bash
claude plugin marketplace add davdittrich/qwen-subagent
claude plugin install qwen-subagent@qwen-subagent
```

To try it from a clone, or to remove it:

```bash
claude --plugin-dir /path/to/qwen-subagent
claude plugin uninstall qwen-subagent
```

### Codex

```bash
codex plugin marketplace add davdittrich/qwen-subagent
codex plugin add qwen-subagent@qwen-subagent
```

Codex passes only listed environment variables to a server. The plugin lists
its own settings, the `*_SUBAGENT_DEPTH` variables, `QWEN_HOME`, the `OPENAI_*`
variables that Qwen Code reads and the proxy variables.

`codex exec` cannot ask you for permission and cancels the call. For such runs,
allow the tool in `~/.codex/config.toml`:

```toml
[plugins."qwen-subagent@qwen-subagent".mcp_servers.qwen-subagent]
default_tools_approval_mode = "approve"
```

### agy

```bash
agy plugin install https://github.com/davdittrich/qwen-subagent
```

A headless run (`agy -p`) cannot ask you for permission. For such runs, add
`"mcp(qwen-subagent/*)"` to `permissions.allow` in
`~/.gemini/antigravity-cli/settings.json`.

### pi

```bash
pi install git:github.com/davdittrich/qwen-subagent
```

### In every agent

- Pass `cwd`, the absolute path of your project, when you start a session.
  Codex and agy start the server in the plugin directory, so they need it. See
  [Sessions](#sessions).
- The skill `qwen-subagent` tells the agent when and how to call `qwen_run`.
  The slash commands work in Claude Code and pi.
- Plugin options exist only in Claude Code. See
  [Configuration](#configuration).

## How a call runs

1. **Lazy start.** The first `qwen_run` starts one `qwen` child and sends
   `initialize`. All later calls and concurrent sessions use that child until
   the MCP connection closes.
2. **Follow-ups and crash recovery.** A known `session_id` reuses its cached
   session. If the child died, the server starts a new child and runs
   `session/load`. It drops the replayed history. Then it sets the mode,
   `model` and `thought_level` again.
3. **Cancellation.** On an abort, or when `timeout_ms` runs out, the server
   sends `session/cancel` and waits `CANCEL_GRACE_MS` (5 s by default). If
   the child stalls, the server retires it. Turns that still run on it finish
   first, and the next call starts a fresh child.
4. **Reply shaping.** The server adds the `digest`, `skill` and `json_schema`
   instructions to each prompt. A new `search` session also gets a line that
   asks for web search and source URLs.

## Models

Pass `model` as one of these, checked in this order against the live list of
the session:

1. an exact model id;
2. an exact base id or an exact name;
3. a part of a name or base id, ignoring case, that matches exactly one model.

A value that matches nothing, or more than one model, returns
`model_not_found` and lists the live ids. Without `model`, the session keeps
the model that Qwen chose. The plugin has no default model. The live list
depends on your Qwen setup. Run `/qwen-subagent:qwen-models` to see it.

## Session mode

Read the rows from the top and stop at the first match.

| Case | Session mode |
| --- | --- |
| `read_only: true` | read-only (Qwen mode `plan`) |
| `read_only: false` | read-write (Qwen mode `default`) |
| the call sets `task_type: "search"` or `"review"` | read-only |
| the call sets `task_type: "code"` | read-write |
| follow-up on a known session | the mode stored with that session |
| `session_id` that is not a known session (cold load) | read-only |
| new session, no `task_type` (the default task type is `code`) | read-write |

Before every prompt, the server sets the mode and reads it back. If the mode
did not take, the call fails with `protocol_error` and no prompt runs.

## Safety model

This plugin has no OS sandbox. Two layers guard each session: the argument
list of the child, and a permission policy in the server.

A read-only session starts the child with this command:

```text
qwen --acp --approval-mode plan --safe-mode --exclude-tools agent,exit_plan_mode,enter_plan_mode,ask_user_question
```

- `--approval-mode plan` starts Qwen in plan mode. Without it, Qwen starts in
  auto mode and runs writes without asking.
- `--safe-mode` turns off project hooks, MCP servers from settings files and
  the memory extractor. Recorded probes show each one stays off.
- `--exclude-tools` removes the `agent` tool, the two plan-mode tools
  and `ask_user_question`.

A read-write session starts the same command without `agent` in that list, so
Qwen can start subagents. The server keeps one child process. A call that needs
the other command retires it, and the new child loads the session.

Qwen lets a subagent in a trusted folder edit without asking, also outside
`cwd`. So `qwen-settings.json` turns folder trust on, and
`qwen-trusted-folders.json` is an empty list of trusted folders. The server
always points Qwen at that list, so your own list does not apply. Then a
subagent's edit and shell requests reach the server, and `cwd` and `deny_exec`
hold for them too. Qwen itself denies the shell of a background subagent.

If you set `QWEN_CODE_SYSTEM_SETTINGS_PATH` to your own file, that file must
set `security.folderTrust.enabled` to `true`, as plain JSON. Otherwise Qwen
starts without the `agent` tool.

Because no folder is trusted, Qwen does not read the project's `.env` or
`.qwen/settings.json`.

The server answers every permission request by session mode:

- A read-only session rejects every request except web fetch.
- A read-write session allows an `edit` request only when every path in
  `toolCall.locations` resolves inside the session `cwd`. A path with `..`, a
  dangling symlink, or a request with no path fails that check.
- A read-write session allows web fetch.
- A read-write session with folder trust on allows the `agent` tool to start a
  subagent. It rejects `isolation: "worktree"`, because Qwen would then run
  `git worktree add` and the repository's checkout hook.
- A read-write session allows `execute` unless the `allow_exec` setting is off
  or `deny_exec` is `true`. With `execute`, it also allows reads and searches
  outside the session `cwd`, so that a skill can read its own folder.
- The server rejects all other requests. It selects only `allow_once`
  options, never `allow_always` or `proceed_always`.
- A request from outside any running turn gets the strictest policy.
- Any other server request gets error -32601.

A turn with a refused request names the tool in `warnings`, on success and on
error. Qwen can treat a refusal as a cancel and end its turn early.

MCP tools exist only with an `ACP_CMD` override without `--safe-mode`. To trust
one there, add a
[`permissions.allow`](https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/)
rule (`mcp__server__tool`) to your Qwen settings. Qwen then runs it without
asking, in every session mode, so this server cannot guard it.

The plugin sets `QWEN_CODE_SYSTEM_SETTINGS_PATH`, which replaces the system
settings file (on Linux `/etc/qwen-code/settings.json`). Rules in that file do
not apply.

Plan mode alone does not stop shell writes (see
[Known limits](#known-limits-and-privacy)). The server rejects `execute` in
read-only sessions for that reason. Qwen runs plain
read-only commands such as `ls` without asking.

The child inherits the server's environment, except keys that start with
`CLAUDE_PLUGIN_`. An `ACP_CMD` override replaces the whole command, guard flags
included, for both session modes. Keep `--approval-mode plan` in it.

## `thought_level`

`thought_level` maps to Qwen's `reasoning_effort` option. Only some models
expose that option. If the active model has none, the server ignores the value
and the result carries a warning. If the model has the option, the server
checks your value against its live list. A value outside that list is
`invalid_request`, and the message names the live values.

Without a value, the server picks a default if the model exposes the option.
A `search` turn gets `medium`, a `review` turn gets `high`, and a `code` turn
gets `medium`. On a follow-up, the session keeps its level.

## Timeouts

`qwen_run` sets no timeout of its own. Pass `timeout_ms`, an integer from 1 to
2147483647, to cap a turn. A review that reads many files can take a minute or
more, and a short cap cuts it off. On a timeout the error is `timeout`. Its
`usage` is `null`. `partial_response` holds the text Qwen had already sent,
when there is any.

## Sessions

Omit `session_id` and Qwen starts a fresh session with no earlier context.
Pass a `session_id` from an earlier result to continue that session. Its
history carries over and grows with each turn. The server keeps session
records in memory until the MCP connection closes. For a clean start, leave
`session_id` out. While a session runs a turn, a second call on it returns
`session_busy`.

`cwd` sets the working directory of a new session. It must be absolute. It
defaults to the working directory of the server process, except when that is the
plugin directory: then the call returns `invalid_request`. A follow-up call
whose `cwd` differs from the session's `cwd` returns `invalid_request`.

## Output control

- `digest` (boolean): the reply holds findings with `file:line` and no copied
  file text.
- `skill` (string): one or more Qwen skills, as `skill` or `plugin:skill`,
  separated by spaces or commas. A leading `/` or `$` is allowed. The server
  ignores the `plugin:` part.
  `--safe-mode` turns off Qwen's own skill loading, so the server looks in
  `.qwen/skills` and `.agents/skills`, first in `cwd`, then in your home
  directory (`QWEN_HOME` replaces `~/.qwen`). It puts the text of each
  `SKILL.md` in the prompt, in your order. If a skill is in no folder, the call
  returns `invalid_request` before it sends anything to Qwen. The message starts
  with `SKILL_NOT_FOUND` and names every missing skill. A skill can use the
  other files in its folder only when the session can run shell commands. A
  name may use letters, digits and `_ . : -`, up to 100 characters.
- `json_schema` (object): the server checks the final reply message against
  the schema and returns the parsed value in `structured_output`. The reply
  must be bare JSON or one fenced `json` block. If the reply fails the check,
  the error is `schema_mismatch`. The session stays open for a follow-up.
- `verbose` (boolean): the result gains a `tool_calls` summary.

A successful result has these fields:

| Field | Content |
| --- | --- |
| `session_id` | the id to pass on the next call |
| `model` | the model of the session |
| `thought_level` | the level in force, or `null` |
| `auth_method` | `api-key` or `configured` |
| `response` | the reply text |
| `tool_calls_count` | the number of tool calls in the turn |
| `usage` | token usage as Qwen reports it, or `null` |
| `duration_ms` | the time of the call |
| `stop_reason` | the stop reason of the turn |
| `tool_calls` | the tool call summary; only with `verbose: true` |
| `tool_errors` | failed tools as `tool`, `error` and `count`; only after a failure |
| `warnings` | for example an ignored `thought_level` |
| `structured_output` | the parsed reply; only with `json_schema` |

An error result has `error_code`, `message`, `hint`, `session_id`, `usage`
and `duration_ms`. A `timeout` also carries `partial_response`. An error after
the prompt started can also carry `tool_errors`, `warnings` and, with
`verbose`, `tool_calls`.

## Slash commands

Claude Code adds the plugin name as a prefix to each plugin command.

| Command | Action |
| --- | --- |
| `/qwen-subagent:qwen [/skill ...] [--digest] <task>` | Run `qwen_run` with the default task type. No digest unless you pass `--digest`. |
| `/qwen-subagent:qwen-search [/skill ...] [--digest] <question>` | Run a `search` turn and keep every source URL. No digest unless you pass `--digest`. |
| `/qwen-subagent:qwen-review [/skill ...] [--no-digest] <target>` | Run a `review` turn with a shell. Digest on unless you pass `--no-digest`. |
| `/qwen-subagent:qwen-models` | List the live model ids. |

The three task commands also accept `--model <value>` and `--effort <level>`.
The values go to `qwen_run` as `model` and `thought_level`, so the flag is
`--effort` and the tool parameter is `thought_level`. Without a flag, the
defaults apply. If you repeat a flag, the last one counts.

`/qwen-subagent:qwen-review` runs in a read-write session, so that the review
can run commands. It asks Qwen not to change the reviewed files. That is a
request, not a lock. `allow_exec: false` turns the shell off. A direct
`qwen_run` call with `task_type: "review"` stays read-only.

With no skill, the command asks for a critique that lists verified bugs and
risks, each with `file:line` evidence. Set `REVIEW_SKILL` to add default
skills to that request. See [Known limits](#known-limits-and-privacy).

### Skills in a command

The task, search and review commands take any number of skills before the text,
for example `/qwen-subagent:qwen-review /kaizen /good-code src/acp.ts`. Any
skill in a [Qwen skill folder](#output-control) will do. Qwen follows them in
the order you typed. A skill typed before the command stays with the agent you
type in.

- Claude Code removes typed skills from a command's arguments. A hook of this
  plugin, the Node script `typed-skills.mjs`, runs on each prompt and reads them
  from the line you typed. If you turn hooks off, name the skills in words.
- pi passes the whole line to the command.
- Codex and agy have no plugin commands. Name the skills in your request: "Let
  Qwen review src/acp.ts with the skills kaizen and good-code."
- End a directory target of one part with a slash, such as `/tmp/`. Without it,
  the target reads as a skill.

### Examples

#### Delegate a bounded task

```text
/qwen-subagent:qwen --digest --model flash List every place that spawns a child process, with file:line and the command it runs.
```

`--digest` limits the reply to findings, each with a file and line and no
echoed code. `--model flash` picks the live model whose name or base id
contains "flash", when exactly one does. The task suits a delegate because
Qwen reads the whole tree and Claude's context sees only the short list. The
default task type is `code`, so this session can edit files inside the working
directory and run shell commands.

#### Look something up

```text
/qwen-subagent:qwen-search Which Node.js versions ship a stable fetch, and what changed about proxy support in v22?
```

The command runs a `search` turn in a read-only session. It returns every
source URL as Qwen wrote it and adds none.

#### Review without a skill, and keep the full reasoning

```text
/qwen-subagent:qwen-review --no-digest src/routing.ts: for each input validateRequest accepts, name one value that could crash it, and write a failing test for it.
```

This call names no skill, so the built-in critique prompt applies.
`--no-digest` lets Qwen return the test
code and its reasoning in full, which a digest would cut.

#### Find the model ids

```text
/qwen-subagent:qwen-models
```

The command asks `qwen_run` for a model name that cannot match, then prints the
live ids from the `model_not_found` message. Use one as the `--model` value, or
use a part of its name.

## Authentication

The plugin reads one credential variable, `OPENAI_API_KEY`. Qwen itself also
reads `OPENAI_BASE_URL` and `OPENAI_MODEL`, and its own settings.

- Suppose `session/new` or `session/load` fails with code -32000 and
  "Authentication required", and `OPENAI_API_KEY` is set. The server then
  sends `authenticate` once per child and repeats the call once.
- A missing key returns `auth_required`. So does an endpoint that answers 401.
- At `session/prompt` the server neither authenticates nor retries.
- After `auth_required` at session setup, the server retires the child. The
  next call starts a new one, which reads the credentials again.
- Each success result reports `auth_method`: `api-key` when `OPENAI_API_KEY`
  is set, otherwise `configured`.

## Errors

| Code | When |
| --- | --- |
| `invalid_request` | bad input, a `thought_level` outside the live list, a `cwd` that differs from the session's, a `session_id` that Qwen does not know, a `skill` that does not exist (the message starts with `SKILL_NOT_FOUND`) |
| `qwen_missing` | the command is not found on `PATH` |
| `auth_required` | no credentials, or the endpoint rejected the key (401) |
| `model_not_found` | no model matches, or more than one matches; the message lists the live ids |
| `session_busy` | second call on a running session |
| `quota_exhausted` | JSON-RPC code 429, or text matching `HTTP 429` or `quota exceeded` |
| `timeout` | `timeout_ms` reached; see `partial_response` |
| `protocol_error` | wrong protocol version, mode set did not hold, a reply over 4 MiB, a cancel by the client, a bad `ACP_CMD`, other ACP failure |
| `schema_mismatch` | final message fails `json_schema` |

## Known limits and privacy

- Qwen runs whatever the client approves.
- Qwen asks about shell commands that it cannot classify as read-only. A
  read-only session rejects them. A read-write session runs them unless
  `allow_exec` is off or `deny_exec` is `true`.
- A probe of 12 compound command forms found one write in plan mode: an
  approved `awk` call to `system()`. Treat Qwen's shell classifier as
  incomplete.
- `allow_exec` is on by default, for `code` turns and `qwen-review` too. Shell
  commands run with your full user rights and can write outside `cwd`. Qwen may
  then also read and search outside `cwd` with its own tools. Text in
  the files that Qwen reads can steer it. Set `allow_exec` to `false` to turn
  the shell off.
- `cron_create` and similar tools ask with kind `other`. The server rejects
  that kind, except for the `agent` tool as described in
  [Safety model](#safety-model).
- A 429 response surfaces after about 70 to 80 s. `qwen-settings.json` sets
  `maxRetries` to 0, so the 429 reaches the caller instead of a retry loop.
- The server finds a skill by its folder name, not by the `name` field in
  `SKILL.md`. It does not search the skills of Qwen extensions or the skills
  built into Qwen.

The model can read any file you can read, and it can put key text into a
reply. The server redacts the value of `OPENAI_API_KEY` from error messages and
the log file. It also redacts `sk-` tokens of 6 or more characters. It does
not redact model output (`response`, `partial_response`, tool call titles) or
`Bearer` tokens. The log holds lifecycle events only: time, event,
`session_id`, pid, duration and error code. It never holds prompts.

## Configuration

Each setting is a plugin option, which Claude Code exports as
`QWEN_SUBAGENT_CFG_<NAME>`. An empty option, or the value `inherit`, falls
through to the variable `QWEN_SUBAGENT_<NAME>`, and then to the default. In
every other agent, set that variable. Restart the agent after a change, because
the environment of the server is fixed when it starts.

| Plugin option | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `acp_cmd` | `QWEN_SUBAGENT_ACP_CMD` | the command in [Safety model](#safety-model) | JSON array: the command that starts the child |
| `cancel_grace_ms` | `QWEN_SUBAGENT_CANCEL_GRACE_MS` | `5000` | wait for a cancelled turn before the child is retired |
| `review_skill` | `QWEN_SUBAGENT_REVIEW_SKILL` | none | skills for `review` turns that pass none, separated by spaces |
| `log_file` | `QWEN_SUBAGENT_LOG_FILE` | none | path of a JSONL lifecycle log; no log when unset |
| `allow_exec` | `QWEN_SUBAGENT_ALLOW_EXEC` | on | shell commands in read-write sessions; `true` or `1` keeps them on, any other value turns them off |

The plugin sets `QWEN_CODE_SYSTEM_SETTINGS_PATH` to `qwen-settings.json` in
the plugin directory. That file sets `$version` to 4, so that Qwen does not
rewrite it, and turns folder trust on. The server sets
`QWEN_CODE_TRUSTED_FOLDERS_PATH` to `qwen-trusted-folders.json` there. The
server also sets `QWEN_SUBAGENT_DEPTH=1` for Qwen Code (see
[Install](#install)).

## Tested versions

Qwen Code 0.29.4. Subagents in a read-write session were tested with 0.32.0;
use 0.32 or later for them. The server enforces only ACP protocol version 1.

## Development

```bash
npm ci
npm run ci                       # typecheck, then tests (build runs first)
rumdl check .                    # Markdown lint
claude plugin validate . --strict
```

`npm test` needs no credentials and no external network. It runs against
`tests/fake-acp.mjs`, a fake ACP server shaped by the recorded fixtures in
`tests/fixtures/`, which `tests/record.mjs` made. `tests/guard.real.test.ts`
runs the guard against a real `qwen` child with a mock model. It skips when
`qwen` is not on `PATH`. After each source change, commit the rebuilt
`dist/server.cjs`. CI fails when the committed bundle differs from a fresh
build.

## License

MIT
