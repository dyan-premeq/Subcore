import { Glob, spawn } from 'bun'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { stripIlComments } from '../utils/decompile'
import { listXmlFiles } from '../utils/load-folders'

export const VANILLA_ASSEMBLIES = ['Assembly-CSharp', 'UnityStubs', 'RimWorldWaylith.PrepatcherCompat']

export function importVanillaXml(gameRoot: string, assets: string): void {
  const data = join(gameRoot, 'Data')
  const categories = existsSync(data) ? readdirSync(data, { withFileTypes: true }) : []
  for (const kind of ['Defs', 'Patches']) {
    const out = join(assets, kind)
    rmSync(out, { recursive: true, force: true })
    mkdirSync(out, { recursive: true })
    for (const category of categories) {
      const input = join(data, category.name, kind)
      if (!category.isDirectory() || !existsSync(input)) continue
      for (const xml of listXmlFiles(input)) {
        const dest = join(out, category.name, relative(input, xml))
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(xml, dest)
      }
    }
  }
}

export async function importVanillaSource(gameRoot: string, assets: string, ilspyCmd: string | null): Promise<void> {
  const source = join(assets, 'Source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  const targets = VANILLA_ASSEMBLIES.filter(name => existsSync(join(gameRoot, name + '.dll')))
  if (!ilspyCmd) {
    if (targets.length) {
      console.warn('[decompile] ilspycmd not found — skipping vanilla assembly decompilation.')
    }
    return
  }
  if (targets.length === 0) return

  console.error(`[sync] Decompiling ${targets.length} vanilla assembly(ies) (${targets.join(', ')})...`)
  let done = 0
  await Promise.all(targets.map(async name => {
    const t0 = performance.now()
    const dll = join(gameRoot, name + '.dll')
    const out = join(source, name)
    const proc = spawn([ilspyCmd, '-p', '-r', gameRoot, '-o', out, dll, '--disable-updatecheck'], {
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const [exitCode, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (exitCode !== 0) throw new Error(name + ': ' + stderrText)
    for (const path of new Glob('**/*.csproj').scanSync({ cwd: out, absolute: true, dot: true })) rmSync(path)
    for (const path of new Glob('**/*.cs').scanSync({ cwd: out, absolute: true, dot: true })) stripIlComments(path)
    const secs = ((performance.now() - t0) / 1000).toFixed(1)
    console.error(`[decompile] [vanilla ${++done}/${targets.length}] ${name} (${secs}s)`)
  }))
}
