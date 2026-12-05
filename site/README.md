# herald site

The project website (herald.astrollect.com): the landing page in English (`/`) and Chinese (`/zh/`), the documentation
rendered from `../docs/en` and `../docs/zh`, and the changelog. Static output, no server code.

```bash
cd site && npm install && npm run build   # → site/dist/
npm run serve                             # preview on http://127.0.0.1:4173
```

- `src/` — hand-written pages, styles (`styles/tokens.css` is the shared design vocabulary), scripts and assets.
- `build.mjs` — copies `src/`, renders the docs and the changelog, writes the search index, sitemap and 404.
- `src/scripts/docs.js` — docs behaviour: ⌘K / Ctrl+K (or `/`) search over `/docs/<lang>/search-index.json`, the
  "On this page" scroll-spy, the mobile drawer and the code copy buttons.
- `serve.mjs` — a dependency-free preview server for `dist/` that behaves like production (`/x/` → `index.html`,
  `/x` → `301 /x/`, `404.html` for anything missing).

The build fails (exit 1) on a page missing from the sidebar, a docs page without a `# Title`, a relative link to a file
that doesn't exist, or any internal link or `#anchor` in `dist/` that doesn't resolve. Links that leave `docs/` go to
`https://github.com/jgwy/herald/blob/main/<path>`. Placeholders such as `<id>` in prose are shown as text.

Shared header and footer: `src/partials/header.<lang>.html` and `footer.<lang>.html` are pasted into every docs page
(`{{alt_url}}` becomes the same page in the other language); without them the build uses a minimal header.

## Deploy

`dist/` is plain static files: copy it to the web root and serve it with any static server. With Caddy:

```caddy
herald.astrollect.com {
	encode zstd gzip
	root * /srv/www/herald
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		X-Frame-Options DENY
		-Server
	}
	# Assets change rarely; pages may change with every docs edit.
	@assets path /assets/* /styles/* /scripts/*
	header @assets Cache-Control "public, max-age=604800"
	@pages not path /assets/* /styles/* /scripts/*
	header @pages Cache-Control "public, max-age=300"
	handle_errors {
		@404 expression {err.status_code} == 404
		rewrite @404 /404.html
		file_server
	}
	file_server
}
```

```bash
npm run build && rsync -az --delete dist/ server:/srv/www/herald/
```

Caddy's `file_server` already redirects `/docs/en` to `/docs/en/` and serves `index.html` for directories, which is
all the URL scheme needs. Styles and scripts are not fingerprinted, so keep the asset cache short (a week at most) or
purge your CDN after a release.
