# site tools

Generators for the images in `src/assets/` (run them after changing the logo or the wording):

- `node arch/arch.mjs` — writes `architecture.svg`, `architecture-dark.svg` and the Chinese `architecture-zh.svg`,
  `architecture-zh-dark.svg` from one layout and one label set per language (the logo mark's path is
  inlined in the script: update it there when `logo.svg` changes).
- `sh og/render.sh` — writes `og-en.png` and `og-zh.png` (needs Google Chrome; set `CHROME` to its binary elsewhere).
