import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { record } from '../contracts/index.ts'

const manifest: unknown = JSON.parse(await readFile('package.json', 'utf8'))
if (!record(manifest) || typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('Expected a release version in package.json.')
const name = `frameshift-${manifest.version}-linux-x64`
const stage = await mkdtemp(join(tmpdir(), 'frameshift-archive-'))
try {
  const root = join(stage, name)
  await mkdir(join(root, 'ui'), { recursive: true })
  await mkdir(join(root, 'backend'), { recursive: true })
  await mkdir(join(root, 'specs'), { recursive: true })
  await cp('backend/app', join(root, 'backend', 'app'), { recursive: true, filter: path => !path.includes('__pycache__') && !path.endsWith('.pyc') })
  await cp('backend/start.sh', join(root, 'backend', 'start.sh'))
  await cp('specs/requirements.txt', join(root, 'specs', 'requirements.txt'))
  await cp('ui/dist', join(root, 'ui', 'dist'), { recursive: true })
  await cp('README.md', join(root, 'README.md'))
  await mkdir(join(root, 'docs'), { recursive: true })
  for (const document of ['03-api-contract.md', '04-storage-and-android-setup.md', '06-release-notes.md']) {
    await cp(join('docs', document), join(root, 'docs', document))
  }
  await cp('specs/requirements-ai.txt', join(root, 'specs', 'requirements-ai.txt'))
  await writeFile(join(root, 'start.sh'), '#!/bin/sh\nset -eu\ncd "$(dirname -- "$0")"\nexec sh backend/start.sh\n', { mode: 0o755 })
  await mkdir('artifacts', { recursive: true })
  const fileName = `${name}.tar.gz`
  const output = resolve('artifacts', fileName)
  const result = spawnSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--mode=u+rwX,go+rX,go-w', '-czf', output, '-C', stage, name], { stdio: 'inherit', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
  if (result.status !== 0) throw new Error('Could not assemble the Linux archive; GNU tar is required.')
  const digest = createHash('sha256').update(await readFile(output)).digest('hex')
  await writeFile(`${output}.sha256`, `${digest}  ${fileName}\n`)
  console.log(`${digest}  ${output}`)
} finally { await rm(stage, { recursive: true, force: true }) }