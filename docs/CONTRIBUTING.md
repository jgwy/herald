# Contributing to Herald

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for your interest in Herald. Bug reports, fixes, documentation, new channels, harnesses and extensions are all welcome. By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Local setup and checks

Requirements: Node.js `>= 26.15.1` (pinned in `.nvmrc`), pnpm and git. Docker is only needed to run real task containers.

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
scripts/check          # prints "check: OK" or the problems
```

For running the dashboard and service locally, environment variables ([deploy/.env.example](../deploy/.env.example)), test suites, check groups (`scripts/check --list`, `scripts/check --full`) and repository layout, see **[the development guide](en/development.md)** and [verification details](en/development.md#scriptscheck).

## Keep the kernel generic

`core/` (including `core/mcp/`), `prompts/` and the bundled components must work for any deployment. Do not put a particular organisation's names, people, internal platforms, domains, logos or formats into them; deployment specifics belong in `config/` or an extension. No real keys, tokens or account ids anywhere (code, tests, docs, examples); use `example.com` for domains. See [the component rules](en/development.md#rules) for the full list.

## Commit style

- One logical change per commit; the summary line says what changed in plain English (no prefix scheme required), under about 72 characters.
- Use the body to explain why, and any behaviour a user or deployer will notice.
- Mention issue numbers when relevant (`Fixes #123`).

## Pull requests

1. Open an issue first for larger changes (new subsystems, SDK or schema changes) so the design can be agreed on.
2. Branch from `main`, keep the PR focused, and update the documentation (`docs/en/` and, if you can, `docs/zh/`) and [docs/CHANGELOG.md](CHANGELOG.md) (under *Unreleased*) when behaviour changes.
3. Add or update tests in `tests/` for behaviour you change.
4. Run `scripts/check` before pushing; fill in the PR template.
5. A maintainer reviews; please respond to comments with follow-up commits rather than force-pushing during review.

## Sign-off (optional)

You may add a `Signed-off-by:` line (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/). It is welcome but not required.

## License of contributions

Herald is licensed under `AGPL-3.0-only`. By submitting a contribution you agree that it is licensed under the same terms, and you confirm you have the right to submit it. Copyright stays with its authors (Zhengming Zhang and the Herald contributors). Do not submit code copied from sources whose license is incompatible with the AGPL.

## Reporting security issues

Not in public issues: see [SECURITY.md](SECURITY.md).
