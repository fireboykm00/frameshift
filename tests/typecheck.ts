import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { record } from '../contracts/index.ts'

const resolve = createRequire(import.meta.url).resolve
const compiler = resolve('typescript/bin/tsc')
const workspaces = ['contracts', 'engine', 'service', 'ui', 'tests']
const declared = await readFile(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8')
const listed = [...declared.matchAll(/^\s+-\s+(\S+)\s*$/gm)].map(match => match[1])
if (listed.length !== workspaces.length || workspaces.some(name => !listed.includes(name))) throw new Error('Add an explicit typecheck gate for every workspace.')

const results = await Promise.all(workspaces.map(async name => {
  const dir = new URL(`../${name}/`, import.meta.url)
  const manifest: unknown = JSON.parse(await readFile(new URL('package.json', dir), 'utf8'))
  if (!record(manifest) || !record(manifest.scripts) || manifest.scripts.typecheck !== 'tsc --noEmit') throw new Error(`${name} lacks its own typecheck gate.`)
  const child = spawn(process.execPath, [compiler, '--noEmit', '-p', 'tsconfig.json'], { cwd: dir, stdio: 'inherit' })
  const [code]: unknown[] = await once(child, 'exit')
  console.log(`${name}: ${code === 0 ? 'passed' : 'failed'}`)
  return code === 0
}))
if (results.some(result => !result)) process.exitCode = 1