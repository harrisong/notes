#!/usr/bin/env node
// Post-build checks: every local link and asset reference in dist/ resolves to a real file.

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const dist = path.join(root, 'dist')
const site = JSON.parse(await readFile(path.join(root, 'site.json'), 'utf8'))
const BASE = (process.env.BASE_PATH ?? site.basePath ?? '/').replace(/\/*$/, '/')

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

async function exists(target) {
  for (const candidate of [target, path.join(target, 'index.html')]) {
    try {
      if ((await stat(candidate)).isFile()) return true
    } catch {}
  }
  return false
}

const files = await walk(dist)
const pages = files.filter((f) => f.endsWith('.html'))
const problems = []

for (const page of pages) {
  const html = await readFile(page, 'utf8')
  const filename = path.relative(dist, page)
  if (/^google[0-9a-f]+\.html$/.test(filename)) {
    if (html.trim() !== `google-site-verification: ${filename}`) {
      problems.push(`${filename}: invalid Google site verification content`)
    }
    continue
  }
  const references = [...html.matchAll(/(?:href|src)="([^"#]+)"/g)].map((m) => m[1])

  for (const reference of references) {
    if (/^(https?:|mailto:|data:|peerphotos:)/i.test(reference)) continue
    if (!reference.startsWith('/')) continue
    if (!reference.startsWith(BASE)) {
      problems.push(`${path.relative(dist, page)} -> ${reference} (outside base path ${BASE})`)
      continue
    }
    const target = path.join(dist, reference.slice(BASE.length))
    if (!(await exists(target))) problems.push(`${path.relative(dist, page)} -> ${reference} (missing)`)
  }

  if (!/<title>[^<]+<\/title>/.test(html)) problems.push(`${path.relative(dist, page)}: empty <title>`)
  if (!/<meta name="description" content="[^"]+"/.test(html)) {
    problems.push(`${path.relative(dist, page)}: empty description`)
  }
}

for (const required of ['index.html', 'feed.xml', 'sitemap.xml', 'llms.txt', 'styles.css', '.nojekyll', '404.html']) {
  if (!files.some((f) => path.relative(dist, f) === required)) problems.push(`missing output: ${required}`)
}

if (problems.length > 0) {
  console.error(`${problems.length} problem(s):`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log(`checked ${pages.length} page(s) and ${files.length} output file(s): all links resolve`)
