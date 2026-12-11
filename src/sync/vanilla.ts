import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { decompileAssembly, resolveManagedDir } from '../utils/decompile'
import { scanCsharpFile, type SourceEntry } from './source-index'

export { resolveManagedDir }
export const VANILLA_ASSEMBLIES = ['Assembly-CSharp', 'UnityStubs', 'RimWorldWaylith.PrepatcherCompat']

export async function prepareVanillaSource(gameRoot: string, ilspyCmd: string | null): Promise<SourceEntry[]> {
  if (!ilspyCmd) {
    console.warn('[decompile] ilspycmd not found — skipping vanilla assembly decompilation.')
    return []
  }
  const managedDir = resolveManagedDir(gameRoot)
  const targets = VANILLA_ASSEMBLIES.filter(name => existsSync(join(managedDir, name + '.dll')))
  if (targets.length) console.error(`[sync] Decompiling ${targets.length} vanilla assembly(ies) (${targets.join(', ')})...`)
  const results = await Promise.allSettled(targets.map(async name => {
    const entries: SourceEntry[] = []
    const error = await decompileAssembly(ilspyCmd, join(managedDir, name + '.dll'), managedDir, (path, text) => {
      entries.push(scanCsharpFile(`Source/${name}/${path}`, text, true, true))
    })
    if (error) throw new Error(`${name}: ${error}`)
    console.error(`[decompile] ${name}: ${entries.length} C# files`)
    return entries
  }))
  return results.flatMap(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}
