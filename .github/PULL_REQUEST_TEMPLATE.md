<!-- Thanks for contributing! See CONTRIBUTING.md. 感谢贡献！请先阅读 CONTRIBUTING.md。 -->

## What and why / 改了什么、为什么


Fixes #

## How it was tested / 如何测试


## Checklist / 自查

- [ ] `scripts/check` prints `check: OK`
- [ ] `pnpm test` passes; tests added or updated for changed behaviour
- [ ] Components (extensions, harnesses, channels) import the kernel only through `core/sdk.ts` / `core/sdk-base.ts`, and their web parts only through `web/sdk.ts`
- [ ] The kernel stays generic: no organisation names, people, internal platforms or real domains (use `example.com`); deployment specifics go in `config/` or an extension
- [ ] No credentials, tokens or account ids in code, tests, docs or examples
- [ ] Docs (`docs/en/`, and `docs/zh/` if possible) and `CHANGELOG.md` (*Unreleased*) updated when behaviour changes
- [ ] I agree to license this contribution under AGPL-3.0-only
