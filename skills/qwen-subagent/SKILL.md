---
name: qwen-subagent
description: Route independent Qwen Code code reviews, web-grounded lookups, or coding tasks to qwen_run.
---

# qwen-subagent Routing

Use `qwen_run` for a Qwen Code subagent (`qwen --acp`). Each task type sets
the session mode:

- `task_type: "search"`: read-only session, for web-grounded lookups.
- `task_type: "review"`: read-only session.
- `task_type: "code"`: read-write session.

Prefer native `Read`, `Grep`, or `WebSearch` for small local lookups.

## Modes and sessions

- `read_only: true` keeps the session read-only. Writes are rejected.
- `read_only: false` makes the session read-write.
- Without `read_only`, search and review are read-only. Code is read-write.
  A follow-up keeps its session's mode.
- An unknown `session_id` starts read-only. A call that sets `task_type`
  overrides the stored mode.
- Edits in a read-write session are allowed only inside the session cwd.
  Symlink escapes and edits with no target path are rejected.
- Shell commands, and reads outside the session cwd, run in a read-write
  session unless `allow_exec` is off.
- `deny_exec: true` rejects both, even when `allow_exec` is on.
- Omit `session_id` for an independent task. Pass it to continue the same
  task: history carries over and grows every turn.

## Model

- Omit `model` to use the session's configured model.
- Pass an exact id, an exact name or base id, or a unique case-insensitive
  part of a name or base id, such as `flash` or `coder-plus`.
- A value that matches no id, or more than one, returns `model_not_found`
  with the live ids.

## thought_level

- The value is accepted for every model.
- It is applied only when the model exposes a reasoning_effort option.
  Otherwise the call ignores it and adds a warning.

## Options

- Pass `cwd` with the absolute project root on a new session.
- Pass `digest: true` for findings with `file:line` and no file echoes.
- Pass `skill` with one or more of Qwen's own skills, separated by spaces, for
  example `skill: "kaizen good-code"`. Qwen follows them in that order. Pass
  every skill that the user names for Qwen, and leave those skills to Qwen.
  A skill that needs scripts or other files of its folder also needs
  `read_only: false`. An unknown skill returns `invalid_request` with `SKILL_NOT_FOUND`.
- Pass `json_schema` to get a checked `structured_output`. The plugin checks
  the reply. A mismatch returns `schema_mismatch` and keeps the session.
- On `auth_required`: set `OPENAI_API_KEY`, `OPENAI_BASE_URL` and
  `OPENAI_MODEL`, or configure Qwen's own settings.
