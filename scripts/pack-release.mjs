// Build a distributable npm tarball from the plugin package and record its digest.
// On machines where pnpm is not on PATH, pass DSH_READER_PNPM=/path/to/pnpm/bin/pnpm.mjs.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile, copyFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const releaseDir = path.join(root, 'release')
await mkdir(releaseDir, { recursive: true })

const pnpmScript = process.env.DSH_READER_PNPM
const command = pnpmScript ? process.execPath : (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm')
const args = pnpmScript
  ? [pnpmScript, 'pack', '--pack-destination', releaseDir]
  : ['pack', '--pack-destination', releaseDir]
const packed = spawnSync(command, args, {
  cwd: root,
  encoding: 'utf8',
  shell: !pnpmScript && process.platform === 'win32',
})
if (packed.status !== 0) {
  console.error(packed.stdout)
  console.error(packed.stderr)
  console.error('pnpm pack failed. Set DSH_READER_PNPM to the pnpm bin/pnpm.mjs path if pnpm is not on PATH.')
  process.exit(1)
}
const output = `${packed.stdout}\n${packed.stderr}`
const produced = (await readdir(releaseDir)).filter(name => name.endsWith(`-${pkg.version}.tgz`))
const rawName = produced.find(name => name.startsWith(`${pkg.name.replace('@', '').replace('/', '-')}-`)) || produced[0]
if (!rawName) {
  console.error(output)
  throw new Error('pnpm pack did not produce a tarball')
}
const canonical = `dsh-reader-plugin-${pkg.version}.tgz`
const rawPath = path.join(releaseDir, rawName)
const finalPath = path.join(releaseDir, canonical)
if (rawPath !== finalPath) {
  await rm(finalPath, { force: true })
  await copyFile(rawPath, finalPath)
  await rm(rawPath, { force: true })
}

const listing = spawnSync('tar', ['-tzf', finalPath], { encoding: 'utf8' })
if (listing.status !== 0) throw new Error(`tarball listing failed: ${listing.stderr}`)
const files = listing.stdout.split(/\r?\n/).filter(Boolean)
for (const required of ['package/package.json', 'package/dist/index.js', 'package/dist/client.js', 'package/dist/pdfjs/worker.mjs', 'package/cordis.patch.yml', 'package/icon.svg', 'package/README.md', 'package/LICENSE']) {
  if (!files.includes(required)) throw new Error(`tarball is missing ${required}`)
}
if (!files.some(name => /^package\/dist\/pdfjs\/cmaps\/.+\.bcmap$/.test(name))) throw new Error('tarball is missing PDF.js CMaps')
if (!files.some(name => /^package\/dist\/pdfjs\/standard_fonts\/.+\.(pfb|ttf)$/.test(name))) throw new Error('tarball is missing PDF.js standard fonts')
if (!files.some(name => /^package\/dist\/pdfjs\/wasm\/.+\.wasm$/.test(name))) throw new Error('tarball is missing PDF.js WASM decoders')
if (files.some(name => /node_modules|\.env|test-results/.test(name))) throw new Error('tarball contains development-only files')

const bytes = await readFile(finalPath)
const digest = createHash('sha256').update(bytes).digest('hex')
const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt')
let previous = ''
try { previous = await readFile(sumsPath, 'utf8') } catch {}
const lines = previous.split(/\r?\n/).filter(line => line && !line.endsWith(`  ${canonical}`))
lines.push(`${digest}  ${canonical}`)
await writeFile(sumsPath, lines.join('\n') + '\n', 'utf8')

const info = await stat(finalPath)
console.log(`[release] ${canonical} — ${(info.size / 1024).toFixed(1)} KiB`)
console.log(`[release] sha256 ${digest}`)
console.log(`[release] ${files.length} files in tarball`)
