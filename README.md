# Notes — harrisonng.dev

Engineering deep dives, published at
**<https://harrisong.github.io/notes/>** and linked from the portfolio at
[harrisonng.dev](https://harrisonng.dev/).

A small static site generator: Markdown in, HTML out. No framework, no
client-side rendering, no analytics, no third-party requests at runtime. Fonts,
styles and icons are served from this repository.

## Write a post

Create `posts/<slug>.md` with front matter:

```markdown
---
title: "A title with a colon: fine, just quote it"
slug: optional-override
date: 2026-12-16
updated: 2026-12-20
description: "One or two sentences. Used for the card, <meta>, RSS and Open Graph."
tags:
  - Architecture
  - Local-first
draft: false
---

Body text starts here.
```

`title`, `date` and `description` are required and the build fails without
them. `draft: true` keeps a post out of `dist/`, the index, the feed and the
sitemap. The slug defaults to the filename.

## Markdown features

Parsing is [markdown-it 14](https://github.com/markdown-it/markdown-it)
(CommonMark + tables + typographer) with:

| Capability | Syntax |
| --- | --- |
| Syntax highlighting | Fenced blocks with a language tag — [Shiki](https://shiki.style), dual light/dark themes, zero runtime JavaScript |
| Heading anchors | Automatic on `##` and `###`, with a clickable `#` permalink |
| Footnotes | `Some claim.[^1]` … `[^1]: The source.` |
| Definition lists | `Term` / `: definition` |
| Task lists | `- [x] done` |
| Attributes | `## Heading {#custom-id .class}` |
| Callouts | `:::note`, `:::warning`, `:::takeaway` … `:::` |
| Diagrams | ```` ```mermaid Optional caption ```` fences — [Mermaid](https://mermaid.js.org) rendered to inline SVG at build time |
| Wide tables | Wrapped in a horizontal scroll container automatically |

External links get `target="_blank"` and `rel="noopener noreferrer"`
automatically. Tables of contents, reading time, RSS, the sitemap, `robots.txt`
and JSON-LD are generated from the post itself.

Add a supported language to the `langs` array in `build.mjs` before using it in
a fence; anything unrecognised renders as plain text rather than failing the
build.

## Diagrams

Diagrams are Mermaid source in the post itself, so the Markdown stays readable
and GitHub renders the same diagram when viewing the file:

````markdown
```mermaid This caption appears below the diagram
sequenceDiagram
    participant M as Mei's phone
    participant S as Sam's phone
    M->>S: here is every photo I have
    S->>M: here is mine
```
````

At build time `tools/mermaid.mjs` renders each one to inline SVG with a headless
browser, so the published page runs no client-side JavaScript and never reflows
after paint. Rendering is cached in `.diagram-cache/` by content hash, so only
changed diagrams re-render — one browser launch covers the whole build.

Mermaid bakes its palette into the SVG's own `<style>` block, so the renderer
substitutes `var(--d-*)` custom properties for the colours it emits. That means
a single render serves both light and dark schemes; the values live in
`public/styles.css`.

A local `.svg` referenced as a normal image (`![alt](diagrams/thing.svg)`) is
also inlined as a `<figure>`, for the occasional hand-drawn illustration.

## Commands

```sh
npm ci
npm run build     # Markdown -> dist/
npm run check     # build, then verify every local link and asset resolves
npm run dev       # rebuild on changes to posts/ and public/
npm run serve      # build, then preview on http://127.0.0.1:4173/notes/
```

The preview server binds loopback only; nothing is reachable from outside this
machine. Published content is served by GitHub Pages.

## Layout

```text
build.mjs           Generator: front matter, Markdown, templates, feed, sitemap
site.json           Title, author, origin, base path, portfolio and GitHub links
posts/              One Markdown file per post
public/             styles.css and assets/ copied verbatim into dist/
tools/mermaid.mjs   Build-time Mermaid rendering, theming and caching
tools/serve.mjs     Loopback static preview with base-path handling
tools/check.mjs     Link, asset and metadata checks over dist/
.github/workflows/  Build, check and deploy to GitHub Pages on main
```

## Deployment

GitHub Actions builds `dist/` and deploys it to Pages on every push to `main`.
Set **Settings → Pages → Source** to **GitHub Actions** once.

The site is built for the project path `/notes/`. To move it to a custom
subdomain instead:

1. Add a `CNAME` file to `public/` containing e.g. `notes.harrisonng.dev`.
2. Point that hostname at GitHub Pages with a DNS `CNAME` record to
   `harrisong.github.io.`.
3. Set `basePath` to `/` and `origin` to `https://notes.harrisonng.dev` in
   `site.json`.

`BASE_PATH` and `SITE_ORIGIN` environment variables override `site.json` for
one-off builds.

## Licence

Site code is MIT-licensed; post text is CC BY 4.0. Manrope is served from
`public/assets/` under the SIL Open Font License (`manrope-OFL.txt`).
