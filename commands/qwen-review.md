---
description: Review of code, a diff, or a plan by a Qwen Code subagent
argument-hint: "[/skill ...] [--no-digest] [--model m] [--effort e] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
`--effort` is accepted and ignored with a warning unless the model exposes
a reasoning_effort option.
Then strip the `/name` and `/plugin:name` tokens at the start. The rest is the
review target.
The line `Skills typed for /qwen-review:` that came with this message names the
skills for Qwen. Without that line, they are the names you stripped. Add the
skills the user gives Qwen in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to Qwen: do
not follow them yourself.
Call `qwen_run` with `task_type: "review"`, `read_only: false` so that the
review has a shell, and `cwd` set to the project root.
Set `prompt` to "Review <the target>" with skills, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened.
If the error is `invalid_request` and its message starts with
`SKILL_NOT_FOUND`, relay it. Skills come from `.qwen/skills`
and `.agents/skills`, in the project or the home directory.
Arguments: $ARGUMENTS
