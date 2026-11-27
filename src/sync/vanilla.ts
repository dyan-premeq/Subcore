import { Glob, spawnSync } from 'bun'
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

export function importVanillaSource(gameRoot: string, assets: string, ilspyCmd: string | null): void {
  const targets = VANILLA_ASSEMBLIES.filter(name => existsSync(join(gameRoot, name + '.dll')))
  if (targets.length && !ilspyCmd) {
    throw new Error('Vanilla source import requires ilspycmd (dotnet tool install -g ilspycmd)')
  }
  const source = join(assets, 'Source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  for (const name of targets) {
    const dll = join(gameRoot, name + '.dll')
    const out = join(source, name)
    console.error('Decompiling ' + name)
    const result = spawnSync([ilspyCmd!, '-p', '-r', gameRoot, '-o', out, dll, '--disable-updatecheck'])
    if (result.exitCode !== 0) throw new Error(name + ': ' + result.stderr.toString())
    for (const path of new Glob('**/*.csproj').scanSync({ cwd: out, absolute: true, dot: true })) rmSync(path)
    for (const path of new Glob('**/*.cs').scanSync({ cwd: out, absolute: true, dot: true })) stripIlComments(path)
  }
}
