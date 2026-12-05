# Herald brand assets

Served at `/assets/`. Colours follow `../styles/tokens.css`: the mark uses a deeper cut of the brand gradient
(`#4f46e5 → #7c3aed → #06b6d4`) so the white glyph stays legible down to 16 px; dark background `#070a14`.

| File | Use | Size |
|---|---|---|
| `logo.svg` | App mark (rounded tile, "H" with broadcast dot); header brand, chat avatars | 64×64 viewBox, scalable |
| `logo-wordmark.svg` | Mark + "Herald" wordmark, dark text `#0b1020`, for light backgrounds | 205×64 viewBox |
| `logo-wordmark-dark.svg` | Same lockup with light text `#eef1f8`, for dark backgrounds (hero, footer, dark mode) | 205×64 viewBox |
| `favicon.svg` | Browser tab icon; heavier strokes for 16–32 px, faint edge in dark mode | 64×64 viewBox |
| `favicon-32.png` | PNG favicon fallback | 32×32 |
| `apple-touch-icon.png` | iOS home-screen icon; full-bleed square, opaque (iOS rounds the corners) | 180×180 |
| `icon-512.png` | PWA / manifest icon, transparent corners | 512×512 |
| `site.webmanifest` | Web app manifest (name Herald, icons, theme `#070a14`) | — |
| `og-en.png` | Open Graph / Twitter card, English | 1200×630 |
| `og-zh.png` | Open Graph / Twitter card, Chinese | 1200×630 |
| `architecture.svg` | Architecture diagram for light backgrounds (landing page, docs) | 1200×640 |
| `architecture-dark.svg` | Architecture diagram for dark backgrounds | 1200×640 |
| `architecture-zh.svg`, `architecture-zh-dark.svg` | The same diagrams with Chinese labels (`/zh/`) | 1200×640 |
| `icons/*.svg` | UI icon set, see below | 24×24 |

## Icons (`icons/`)

All 28 share one grid: `viewBox="0 0 24 24"`, `fill="none"`, `stroke="currentColor"`, `stroke-width="1.75"`,
round caps and joins, ~2 px safe margin, `aria-hidden="true"`. They inherit colour from CSS `color`; size them with
`width`/`height` (16, 20 or 24 px look best).

`arrow-right` `book` `brain` `chat` `check` `check-circle` `close` `container` `copy` `external` `eye` `git-branch`
`globe` `key` `layers` `lock` `menu` `moon` `plug` `repo` `search` `server` `shield` `sparkles` `sun` `terminal`
`users` `zap`

PNGs are rendered from the SVGs with headless Chrome; re-render them if the mark changes.
