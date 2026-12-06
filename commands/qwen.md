---
description: Delegate a task to a Qwen Code subagent through qwen_run
argument-hint: "[--digest] [--model m] [--effort e] <task for Qwen>"
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`. The rest
is the prompt.
Call `qwen_run` with `prompt` set to the prompt and `cwd` set to the project root.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
`--effort` is accepted and ignored with a warning unless the model exposes
a reasoning_effort option.
Set `digest: true` only when `--digest` was given; otherwise omit `digest`.
Do not read files first. The subagent reads them itself.
Return its findings and keep every file:line reference.
Arguments: $ARGUMENTS
