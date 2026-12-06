# Contributing to Herald

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for your interest in Herald. Bug reports, fixes, documentation, new channels, harnesses and extensions are all welcome. By taking part you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development setup

Requirements: Node.js `>= 26.13.0` (see `engines` in `package.json`; `.nvmrc` pins the major version), pnpm, git. Docker is only needed to run real tasks.

```sh
git clone https://github.com/jgwy/herald.git && cd herald
pnpm install --frozen-lockfile
scripts/check          # needs node_modules; prints "check: OK" or the problems
pnpm test              # = node --test tests/*.test.mjs
```

Node runs the TypeScript sources directly (`node core/main.ts`); there is no build step for the server. `pnpm build` builds only the dashboard.

Running locally without real chat platforms:

```sh
VITE_MOCK=1 pnpm exec vite                     # dashboard with mock data
head -c 32 /dev/urandom > /tmp/herald-dev.key
HERALD_DATA=/tmp/herald-dev HERALD_KEY=/tmp/herald-dev.key HERALD_BROKER_HOST=127.0.0.1 node core/main.ts
```

See [.env.example](.env.example) for the environment variables the service reads, and [docs/en/development.md](docs/en/development.md) for the kernel's development rules.

## What `scripts/check` enforces

- Type checks of `core/`, `channels/`, each harness's `harness.ts`, every `.ts` file of each extension (`extensions/*/*.ts`), the dashboard and every component's web part.
- `node --check` on every `.mjs` file.
- **SDK only**: extensions, harnesses and channels reach the kernel only through `core/sdk.ts` (or `core/sdk-base.ts` for scripts that run in their own process). Their dashboard parts (`web/index.tsx`) import only `web/sdk.ts`, and their server code never imports `web/`. `channels/cli` is the kernel's own CLI server and is exempt. If a component needs something the SDK does not offer, propose an SDK change in a separate PR rather than importing kernel internals.

A PR must pass `scripts/check` and `pnpm test`; CI runs both.

## Keep the kernel generic

`core/`, `prompts/`, `mcp/` and the bundled components must work for any deployment. Do not put a particular organisation's names, people, internal platforms, domains, logos or formats into them. Deployment specifics belong in:

- `config/profile.json`, `config/persona.md`, `config/library/<id>.md`, `config/skills/<id>/SKILL.md`, `config/mcp.json` (kept out of the repository), or
- an extension in `extensions/<id>/` (or a separate repository loaded via `HERALD_EXTENSIONS`).

Default prompts stay short and neutral. Code comments state rules, not the story of one deployment.

Also: no real keys, tokens or account ids anywhere (code, tests, docs, examples); use `example.com` for domains. Credentials go through the SDK's credential store, never into task containers.

## Commit style

- One logical change per commit; the summary line says what changed in plain English (no prefix scheme required), under about 72 characters.
- Use the body to explain why, and any behaviour a user or deployer will notice.
- Mention issue numbers when relevant (`Fixes #123`).

## Pull requests

1. Open an issue first for larger changes (new subsystems, SDK or schema changes) so the design can be agreed on.
2. Branch from `main`, keep the PR focused, and update the documentation (`docs/en/` and, if you can, `docs/zh/`) and `CHANGELOG.md` (under *Unreleased*) when behaviour changes.
3. Add or update tests in `tests/` for behaviour you change.
4. Run `scripts/check` and `pnpm test` before pushing; fill in the PR template.
5. A maintainer reviews; please respond to comments with follow-up commits rather than force-pushing during review.

## Sign-off (optional)

You may add a `Signed-off-by:` line (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/). It is welcome but not required.

## License of contributions

Herald is licensed under `AGPL-3.0-only`. By submitting a contribution you agree that it is licensed under the same terms, and you confirm you have the right to submit it. Copyright stays with its authors (Zhengming Zhang and the Herald contributors). Do not submit code copied from sources whose license is incompatible with the AGPL.

## Reporting security issues

Not in public issues: see [SECURITY.md](SECURITY.md).
