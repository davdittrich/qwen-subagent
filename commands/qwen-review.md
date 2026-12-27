---
description: Review of code, a diff, or a plan by a Qwen Code subagent
argument-hint: "[--no-digest] [--model m] [--effort e] [/skill] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
`--effort` is accepted and ignored with a warning unless the model exposes
a reasoning_effort option.
Next, strip a skill token if present: `/name` or `/plugin:name`, without the
slash. The rest is the review target.
Call `qwen_run` with `task_type: "review"` and `skill` set to the skill name
when a token was given. Set `cwd` to the project root.
The review runs in a read-only session. It edits no file.
With a skill, follow it with "Review <the target>".
Without a skill, follow it with "Critique <the target>; verified bugs and risks
with file:line".
Do not load the skill yourself. Qwen reads it.
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened.
If the reply is SKILL_NOT_FOUND, say Qwen lacks that skill and that Qwen
reads skills from `~/.qwen/skills`, `.qwen/skills` or `.agents/skills`.
Arguments: $ARGUMENTS
