// 12-03: a relative import with no `.js` in a file the server loads crashed every /api/login route on Vercel
// (FUNCTION_INVOCATION_FAILED): Node's ESM loader resolves no extensionless path, while Vite and tsx do, so builds
// and tests passed. Walk every file reachable from api/ and require explicit extensions.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const entries = []
const walk = (dir) => { for (const name of readdirSync(dir)) { const file = path.join(dir, name); if (statSync(file).isDirectory()) walk(file); else if (/\.ts$/.test(name)) entries.push(file) } }
walk(path.join(root, 'api'))

test('every relative import the server loads names its .js file', () => {
  const seen = new Set()
  const bad = []
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const spec = match[1] ?? match[2]
      if (!/\.(js|mjs|json)$/.test(spec)) { bad.push(`${path.relative(root, file)}: ${spec}`); continue }
      const target = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'))
      if (existsSync(target)) visit(target)
    }
  }
  entries.forEach(visit)
  assert.deepEqual(bad, [])
})
