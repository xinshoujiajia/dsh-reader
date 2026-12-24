// Verify the built DSH bundle before installation or release.
import { readFile, readdir, stat, access } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { createRequire } from 'node:module'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const errors = []
const notes = []
const fail = message => errors.push(message)
const ensure = async (rel, label = rel) => {
  try {
    await access(path.join(root, rel), fsConstants.R_OK)
  } catch {
    fail(`missing required file: ${label}`)
  }
}

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
if (pkg.name !== '@dsh-reader/plugin') fail('unexpected package name')
if (!pkg.dsh?.bundle?.patch) fail('package.json lacks dsh.bundle.patch')
if (!pkg.dsh?.client || pkg.dsh.client.platform !== 'web') fail('package.json lacks dsh.client.web declaration')
if (!pkg.exports?.['.'] || !pkg.exports?.['./client']) fail('package exports must expose . and ./client')
if (!pkg.exports?.['./icon'] || !pkg.exports?.['./locale/*.json']) fail('package exports must expose ./icon and ./locale/*.json')
if (!pkg.engines?.dsh) fail('package.json lacks engines.dsh')

await ensure('dist/index.js', 'Host bundle dist/index.js (run pnpm build)')
await ensure('dist/client.js', 'Client bundle dist/client.js (run pnpm build)')
await ensure('dist/pdfjs/worker.mjs', 'PDF.js worker dist/pdfjs/worker.mjs (run pnpm build)')
if (typeof pkg.dependencies?.['pdfjs-dist'] !== 'string') fail('package.json must declare pdfjs-dist as a runtime dependency')
for (const [dir, pattern, label] of [
  ['cmaps', /\.bcmap$/i, 'CMaps'],
  ['standard_fonts', /\.(pfb|ttf|otf|ttc)$/i, 'standard fonts'],
  ['wasm', /\.wasm$/i, 'WASM decoders'],
]) {
  let entries = []
  try {
    entries = await readdir(path.join(root, 'dist', 'pdfjs', dir))
  } catch {
    fail(`missing PDF.js ${label} directory dist/pdfjs/${dir}`)
    continue
  }
  if (!entries.some(name => pattern.test(name))) fail(`dist/pdfjs/${dir} contains no ${label}`)
}
try {
  const worker = await stat(path.join(root, 'dist', 'pdfjs', 'worker.mjs'))
  if (!worker.isFile() || worker.size < 100 * 1024) fail('dist/pdfjs/worker.mjs looks incomplete')
} catch {
  // The ensure() call above already reported the missing worker.
}
await ensure('cordis.patch.yml')
await ensure('icon.svg')
await ensure('locale/zh.json')
await ensure('locale/en.json')
for (const file of ['README.md', 'README.en.md', 'LICENSE', 'CHANGELOG.md']) await ensure(file)

// Locale metadata and icon constraints.
for (const locale of ['zh', 'en']) {
  try {
    const data = JSON.parse(await readFile(path.join(root, 'locale', `${locale}.json`), 'utf8'))
    if (!data.meta?.title || !data.meta?.description) fail(`locale/${locale}.json needs meta.title and meta.description`)
    if (data.meta.detail) {
      await ensure(data.meta.detail, `locale/${locale}.json meta.detail target`)
    }
  } catch (error) {
    fail(`invalid locale/${locale}.json: ${error.message}`)
  }
}
try {
  const icon = await readFile(path.join(root, 'icon.svg'))
  if (icon.byteLength > 256 * 1024) fail('icon.svg exceeds 256 KiB')
  const text = icon.toString('utf8')
  if (!/<svg[\s>]/.test(text) || !/viewBox=/.test(text)) fail('icon.svg is not a self-contained SVG with viewBox')
  if (/<script|<foreignObject|onload=|onclick=|<style/i.test(text)) fail('icon.svg contains disallowed active content')
} catch (error) {
  fail(`cannot verify icon.svg: ${error.message}`)
}

// Load the Host bundle as ESM and check exports without starting DSH.
try {
  const hostUrl = pathToFileURL(path.join(root, 'dist', 'index.js')).href + `?t=${Date.now()}`
  const host = await import(hostUrl)
  if (typeof host.apply !== 'function') fail('Host bundle must export apply(ctx, config)')
  if (!Array.isArray(host.inject)) fail('Host bundle must export inject array')
  notes.push(`Host exports: ${Object.keys(host).sort().join(', ')}`)
} catch (error) {
  fail(`Host bundle failed to load: ${error.stack || error.message}`)
}

// Load the Client bundle exactly as the DSH module loader will, without a browser.
try {
  const source = await readFile(path.join(root, 'dist', 'client.js'), 'utf8')
  let definition
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: 'dist/client.js', timeout: 5000 })
  if (!definition) fail('Client bundle did not call window.__ModuleLoader__.load')
  else {
    if (definition.id !== pkg.name) fail(`Client module id ${definition.id} must equal package name ${pkg.name}`)
    if (typeof definition.factory !== 'function') fail('Client module factory is missing')
    const plugin = definition.factory((id) => {
      if (id === 'react') return require('react')
      throw new Error(`Client bundle attempted to require non-external module: ${id}`)
    })
    if (typeof plugin?.apply !== 'function' || !Array.isArray(plugin.inject)) fail('Client factory must return a DSH plugin with inject/apply')
    else {
      if (!plugin.inject.includes('slots') || !plugin.inject.includes('locale')) fail('Client plugin must inject slots and locale')
      const slotsRegistered = []
      const disposers = []
      const fakeCtx = {
        effect(fn) {
          const dispose = fn()
          if (typeof dispose === 'function') disposers.push(dispose)
          return dispose
        },
        locale: {
          register(namespace, dictionaries) {
            if (!dictionaries?.zh || !dictionaries?.en) fail('Client locale dictionaries must include zh and en')
            return () => {}
          },
          bind(namespace) {
            return (key) => key
          },
          getLocale() {
            return { active: 'zh', locales: [], revision: 0 }
          },
          subscribe() {
            return () => {}
          },
        },
        slots: {
          inject(_name, callback) {
            callback()
            return () => {}
          },
          register(meta, component) {
            if (typeof component !== 'function') fail(`slot ${meta.name} did not register a component function`)
            slotsRegistered.push(meta)
            return () => {}
          },
        },
        get() {
          return undefined
        },
      }
      await plugin.apply(fakeCtx)
      const main = slotsRegistered.find(slot => slot.name === 'main')
      const side = slotsRegistered.find(slot => slot.name === 'sidebar.panellist')
      if (!main || main.key !== 'reader') fail('Client did not register the reader main panel key')
      if (!side || side.id !== 'reader') fail('Client did not register the reader sidebar entry id')
      notes.push(`Client slots: ${slotsRegistered.map(slot => slot.name + (slot.key ? `:${slot.key}` : slot.id ? `:${slot.id}` : '')).join(', ')}`)
      for (const dispose of disposers) await dispose?.()
    }
  }
  const requires = [...source.matchAll(/require\(["']([^"']+)["']\)/g)].map(match => match[1])
  const unexpected = [...new Set(requires)].filter(id => id !== 'react')
  if (unexpected.length > 0) fail(`Client bundle has unexpected runtime requires: ${unexpected.join(', ')}`)
} catch (error) {
  fail(`Client bundle failed to load: ${error.stack || error.message}`)
}

// The development tooling must not leak secrets or local machine paths into shipped bundles.
const hostText = await readFile(path.join(root, 'dist', 'index.js'), 'utf8').catch(() => '')
if (/D:\\\\project\\\\dsh-reader|C:\\\\Users\\\\jiajia/i.test(hostText)) fail('Host bundle contains a machine-specific absolute path')

if (errors.length > 0) {
  console.error('Package verification failed:')
  for (const error of errors) console.error(`  ✗ ${error}`)
  process.exit(1)
}
for (const note of notes) console.log(`  ✓ ${note}`)
console.log('  ✓ manifest, exports, icon, locales, Host and Client bundles verified')
