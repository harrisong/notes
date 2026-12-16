#!/usr/bin/env node
// Local preview only. Binds loopback so the preview is never reachable off this machine;
// published content is served by GitHub Pages, not by this script.

import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const site = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(path.join(root, '..', 'site.json'), 'utf8')))
const BASE = (process.env.BASE_PATH ?? site.basePath ?? '/').replace(/\/*$/, '/')
const HOST = '127.0.0.1'
const PORT = Number(process.env.PORT ?? 4173)

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
}

async function resolve(pathname) {
  // Strip the deployed base path, then confine every lookup to dist/.
  let relative = decodeURIComponent(pathname)
  if (BASE !== '/' && relative.startsWith(BASE)) relative = relative.slice(BASE.length)
  const candidate = path.join(root, path.normalize(relative).replace(/^(\.\.(\/|\\|$))+/, ''))
  if (!candidate.startsWith(root)) return null

  for (const file of [candidate, path.join(candidate, 'index.html')]) {
    try {
      if ((await stat(file)).isFile()) return file
    } catch {}
  }
  return null
}

const server = http.createServer(async (request, response) => {
  const { pathname } = new URL(request.url, `http://${HOST}:${PORT}`)
  const file = await resolve(pathname)

  if (!file) {
    response.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<h1>404</h1><p>Not in dist/. Run <code>npm run build</code>.</p>')
    return
  }

  response.writeHead(200, {
    'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  })
  createReadStream(file).pipe(response)
})

server.listen(PORT, HOST, () => {
  console.log(`preview: http://${HOST}:${PORT}${BASE}`)
})
