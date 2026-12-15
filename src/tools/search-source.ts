import { spawn, Glob } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join, posix, resolve, sep } from 'node:path'
import { getModByPackageId } from '../repositories/mods-repo'
import { findFilesContainingFragment, sourcePaths } from '../repositories/source-fts-repo'
import { textResponse } from '../utils/mcp-response'
import { PathSandbox, type VirtualRoot } from '../utils/path-sandbox'

const MAX_OUTPUT_SIZE = 100 * 1024
const MAX_RESULT_LINES = 400
const STDERR_CAPTURE_SIZE = 8 * 1024
const MAX_RG_CMD_CHARS = 20_000
const SANDBOX_ROOT_DIRS = new Set(['defs', 'patches', 'source', 'mods'])

const isWin = process.platform === 'win32'
const pathKey = (p: string) => (isWin ? p.toLowerCase() : p)

export type SearchScope = 'vanilla' | 'mods' | 'all' | string

export interface SearchSourceOptions {
  /** 'vanilla' | 'mods' | 'all' (default) | a packageId */
  scope?: SearchScope
  /** 默认只搜索当前加载的文件。 */
  loadedOnly?: boolean
  /** max result lines; clamped to MAX_RESULT_LINES (400) */
  limit?: number
}

type VirtualFilter = (virtualPath: string) => boolean

function normalizeFilePattern(
  scope: SearchScope,
  filePattern: string | undefined,
): string | undefined {
  if (!filePattern) return undefined
  const negated = filePattern.startsWith('!')
  const raw = negated ? filePattern.slice(1) : filePattern
  const clean = raw.replaceAll('\\', '/').replace(/^\.?\/+/, '')
  if (!clean) return undefined
  if (!clean.includes('/')) return negated ? `!${clean}` : clean

  const firstSeg = clean.slice(0, clean.indexOf('/'))
  if (firstSeg === '*' || firstSeg === '**') return negated ? `!${clean}` : clean

  const lowerFirst = firstSeg.toLowerCase()
  const lowerScope = scope.toLowerCase()
  if (lowerScope === 'all' || lowerScope === 'vanilla') {
    if (SANDBOX_ROOT_DIRS.has(lowerFirst)) {
      return negated ? `!${clean}` : clean
    }
  } else if (lowerScope === 'mods' && lowerFirst === 'mods') {
    return negated ? `!${clean}` : clean
  }
  return negated ? `!**/${clean}` : `**/${clean}`
}

function createVirtualFilter(
  effectivePattern: string | undefined,
  scopePrefixes: readonly string[] | null,
): VirtualFilter {
  let glob: Glob | undefined
  let negated = false
  let hasSlash = false
  if (effectivePattern) {
    negated = effectivePattern.startsWith('!')
    const raw = negated ? effectivePattern.slice(1) : effectivePattern
    hasSlash = raw.includes('/')
    glob = new Glob(raw)
  }

  return (virtualPath: string): boolean => {
    const key = pathKey(virtualPath)
    if (
      scopePrefixes &&
      !scopePrefixes.some(root => key === root || key.startsWith(`${root}/`))
    ) {
      return false
    }
    if (glob) {
      const target = hasSlash ? virtualPath : posix.basename(virtualPath)
      const matched = glob.match(target)
      if (negated ? matched : !matched) return false
    }
    return true
  }
}

export async function searchSourceImpl(
  db: Database,
  sandbox: PathSandbox,
  query: string,
  caseSensitive: boolean = false,
  filePattern?: string,
  options: SearchSourceOptions = {},
): Promise<{ output: string; exceededOutputLimit: boolean; guidance?: string }> {
  const rawScope = options.scope?.trim() ?? 'all'
  const scope = rawScope.replace(/^mods\//i, '') || 'all'
  const lowerScope = scope.toLowerCase()

  let regex: RegExp
  try {
    regex = new RegExp(query, caseSensitive ? '' : 'i')
  } catch (error) {
    return { output: '', exceededOutputLimit: false, guidance: `Invalid regular expression: ${error instanceof Error ? error.message : error}` }
  }

  const scopeMounts = sandbox.resolveScopeMounts(scope)
  if (scopeMounts.length === 0 && lowerScope !== 'vanilla' && lowerScope !== 'all') {
    if (lowerScope === 'mods') {
      return {
        output: '',
        exceededOutputLimit: false,
        guidance: 'No mods imported yet. Run sync_profile or use scope "vanilla".',
      }
    }
    if (lowerScope !== 'all' && lowerScope !== 'vanilla') {
      const modRow = getModByPackageId(db, lowerScope)
      if (modRow && !modRow.inProfile) {
        return {
          output: '',
          exceededOutputLimit: false,
          guidance: `Mod "${scope}" is not in the active profile.`,
        }
      }
      return {
        output: '',
        exceededOutputLimit: false,
        guidance:
          `Unknown scope "${scope}". ` +
          `Valid: 'all' (default), 'vanilla' (Defs + Patches + Source), 'mods', or a packageId ` +
          `(e.g. 'mehni.pickupandhaul') — list them with list_mods.`,
      }
    }
  }

  const effectivePattern = normalizeFilePattern(scope, filePattern)

  const result = new LineOutput()
  const prefixes = scopeMounts.map(m => pathKey(m.virtualPrefix))
  if (lowerScope === 'vanilla') prefixes.push(pathKey('Source'))
  const matchVirtual = createVirtualFilter(effectivePattern, lowerScope === 'all' ? null : prefixes)
  if (options.loadedOnly !== false) {
    const candidates = /^[A-Za-z0-9_]+$/.test(query) ? findFilesContainingFragment(db, query) : null
    scanCandidates(sandbox, candidates ?? sourcePaths(db), regex, matchVirtual, result)
  } else {
    const roots = narrowRootsByPattern(sandbox, scopeMounts, effectivePattern)
    const paths = deduplicateRealPaths(roots.map(r => r.realDir).filter(p => existsSync(p)))
    if (paths.length) await runRg(sandbox, query, caseSensitive, effectivePattern, paths, matchVirtual, result)
  }
  return result.snapshot()
}

function narrowRootsByPattern(
  sandbox: PathSandbox,
  roots: VirtualRoot[],
  effectivePattern: string | undefined,
): VirtualRoot[] {
  if (!effectivePattern || effectivePattern.startsWith('!') || !effectivePattern.includes('/')) {
    return roots
  }

  const segs = effectivePattern.split('/')
  const litDirSegs: string[] = []
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i]!
    if (/[*?[\]{}]/.test(seg)) break
    litDirSegs.push(seg)
  }
  if (litDirSegs.length === 0) return roots

  const litDir = litDirSegs.join('/')
  const lk = pathKey(litDir)
  const narrowed: VirtualRoot[] = []

  for (const root of roots) {
    const rk = pathKey(root.virtualPrefix)
    if (rk === lk || rk.startsWith(`${lk}/`)) {
      narrowed.push(root)
    } else if (lk.startsWith(`${rk}/`)) {
      const rest = litDir.slice(root.virtualPrefix.length + 1)
      const subReal = resolve(join(root.realDir, rest))
      try {
        if (pathKey(sandbox.validateAndResolve(litDir)) === pathKey(subReal)) {
          narrowed.push({ virtualPrefix: litDir, realDir: subReal })
        }
      } catch {
        // Unresolvable virtual subpath; skip.
      }
    }
  }

  return narrowed
}

function deduplicateRealPaths(paths: string[]): string[] {
  const unique = new Map<string, string>()
  for (const p of paths) {
    const resolved = resolve(p)
    const key = pathKey(resolved)
    if (!unique.has(key)) unique.set(key, resolved)
  }
  const sorted = [...unique.values()].sort((a, b) => a.length - b.length)
  const kept: string[] = []
  const keptPrefixes: string[] = []
  for (const candidate of sorted) {
    const key = pathKey(candidate)
    if (keptPrefixes.some(prefix => key.startsWith(prefix))) continue
    kept.push(candidate)
    keptPrefixes.push(key.endsWith(sep) ? key : key + sep)
  }
  return kept
}

function chunkPathsForCmd(realPaths: string[]): string[][] {
  const batches: string[][] = []
  let current: string[] = []
  let chars = 0
  for (const p of realPaths) {
    const cost = p.length + 3
    if (current.length > 0 && chars + cost > MAX_RG_CMD_CHARS) {
      batches.push(current)
      current = []
      chars = 0
    }
    current.push(p)
    chars += cost
  }
  if (current.length > 0) batches.push(current)
  return batches
}

function rgBasenameGlobArgs(effectivePattern: string | undefined): string[] {
  if (!effectivePattern) return []
  if (!effectivePattern.includes('/')) return ['-g', effectivePattern]
  if (effectivePattern.startsWith('!')) return []
  const base = posix.basename(effectivePattern)
  if (!base || base === '*' || base === '**') return []
  return ['-g', base]
}

/** Full rg scan over real mount directories, rewriting headings to virtual paths. */
async function runRg(
  sandbox: PathSandbox,
  query: string,
  caseSensitive: boolean,
  effectivePattern: string | undefined,
  realPaths: string[],
  matchVirtual: VirtualFilter,
  result: LineOutput,
): Promise<void> {
  const baseArgs = [
    '--with-filename',
    '--line-number',
    '--heading',
    '--color',
    'never',
    '--no-ignore',
    '--iglob',
    '!**/Source/**/bin/**',
    '--iglob',
    '!**/Source/**/obj/**',
    '--iglob',
    '!**/Textures/**',
    '--iglob',
    '!**/Sounds/**',
    caseSensitive ? '-s' : '-i',
    ...rgBasenameGlobArgs(effectivePattern),
    '-e',
    query,
    '--',
  ]

  for (const batch of chunkPathsForCmd(realPaths)) {
    const rgProcess = spawn({
      cmd: ['rg', ...baseArgs, ...batch],
      stdout: 'pipe',
      stderr: 'pipe',
    })

    const stdoutPromise = readRgFilteredStream(
      rgProcess.stdout,
      sandbox,
      matchVirtual,
      result,
      () => rgProcess.kill(),
    )
    const stderrPromise = readStreamWithLimit(rgProcess.stderr, STDERR_CAPTURE_SIZE)

    const [exitCode, , stderr] = await Promise.all([
      rgProcess.exited,
      stdoutPromise,
      stderrPromise,
    ])

    if (result.exceeded) return

    if (exitCode !== 0 && exitCode !== 1) {
      const stderrText = stderr.text.trim()
      if (stderrText.length > 0) {
        throw new Error(`rg failed with exit code ${exitCode}: ${stderrText}`)
      }
      throw new Error(`rg failed with exit code ${exitCode}`)
    }
  }
}

/**
 * Line-scans the FTS candidate files, reproducing rg's `--line-number
 * --heading` output shape (heading line, then `N:text`, blank line between
 * files). Stops reading further files once the output passes MAX_OUTPUT_SIZE.
 */
function scanCandidates(
  sandbox: PathSandbox,
  candidates: string[],
  regex: RegExp,
  matchVirtual: VirtualFilter,
  result: LineOutput,
): void {
  for (const virtualPath of candidates) {
    if (!matchVirtual(virtualPath)) continue

    const text = sandbox.readText(virtualPath)
    let lineNo = 0
    for (const line of text.split(/\r?\n/)) {
      lineNo++
      if (regex.test(line) && result.add(virtualPath, `${lineNo}:${line}`)) return
    }
  }
}

/** 有空间才写完整行；只有单行本身超限时才在 UTF-8 字符边界截断。 */
class LineOutput {
  private readonly chunks: string[] = []
  private bytes = 0
  private lastPath: string | undefined
  exceeded = false

  add(path: string, line: string): boolean {
    const prefix = path === this.lastPath ? '\n' : `${this.lastPath === undefined ? '' : '\n\n'}${path}\n`
    const prefixBytes = Buffer.byteLength(prefix)
    const lineBytes = Buffer.byteLength(line)
    const remaining = MAX_OUTPUT_SIZE - this.bytes - prefixBytes
    if (lineBytes > remaining) {
      this.exceeded = true
      if (lineBytes > MAX_OUTPUT_SIZE && remaining > 0) {
        const bytes = Buffer.from(line)
        let end = remaining
        while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
        if (end > 0) this.chunks.push(prefix, bytes.toString('utf8', 0, end))
      }
      return true
    }
    this.chunks.push(prefix, line)
    this.bytes += prefixBytes + lineBytes
    this.lastPath = path
    return false
  }

  snapshot() {
    return { output: this.chunks.join(''), exceededOutputLimit: this.exceeded }
  }
}

export async function searchSource(
  db: Database,
  sandbox: PathSandbox,
  query: string,
  caseSensitive: boolean = false,
  filePattern?: string,
  options: SearchSourceOptions = {},
) {
  const { output, exceededOutputLimit, guidance } = await searchSourceImpl(
    db,
    sandbox,
    query,
    caseSensitive,
    filePattern,
    options,
  )

  if (guidance) {
    return textResponse(guidance, true)
  }

  if (output.length === 0 && !exceededOutputLimit) {
    let message = `No matches for /${query}/ in scope '${options.scope ?? 'all'}'`
    if (filePattern) {
      message += `, file_pattern '${filePattern}'`
    }
    if (filePattern?.includes('/') && !filePattern.includes('**')) {
      message +=
        "\nNote: globs use gitignore semantics — a single '*' does not cross '/';" +
        " to limit to one mod use scope:'<packageId>' instead."
    }
    return textResponse(message)
  }

  if (exceededOutputLimit) {
    let truncated = output
    truncated += '\n\n[TRUNCATED] Output size exceeded 100KB.'
    truncated +=
      '\n(Tip: Refine your search query or add a more specific `file_pattern`.)'
    return textResponse(truncated)
  }

  const maxLines = Math.min(options.limit ?? MAX_RESULT_LINES, MAX_RESULT_LINES)
  const lines = output.split(/\r?\n/)
  if (lines.length > maxLines) {
    const truncated = lines.slice(0, maxLines)
    truncated.push(
      `\n[TRUNCATED] Showing ${maxLines}/${lines.length} results.`,
    )
    truncated.push(
      '(Tip: Refine your search query or add a more specific `file_pattern`.)',
    )
    return textResponse(truncated.join('\n'))
  }

  return textResponse(output)
}

// #region Stream Helpers
async function readRgFilteredStream(
  stream: ReadableStream<Uint8Array>,
  sandbox: PathSandbox,
  matchVirtual: VirtualFilter,
  result: LineOutput,
  onLimitReached: () => void,
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()

  let pending = ''
  let atHeading = true
  let heading: string | null = null

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      atHeading = true
      heading = null
      return false
    }
    if (atHeading) {
      atHeading = false
      const virtualPath = sandbox.toVirtualPath(line)
      heading = virtualPath !== null && matchVirtual(virtualPath) ? virtualPath : null
      return false
    }
    return heading !== null && result.add(heading, line)
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    const chunk = pending + decoder.decode(value, { stream: true })
    const lines = chunk.split('\n')
    pending = lines.pop()!

    for (const line of lines) {
      if (processLine(line)) {
        onLimitReached()
        await reader.cancel()
        return
      }
    }
  }

  const tail = pending + decoder.decode()
  if (tail.length > 0 && processLine(tail)) onLimitReached()
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimitReached?: () => void,
) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let totalBytes = 0
  let text = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    const nextBytes = totalBytes + value.byteLength
    if (nextBytes > maxBytes) {
      const remaining = maxBytes - totalBytes
      if (remaining > 0) {
        text += decoder.decode(value.subarray(0, remaining), { stream: true })
      }
      text += decoder.decode()
      onLimitReached?.()
      await reader.cancel()
      return { text, exceeded: true }
    }

    totalBytes = nextBytes
    text += decoder.decode(value, { stream: true })
  }

  text += decoder.decode()
  return { text, exceeded: false }
}
// #endregion
