#!/usr/bin/env node
// Static blog generator: Markdown -> HTML, no framework, no client-side rendering.
// Usage: node build.mjs [--watch]

import { mkdir, readdir, readFile, rm, writeFile, cp, stat } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import matter from 'gray-matter'
import MarkdownIt from 'markdown-it'
import anchor from 'markdown-it-anchor'
import attrs from 'markdown-it-attrs'
import container from 'markdown-it-container'
import deflist from 'markdown-it-deflist'
import footnote from 'markdown-it-footnote'
import taskLists from 'markdown-it-task-lists'
import { createHighlighter } from 'shiki'

import { findMermaidSources, renderMermaid } from './tools/mermaid.mjs'

const root = path.dirname(fileURLToPath(import.meta.url))
const POSTS_DIR = path.join(root, 'posts')
const PUBLIC_DIR = path.join(root, 'public')
const OUT_DIR = path.join(root, 'dist')
const DIAGRAM_CACHE = path.join(root, '.diagram-cache')

const site = JSON.parse(await readFile(path.join(root, 'site.json'), 'utf8'))
const BASE = (process.env.BASE_PATH ?? site.basePath ?? '/').replace(/\/*$/, '/')
const ORIGIN = (process.env.SITE_ORIGIN ?? site.origin).replace(/\/+$/, '')
const author = { '@type': 'Person', '@id': `${site.portfolio}#person`, name: site.author, url: site.portfolio }

/* ---------------------------------------------------------------- markdown */

const highlighter = await createHighlighter({
  themes: ['github-light', 'github-dark'],
  langs: [
    'bash', 'json', 'kotlin', 'swift', 'typescript', 'javascript', 'tsx',
    'html', 'css', 'python', 'yaml', 'toml', 'sql', 'diff', 'text', 'ini',
  ],
})

const KNOWN_LANGS = new Set(highlighter.getLoadedLanguages())

const md = MarkdownIt({
  html: true,
  linkify: true,
  typographer: true,
  breaks: false,
  highlight(code, lang) {
    if (lang === 'mermaid') return '' // handled by the fence rule below
    const language = KNOWN_LANGS.has(lang) ? lang : 'text'
    return highlighter.codeToHtml(code, {
      lang: language,
      themes: { light: 'github-light', dark: 'github-dark' },
      defaultColor: false,
      colorReplacements: { '#fff': 'transparent', '#ffffff': 'transparent', '#24292e': 'inherit' },
    })
  },
})

// Mermaid fences are replaced with the SVG pair rendered before this pass. The
// caption, if any, is the text after the language tag: ```mermaid A caption
const diagrams = new Map()
const defaultFence = md.renderer.rules.fence
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const [lang, ...rest] = token.info.trim().split(/\s+/)
  if (lang !== 'mermaid') return defaultFence(tokens, idx, options, env, self)

  const source = token.content.trimEnd()
  const svg = diagrams.get(source)
  if (!svg) throw new Error(`mermaid diagram was not pre-rendered:\n${source.slice(0, 80)}`)

  const caption = rest.join(' ')
  return `<figure class="diagram"${caption ? ` role="group" aria-label="${escapeHtml(caption)}"` : ''}>`
    + svg
    + (caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '')
    + '</figure>'
}

md.use(attrs)
md.use(deflist)
md.use(footnote)
md.use(taskLists, { label: true, labelAfter: true })
md.use(anchor, {
  level: [2, 3],
  slugify: slug,
  permalink: anchor.permalink.linkInsideHeader({
    symbol: '<span aria-hidden="true">#</span>',
    placement: 'after',
    class: 'heading-anchor',
    ariaHidden: false,
  }),
})

for (const name of ['note', 'warning', 'takeaway']) {
  md.use(container, name, {
    render: (tokens, idx) =>
      tokens[idx].nesting === 1
        ? `<aside class="callout callout-${name}"><p class="callout-label">${name}</p>\n`
        : '</aside>\n',
  })
}

// External links open in a new tab and never leak the referrer's path.
const defaultLinkOpen = md.renderer.rules.link_open ?? ((t, i, o, e, s) => s.renderToken(t, i, o))
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const href = tokens[idx].attrGet('href') ?? ''
  if (/^https?:\/\//i.test(href) && !href.startsWith(ORIGIN)) {
    tokens[idx].attrSet('target', '_blank')
    tokens[idx].attrSet('rel', 'noopener noreferrer')
  }
  return defaultLinkOpen(tokens, idx, options, env, self)
}

// A local .svg written as an image becomes an inline <figure>, so diagrams
// inherit the page's colours (including dark mode) instead of being flat bitmaps.
const defaultImage = md.renderer.rules.image ?? ((t, i, o, e, s) => s.renderToken(t, i, o))
md.renderer.rules.image = (tokens, idx, options, env, self) => {
  const token = tokens[idx]
  const src = token.attrGet('src') ?? ''
  const caption = token.content

  if (/\.svg$/i.test(src) && !/^(https?:)?\/\//i.test(src)) {
    const file = path.join(PUBLIC_DIR, src.replace(/^\/+/, ''))
    if (existsSync(file)) {
      const svg = readFileSync(file, 'utf8')
        .replace(/<\?xml[^>]*\?>\s*/i, '')
        .replace(/<svg\b/i, `<svg role="img" aria-label="${escapeHtml(caption)}"`)
      return `<figure class="diagram">${svg}${caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : ''}</figure>`
    }
    throw new Error(`diagram not found: public/${src.replace(/^\/+/, '')}`)
  }

  return defaultImage(tokens, idx, options, env, self)
}

// Tables get a scroll container so wide comparisons stay readable on phones.
md.renderer.rules.table_open = () => '<div class="table-scroll">\n<table>\n'
md.renderer.rules.table_close = () => '</table>\n</div>\n'

/* ----------------------------------------------------------------- helpers */

function slug(value) {
  return String(value)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c])
}

function url(relative = '') {
  return `${BASE}${String(relative).replace(/^\/+/, '')}`
}

function absolute(relative = '') {
  return `${ORIGIN}${url(relative)}`
}

function formatDate(value) {
  return new Date(`${value}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}

function readingTime(markdown) {
  const words = markdown.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter(Boolean).length
  return Math.max(1, Math.round(words / 220))
}

function tableOfContents(markdown) {
  const entries = []
  let fenced = false
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced) continue
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const text = match[2].replace(/`/g, '').replace(/\[(.+?)\]\(.+?\)/g, '$1')
    entries.push({ depth: match[1].length, text, id: slug(text) })
  }
  return entries
}

/* --------------------------------------------------------------- templates */

function layout({ title, description, body, canonical, pageClass = '', jsonLd, ogType = 'website' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f8f7f2" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#101b1a" media="(prefers-color-scheme: dark)">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<meta property="og:type" content="${ogType}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
<meta property="og:site_name" content="${escapeHtml(site.title)}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="${url('assets/favicon.svg')}" type="image/svg+xml">
<link rel="alternate" type="application/rss+xml" title="${escapeHtml(site.title)}" href="${url('feed.xml')}">
<link rel="preload" href="${url('assets/manrope-latin.woff2')}" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${url('styles.css')}">
${jsonLd ? `<script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>` : ''}
</head>
<body class="${pageClass}">
<a class="skip-link" href="#main">Skip to content</a>

<header class="site-header shell">
  <a class="brand" href="${url()}" aria-label="${escapeHtml(site.title)}, home">
    <span class="monogram" aria-hidden="true">cmn<span>.</span></span>
    <span class="brand-name">${escapeHtml(site.title)}</span>
  </a>
  <nav aria-label="Main navigation">
    <a href="${url()}">Notes</a>
    <a href="${escapeHtml(site.portfolio)}">Portfolio</a>
    <a class="nav-contact" href="${escapeHtml(site.github)}">GitHub <span aria-hidden="true">↗</span></a>
  </nav>
</header>

<main id="main" tabindex="-1">
${body}
</main>

<footer class="site-footer shell">
  <p>© <span id="year">${new Date().getUTCFullYear()}</span> ${escapeHtml(site.author)}</p>
  <nav aria-label="Footer">
    <a href="${escapeHtml(site.portfolio)}">harrisonng.dev</a>
    <a href="${escapeHtml(site.github)}">GitHub</a>
    <a href="${url('feed.xml')}">RSS</a>
    <a href="${url('sitemap.xml')}">Sitemap</a>
  </nav>
</footer>
</body>
</html>
`
}

function postCard(post) {
  return `<article class="post-card">
  <p class="eyebrow">${post.inferencePart ? `Part ${post.inferencePart} · ` : ''}<time datetime="${post.date}">${formatDate(post.date)}</time> · ${post.readingTime} min read</p>
  <h3><a href="${url(`posts/${post.slug}/`)}">${escapeHtml(post.title)}</a></h3>
  <p class="post-card-summary">${escapeHtml(post.description)}</p>
  <ul class="tag-row">${post.tags.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>
  <a class="text-link" href="${url(`posts/${post.slug}/`)}">Read the deep dive <span aria-hidden="true">→</span></a>
</article>`
}

function indexPage(posts, series) {
  const body = `<section class="hero shell" aria-labelledby="hero-title">
  <div class="hero-copy">
    <p class="eyebrow"><span class="small-cross" aria-hidden="true">✳</span> ENGINEERING NOTES</p>
    <h1 id="hero-title">Deep dives on<br><span>systems I build.</span></h1>
    <p class="hero-description">${escapeHtml(site.description)}</p>
    <div class="hero-actions">
      <a class="button button-primary" href="#writing">Read the latest <span aria-hidden="true">↓</span></a>
      <a class="text-link" href="${escapeHtml(site.portfolio)}">Back to portfolio <span aria-hidden="true">↗</span></a>
    </div>
  </div>
</section>

<section class="writing-section shell" id="writing" aria-labelledby="writing-title">
  <div class="section-heading">
    <div>
      <p class="eyebrow">ARCHIVE</p>
      <h2 id="writing-title">${posts.length} ${posts.length === 1 ? 'post' : 'posts'}</h2>
    </div>
    <a class="text-link" href="${url('feed.xml')}">Subscribe by RSS <span aria-hidden="true">↗</span></a>
  </div>
  ${series.length ? `<h3 id="distributed-inference">Distributed inference: a reading guide</h3>
  <p>Start by following a single chat request. Then see how workers become eligible, how the gateway chooses between them, what changes when one dies, and how to interpret the measurements.</p>
  <div class="post-grid">${series.map(postCard).join('\n')}</div>
  <h3>Other engineering notes</h3>` : ''}
  <div class="post-grid">${posts.filter(p => !p.inferencePart).map(postCard).join('\n')}</div>
</section>`

  return layout({
    title: `Engineering Notes — ${site.author}`,
    description: site.description,
    canonical: absolute(),
    body,
    pageClass: 'page-index',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Blog',
      '@id': `${absolute()}#blog`,
      name: `Engineering Notes — ${site.author}`,
      description: site.description,
      url: absolute(),
      author,
    },
  })
}

function postPage(post, posts, series) {
  const index = series.indexOf(post)
  const adjacentLink = (direction, article) => article ? `<p><a href="${url(`posts/${article.slug}/`)}">${direction}: ${escapeHtml(article.title)}</a><br>${escapeHtml(article.description)}</p>` : ''
  const others = posts.filter((p) => p.slug !== post.slug).slice(0, 2)
  const toc = post.toc.length > 2
    ? `<nav class="toc" aria-labelledby="toc-title">
  <p class="eyebrow" id="toc-title">CONTENTS</p>
  <ol>${post.toc.map((e) => `<li class="toc-depth-${e.depth}"><a href="#${e.id}">${escapeHtml(e.text)}</a></li>`).join('')}</ol>
</nav>`
    : ''

  const body = `<article class="post shell">
  <header class="post-header">
    <p class="eyebrow"><a href="${url()}">Notes</a> <span aria-hidden="true">/</span> ${escapeHtml(post.tags[0] ?? 'Notes')}</p>
    <h1>${escapeHtml(post.title)}</h1>
    <p class="post-lede">${escapeHtml(post.description)}</p>
    ${index >= 0 ? `<p class="post-meta"><a href="${url()}#distributed-inference">Distributed inference series</a> · Part ${index + 1} of ${series.length}</p>` : ''}
    <p class="post-meta">
      <time datetime="${post.date}">${formatDate(post.date)}</time>
      <span aria-hidden="true">·</span> ${post.readingTime} min read
      <span aria-hidden="true">·</span> <a href="${escapeHtml(site.portfolio)}" rel="author">${escapeHtml(site.author)}</a>
    </p>
    <ul class="tag-row">${post.tags.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>
  </header>

  <div class="post-layout">
    ${toc}
    <div class="prose">
${post.html}
${index >= 0 ? `<nav aria-label="Series navigation"><h2>Continue the series</h2>
${adjacentLink('Previous', series[index - 1])}${adjacentLink('Next', series[index + 1])}
<p><a href="${url()}#distributed-inference">See the full reading guide</a></p></nav>` : ''}
    </div>
  </div>
</article>

${others.length && index < 0 ? `<section class="shell more-reading" aria-labelledby="more-title">
  <div class="section-heading"><div><p class="eyebrow">KEEP READING</p><h2 id="more-title">More posts</h2></div></div>
  <div class="post-grid">${others.map(postCard).join('\n')}</div>
</section>` : ''}`

  return layout({
    title: `${post.title} — ${site.title}`,
    description: post.description,
    canonical: absolute(`posts/${post.slug}/`),
    body,
    pageClass: 'page-post',
    ogType: 'article',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: post.title,
      description: post.description,
      datePublished: post.date,
      dateModified: post.updated ?? post.date,
      author,
      isPartOf: { '@id': `${absolute()}#blog` },
      mainEntityOfPage: absolute(`posts/${post.slug}/`),
      keywords: post.tags.join(', '),
    },
  })
}

function feed(posts) {
  const items = posts.map((post) => `    <item>
      <title>${escapeHtml(post.title)}</title>
      <link>${absolute(`posts/${post.slug}/`)}</link>
      <guid isPermaLink="true">${absolute(`posts/${post.slug}/`)}</guid>
      <pubDate>${new Date(`${post.date}T09:00:00Z`).toUTCString()}</pubDate>
      <description>${escapeHtml(post.description)}</description>
    </item>`).join('\n')

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeHtml(site.title)}</title>
    <link>${absolute()}</link>
    <description>${escapeHtml(site.description)}</description>
    <language>en</language>
    <atom:link href="${absolute('feed.xml')}" rel="self" type="application/rss+xml"/>
${items}
  </channel>
</rss>
`
}

function sitemap(posts) {
  const urls = [absolute(), ...posts.map((p) => absolute(`posts/${p.slug}/`))]
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${u}</loc></url>`).join('\n')}
</urlset>
`
}

/* ------------------------------------------------------------------- build */

async function loadPosts() {
  const files = (await readdir(POSTS_DIR)).filter((f) => f.endsWith('.md'))
  const posts = []

  const parsed = []
  for (const file of files) {
    const raw = await readFile(path.join(POSTS_DIR, file), 'utf8')
    parsed.push({ file, ...matter(raw) })
  }

  // Rendering Mermaid needs a browser, so do it once up front for every post
  // rather than lazily inside markdown-it's synchronous renderer.
  const sources = [...new Set(parsed.flatMap(({ content }) => findMermaidSources(content)))]
  if (sources.length > 0) {
    const started = Date.now()
    const svgs = await renderMermaid(sources, { cacheDir: DIAGRAM_CACHE, projectRoot: root })
    for (const [source, svg] of svgs) diagrams.set(source, svg)
    console.log(`rendered ${sources.length} diagram(s) in ${Date.now() - started}ms`)
  }

  for (const { file, data, content } of parsed) {
    for (const field of ['title', 'date', 'description']) {
      if (!data[field]) throw new Error(`posts/${file}: missing required front matter "${field}"`)
    }
    // YAML parses a bare 2026-12-16 into a Date; normalise both forms to YYYY-MM-DD.
    const isoDate = (value) =>
      value instanceof Date ? value.toISOString().slice(0, 10) : String(value).trim()

    data.date = isoDate(data.date)
    if (data.updated) data.updated = isoDate(data.updated)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data.date)) {
      throw new Error(`posts/${file}: date must be YYYY-MM-DD, got "${data.date}"`)
    }
    if (data.draft === true) continue

    posts.push({
      slug: data.slug ?? slug(file.replace(/\.md$/, '')),
      title: data.title,
      date: String(data.date),
      inferencePart: data.inferencePart,
      updated: data.updated ? String(data.updated) : undefined,
      description: data.description,
      tags: Array.isArray(data.tags) ? data.tags : [],
      readingTime: readingTime(content),
      toc: tableOfContents(content),
      // A lone image is wrapped in <p> by markdown-it; <figure> may not live there.
      html: md.render(content)
        .replace(/<p>(<figure class="diagram")/g, '$1')
        .replace(/<\/figure><\/p>/g, '</figure>'),
    })
  }

  return posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

async function build() {
  const started = Date.now()
  await rm(OUT_DIR, { recursive: true, force: true })
  await mkdir(OUT_DIR, { recursive: true })

  const posts = await loadPosts()
  if (posts.length === 0) throw new Error('No publishable posts found in posts/')

  const series = posts.filter(p => p.inferencePart).sort((a, b) => a.inferencePart - b.inferencePart)
  await writeFile(path.join(OUT_DIR, 'index.html'), indexPage(posts, series))
  for (const post of posts) {
    const dir = path.join(OUT_DIR, 'posts', post.slug)
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'index.html'), postPage(post, posts, series))
  }

  await writeFile(path.join(OUT_DIR, 'feed.xml'), feed(posts))
  const articleLinks = posts.map((post) => `- [${post.title}](${absolute(`posts/${post.slug}/`)}): ${post.description}`)
  await writeFile(path.join(OUT_DIR, 'llms.txt'), [
    `# Engineering Notes by ${site.author}`, '', `> ${site.description}`, '',
    '## Articles', '', ...articleLinks, '', '## Related pages', '',
    `- [Author portfolio](${site.portfolio})`, `- [RSS feed](${absolute('feed.xml')})`, '',
  ].join('\n'))
  await writeFile(path.join(OUT_DIR, 'sitemap.xml'), sitemap(posts))
  await writeFile(path.join(OUT_DIR, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${absolute('sitemap.xml')}\n`)
  await writeFile(path.join(OUT_DIR, '.nojekyll'), '')
  await writeFile(path.join(OUT_DIR, '404.html'), layout({
    title: `Not found — ${site.title}`,
    description: 'That page does not exist.',
    canonical: absolute('404.html'),
    pageClass: 'page-post',
    body: `<section class="shell not-found"><p class="eyebrow">404</p><h1>That page moved on.</h1>
    <p class="hero-description">Try the <a href="${url()}">writing index</a> or the <a href="${escapeHtml(site.portfolio)}">portfolio</a>.</p></section>`,
  }))

  if (existsSync(PUBLIC_DIR)) {
    await cp(PUBLIC_DIR, OUT_DIR, { recursive: true })
  }

  const built = posts.map((p) => `posts/${p.slug}/`).join(', ')
  console.log(`built ${posts.length} post(s) in ${Date.now() - started}ms -> dist/ (${built})`)
}

await build()

if (process.argv.includes('--watch')) {
  const { watch } = await import('node:fs')
  let timer
  for (const dir of [POSTS_DIR, PUBLIC_DIR]) {
    if (!existsSync(dir)) continue
    watch(dir, { recursive: true }, () => {
      clearTimeout(timer)
      timer = setTimeout(() => build().catch((error) => console.error(error.message)), 80)
    })
  }
  console.log('watching posts/ and public/ — serve dist/ with: npx serve dist')
  await new Promise(() => {})
}
