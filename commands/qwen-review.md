---
description: Review of code, a diff, or a plan by a Qwen Code subagent
argument-hint: "[/skill] [--no-digest] [--model m] [--effort e] <files, diff, or plan to review>"
allowed-tools: mcp__plugin_qwen-subagent_qwen-subagent__qwen_run
---

Strip these tokens from the arguments first; the last of each kind wins:
`--digest` or `--no-digest`, `--model <value>`, `--effort <value>`.
Set `model` and `thought_level` to the `--model` and `--effort` values when
given, verbatim; otherwise omit them.
`--effort` is accepted and ignored with a warning unless the model exposes
a reasoning_effort option.
Next, find the review skill. If the arguments now start with `/name` or
`/plugin:name`, strip that token: it names the skill. Otherwise Claude Code may
have taken the token and loaded that skill itself: then the first
`<command-name>` after this command's own, in this user message, names the
skill. One before this command's own does not. With neither, there is no skill.
The rest of the arguments is the review target.
Do not load or follow a review skill yourself. Qwen reads its own copy.
Pass only the last part of the skill name, without the slash:
`/review-code:review-code` becomes `review-code`.
Call `qwen_run` with `task_type: "review"`, `read_only: false` so that the
review has a shell, `cwd` set to the project root, and `skill` set to the skill
name, if there is one.
Set `prompt` to "Review <the target>" with a skill, else "Critique <the
target>; verified bugs and risks with file:line". End it with "Do not change
the reviewed files."
Set `digest: true` unless `--no-digest` was given.
Return the findings unsoftened.
If the reply is SKILL_NOT_FOUND, say Qwen lacks that skill and that skills come
from `.qwen/skills` and `.agents/skills`, in the project or the home directory.
Arguments: $ARGUMENTS
