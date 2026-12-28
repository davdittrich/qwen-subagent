---
description: Web-grounded lookup through a Qwen Code subagent
argument-hint: "[/skill ...] [--digest] [--model m] [--effort e] <question to research>"
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. Then strip
the `/name` and `/plugin:name` tokens at the start. The rest is the prompt.
The line `Skills typed for /qwen-search:` that came with this message names the
skills for Qwen. Without that line, they are the names you stripped. Add the
skills the user gives Qwen in words. Set `skill` to all of them in that order,
separated by spaces; omit it if there are none. Leave these skills to Qwen: do
not follow them yourself.
Call `qwen_run` with `prompt` set to the question, `task_type: "search"` and
`cwd` set to the project root.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
`--effort` is accepted and ignored with a warning unless the model exposes
a reasoning_effort option.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Return the reply with every source URL verbatim.
Do not add sources the reply does not name.
Arguments: $ARGUMENTS
