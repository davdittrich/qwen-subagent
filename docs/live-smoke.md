# Live smoke checklist

Status: not run. No Qwen credentials on the build machine.

## Names to set

- `qwen`: the Qwen Code binary, on `PATH`.
- `QWEN_SUBAGENT_*`: plugin settings. Set `QWEN_SUBAGENT_ALLOW_EXEC` only for
  a run that needs shell commands.
- `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`: Qwen credentials and
  endpoint. Or use Qwen's own settings.

## Checks

Run each check against the built plugin, and record the result here.

- A `search` call returns a reply, and `auth_method` is set.
- A follow-up with the same `session_id` continues the session.
- A `review` call runs read-only and edits no file.
- A `model` value that matches nothing returns `model_not_found`.
- An HTTP 429 returns `quota_exhausted` after about 70 to 80 s.
- Without credentials, a call returns `auth_required`.
