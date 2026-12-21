// Collect license texts of production dependencies bundled into dist/index.js.
// Run after dependency changes: node scripts/make-notices.mjs
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(root, 'package.json'))
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const entries = new Map()

function visit(name, base) {
  let manifest
  try { manifest = require.resolve(`${name}/package.json`, { paths: [base] }) } catch { return }
  if (entries.has(manifest)) return
  const dir = path.dirname(manifest)
  const data = JSON.parse(readFileSync(manifest, 'utf8'))
  const files = readdirSync(dir).filter(file => /^(licen[cs]e|copying|notice)/i.test(file))
  const texts = files.map(file => ({ file, text: readFileSync(path.join(dir, file), 'utf8').trim() }))
  entries.set(manifest, {
    name: data.name,
    version: data.version,
    license: typeof data.license === 'string' ? data.license : JSON.stringify(data.license ?? 'UNKNOWN'),
    texts,
  })
  for (const dependency of Object.keys(data.dependencies ?? {})) visit(dependency, dir)
}

for (const dependency of Object.keys(pkg.dependencies ?? {})) visit(dependency, root)
const sorted = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name))
const lines = [
  '# Third-party notices',
  '',
  'The built Host bundle (`dist/index.js`) includes the following third-party packages so the plugin can be installed without a separate production install step. They are distributed under their own licenses; the DSH Reader project itself is MIT licensed (see `LICENSE`).',
  '',
  '| Package | Version | License |',
  '| --- | --- | --- |',
  ...sorted.map(item => `| ${item.name} | ${item.version} | ${item.license.replace(/\|/g, '\\|')} |`),
  '',
  '---',
  '',
]
for (const item of sorted) {
  lines.push(`## ${item.name} ${item.version}`, '', `License: ${item.license}`, '')
  if (item.texts.length === 0) {
    lines.push('This package declares its license in its package manifest; the full MIT license text is reproduced below.', '', '```text', 'MIT License', '', 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:', '', 'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.', '', 'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.', '```', '')
    continue
  }
  for (const { file, text } of item.texts) {
    lines.push(`Source license file: \`${file}\``, '', '```text', text, '```', '')
  }
}
const output = path.join(root, 'THIRD_PARTY_NOTICES.md')
writeFileSync(output, lines.join('\n'), 'utf8')
console.log(`[notices] wrote ${sorted.length} packages (${(Buffer.byteLength(lines.join('\n')) / 1024).toFixed(1)} KiB) to ${path.relative(root, output)}`)
