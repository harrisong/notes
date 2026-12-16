// Build-time Mermaid rendering.
//
// Diagrams are written as ```mermaid fences inside a post, so the Markdown stays
// portable (GitHub renders the same source). At build time each one becomes
// inline SVG, so the published page needs no client-side JavaScript and never
// reflows after paint.
//
// Mermaid bakes its palette into the SVG's own <style> block and nowhere else,
// which means the rendered colours can be swapped for CSS custom properties.
// One render then serves both colour schemes.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Each entry is a role Mermaid colours, the placeholder hex it renders with, and
// the CSS variable the published SVG refers to instead. The hexes only need to
// be distinct; styles.css decides what they actually look like.
const PALETTE = {
  surface: '#fffefa',
  surfaceAlt: '#f1efe6',
  background: '#f8f7f2',
  ink: '#183b3a',
  muted: '#606c68',
  border: '#9aa79a',
  borderAlt: '#dedfd5',
  accent: '#ad4b2a',
}

// Colours Mermaid derives on its own rather than taking from themeVariables.
const DERIVED = {
  '#0b0b0b': 'muted', // flowchart arrowheads
  '#000000': 'ink',
  '#07080d': 'ink', // error text, never rendered here
}

const FONT_STACK = "'Manrope', system-ui, sans-serif"

const THEME_VARIABLES = {
  primaryColor: PALETTE.surface,
  primaryTextColor: PALETTE.ink,
  primaryBorderColor: PALETTE.border,
  secondaryColor: PALETTE.surfaceAlt,
  secondaryBorderColor: PALETTE.border,
  secondaryTextColor: PALETTE.ink,
  tertiaryColor: PALETTE.background,
  tertiaryBorderColor: PALETTE.borderAlt,
  tertiaryTextColor: PALETTE.ink,
  lineColor: PALETTE.muted,
  textColor: PALETTE.ink,
  mainBkg: PALETTE.surface,
  nodeBorder: PALETTE.border,
  nodeTextColor: PALETTE.ink,
  clusterBkg: PALETTE.surfaceAlt,
  clusterBorder: PALETTE.borderAlt,
  titleColor: PALETTE.ink,
  edgeLabelBackground: PALETTE.background,
  actorBkg: PALETTE.ink,
  actorBorder: PALETTE.ink,
  actorTextColor: PALETTE.background,
  actorLineColor: PALETTE.border,
  signalColor: PALETTE.muted,
  signalTextColor: PALETTE.ink,
  labelBoxBkgColor: PALETTE.surface,
  labelBoxBorderColor: PALETTE.accent,
  labelTextColor: PALETTE.accent,
  loopTextColor: PALETTE.ink,
  noteBkgColor: PALETTE.surfaceAlt,
  noteBorderColor: PALETTE.accent,
  noteTextColor: PALETTE.ink,
  activationBkgColor: PALETTE.accent,
  activationBorderColor: PALETTE.accent,
  sequenceNumberColor: PALETTE.background,
}

const CONFIG = {
  theme: 'base',
  themeVariables: THEME_VARIABLES,
  fontFamily: FONT_STACK,
  flowchart: { curve: 'basis', padding: 16, nodeSpacing: 44, rankSpacing: 52, wrappingWidth: 240, useMaxWidth: true },
  sequence: {
    useMaxWidth: true,
    diagramMarginX: 10,
    diagramMarginY: 14,
    actorMargin: 100,
    boxMargin: 12,
    mirrorActors: false,
  },
}

function clean(svg) {
  let out = svg
    .replace(/<\?xml[^>]*\?>\s*/i, '')
    .replace(/<!DOCTYPE[^>]*>\s*/i, '')
    // A ~160 KB base64 web font the page already provides itself.
    .replace(/@font-face\s*\{[\s\S]*?\}/g, '')
    .replace(/background-color:\s*white;?/gi, '')
    .replace(/"Recursive Variable",\s*/g, '')
    .replace(/font-family:\s*"?Recursive Variable"?/g, `font-family:${FONT_STACK}`)

  // Swap the placeholder palette for variables so one SVG serves both schemes.
  for (const [role, hex] of Object.entries(PALETTE)) {
    out = out.replaceAll(hex, `var(--d-${role.toLowerCase()}, ${hex})`)
  }
  for (const [hex, role] of Object.entries(DERIVED)) {
    out = out.replaceAll(hex, `var(--d-${role}, ${hex})`)
  }

  return out.replace(/<svg\b/i, '<svg class="mermaid"').trim()
}

function resolveBrowser() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) return process.env.PUPPETEER_EXECUTABLE_PATH
  for (const candidate of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null // fall back to Puppeteer's own download
}

/**
 * Render Mermaid sources to inline SVG, cached by content hash so an unchanged
 * diagram never launches a browser again.
 *
 * @param {string[]} sources unique Mermaid definitions
 * @param {{cacheDir: string, projectRoot: string}} options
 * @returns {Promise<Map<string, string>>} source -> inline SVG
 */
export async function renderMermaid(sources, { cacheDir, projectRoot }) {
  const rendered = new Map()
  if (sources.length === 0) return rendered

  await mkdir(cacheDir, { recursive: true })
  const fingerprint = JSON.stringify(CONFIG) + FONT_STACK
  const keyFor = (source) =>
    createHash('sha256').update(`${fingerprint}\u0000${source}`).digest('hex').slice(0, 16)

  const pending = []
  for (const source of sources) {
    const cached = path.join(cacheDir, `${keyFor(source)}.svg`)
    if (existsSync(cached)) rendered.set(source, await readFile(cached, 'utf8'))
    else pending.push(source)
  }
  if (pending.length === 0) return rendered

  const binary = path.join(projectRoot, 'node_modules', '.bin', 'mmdc')
  if (!existsSync(binary)) {
    throw new Error('mermaid-cli is not installed — run `npm ci` before building')
  }

  // One browser launch renders every outstanding diagram.
  const browser = resolveBrowser()
  const work = await mkdtemp(path.join(os.tmpdir(), 'mermaid-'))
  try {
    await writeFile(path.join(work, 'config.json'), JSON.stringify(CONFIG))
    await writeFile(
      path.join(work, 'in.md'),
      pending.map((source) => `\`\`\`mermaid\n${source}\n\`\`\``).join('\n\n'),
    )
    await writeFile(
      path.join(work, 'puppeteer.json'),
      JSON.stringify({ args: ['--no-sandbox', '--disable-dev-shm-usage'] }),
    )

    await run(
      binary,
      ['-i', 'in.md', '-o', 'out.md', '-c', 'config.json', '-p', 'puppeteer.json', '-b', 'transparent'],
      { cwd: work, env: { ...process.env, ...(browser ? { PUPPETEER_EXECUTABLE_PATH: browser } : {}) } },
    )

    // mmdc emits out-1.svg, out-2.svg … in the order the fences appeared.
    const produced = (await readdir(work))
      .filter((name) => /^out-\d+\.svg$/.test(name))
      .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))

    if (produced.length !== pending.length) {
      throw new Error(`mermaid rendered ${produced.length} of ${pending.length} diagrams`)
    }

    for (const [index, source] of pending.entries()) {
      const svg = clean(await readFile(path.join(work, produced[index]), 'utf8'))
      rendered.set(source, svg)
      await writeFile(path.join(cacheDir, `${keyFor(source)}.svg`), svg)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }

  return rendered
}

export function findMermaidSources(markdown) {
  const sources = new Set()
  // The language tag may be followed by a caption: ```mermaid A caption here
  const fence = /^[ \t]*(?:```|~~~)[ \t]*mermaid\b[^\n]*\n([\s\S]*?)^[ \t]*(?:```|~~~)[ \t]*$/gm
  for (const match of markdown.matchAll(fence)) sources.add(match[1].trimEnd())
  return [...sources]
}
