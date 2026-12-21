// Developer utility: inspect files inside the packaged DSH app.asar using its own Electron runtime.
// Usage: ELECTRON_RUN_AS_NODE=1 <DSH_NODE_EXECUTABLE> scripts/peek-dsh.mjs list <pkg-or-path>
//        ... read <pkg-or-path> [maxChars]
//        ... grep <pkg-or-path> <regex> [maxHits]
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(process.env.DSH_INSTALL_DIR, '..', '..', '@deepseek-ai')
const [, , command, target = '', ...rest] = process.argv
const dir = target.startsWith('@deepseek-ai/') ? path.join(root, target.slice('@deepseek-ai/'.length)) : target

function walk(entry, prefix = '', out = []) {
  if (!fs.existsSync(entry)) return out
  const stat = fs.statSync(entry)
  if (stat.isFile()) {
    if (!/\.map$/.test(entry)) out.push(entry)
    return out
  }
  for (const name of fs.readdirSync(entry)) {
    if (name === 'node_modules') continue
    walk(path.join(entry, name), prefix ? `${prefix}/${name}` : name, out)
  }
  return out
}

if (command === 'list') {
  const stat = fs.statSync(dir)
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name)
      const s = fs.statSync(full)
      console.log(`${s.isDirectory() ? 'd' : ' '} ${name}${s.isFile() ? `  ${s.size}` : ''}`)
    }
  } else {
    console.log(`${stat.size} bytes`)
  }
} else if (command === 'read') {
  const text = fs.readFileSync(dir, 'utf8')
  const limit = Number(rest[0] || 30000)
  console.log(text.slice(0, limit))
  if (text.length > limit) console.log(`\n… truncated ${text.length - limit} chars`)
} else if (command === 'grep') {
  const regex = new RegExp(rest[0] || '', 'g')
  const maxHits = Number(rest[1] || 40)
  let hits = 0
  for (const file of walk(dir)) {
    const size = fs.statSync(file).size
    if (size > 2_000_000) continue
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    let printed = false
    for (let i = 0; i < lines.length; i++) {
      regex.lastIndex = 0
      if (regex.test(lines[i])) {
        if (!printed) {
          console.log(`\n## ${path.relative(root, file)}`)
          printed = true
        }
        console.log(`${i + 1}: ${lines[i].trim().slice(0, 260)}`)
        if (++hits >= maxHits) process.exit(0)
      }
    }
  }
} else {
  console.error('unknown command')
  process.exit(1)
}
