# Example extension

This guide ships with `examples/example` (copy to `extensions/<your-name>/` or load via `HERALD_EXTENSIONS`) and shows how an extension adds guidance for the agent.

- Tool `example_clock`: returns the current time and greeting (`text` is optional and echoed back). In a task container, it can also be called with `echo '{"text":"hi"}' | herald-tool example_clock`.
- Setting `example.greeting`: update with `owner_config action=settings key=example.greeting value=<greeting>`.
- Skill `example-skill`: mounted read-only inside task containers at `/opt/worker/skills/example-skill/SKILL.md`.
- CLI command: `herald example` calls `/api/cli/example` with the user's CLI key.
