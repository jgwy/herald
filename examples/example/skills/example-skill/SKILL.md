---
name: example-skill
description: Example skill shipped by the example extension. Use when asked to demonstrate extension skills.
---

# Example skill

Skills shipped in `extensions/<name>/skills/<skill>/` are mounted read-only at `/opt/worker/skills/<skill>/` in every task
container and listed by `list_skills` next to the fetched ones.

To demonstrate: call the `example_clock` tool and report the time it returns.
