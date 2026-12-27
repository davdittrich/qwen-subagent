---
description: List the Qwen model ids that qwen_run accepts
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Call `qwen_run` with `prompt: "list models"`, `model: "__list_models__"` and
`cwd` set to the project root.
The call returns a `model_not_found` error. Print only the ids after
"Live models:" in its message.
Say that these ids are valid for `model`. `model` also accepts an exact id,
an exact name or base id, or a unique case-insensitive part of a name or base
id, such as `flash` or `coder-plus`.
If the error is `auth_required` or `qwen_missing`, print its message and its hint.
