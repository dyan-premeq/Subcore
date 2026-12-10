import { Glob, spawn } from 'bun'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { resolveManagedDir, stripIlComments } from '../utils/decompile'

export { resolveManagedDir }
export const VANILLA_ASSEMBLIES = ['Assembly-CSharp', 'UnityStubs', 'RimWorldWaylith.PrepatcherCompat']

export async function importVanillaSource(gameRoot: string, decompiledDir: string, ilspyCmd: string | null): Promise<void> {
  const source = join(decompiledDir, 'Source')
  rmSync(source, { recursive: true, force: true })
  mkdirSync(source, { recursive: true })
  const managedDir = resolveManagedDir(gameRoot)
  const targets = VANILLA_ASSEMBLIES.filter(name => existsSync(join(managedDir, name + '.dll')))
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
    const dll = join(managedDir, name + '.dll')
    const out = join(source, name)
    const proc = spawn([ilspyCmd, '-p', '-r', managedDir, '-o', out, dll, '--disable-updatecheck'], {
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
