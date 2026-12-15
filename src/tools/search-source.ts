import { Glob } from 'bun'
import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, posix, resolve, sep } from 'node:path'
import { getModByPackageId } from '../repositories/mods-repo'
import { findFilesContainingFragment, sourcePaths } from '../repositories/source-fts-repo'
import { textResponse } from '../utils/mcp-response'
import { PathSandbox, type VirtualRoot } from '../utils/path-sandbox'

const MAX_OUTPUT_SIZE = 100 * 1024
const MAX_RESULT_LINES = 400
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
    scanDiskRoots(roots, regex, matchVirtual, result)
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

function deduplicateRealRoots(roots: VirtualRoot[]): VirtualRoot[] {
  const unique = new Map<string, VirtualRoot>()
  for (const root of roots) {
    if (!existsSync(root.realDir)) continue
    const realDir = resolve(root.realDir)
    const key = pathKey(realDir)
    if (!unique.has(key)) unique.set(key, { virtualPrefix: root.virtualPrefix, realDir })
  }
  const sorted = [...unique.values()].sort((a, b) => a.realDir.length - b.realDir.length)
  const kept: VirtualRoot[] = []
  const keptPrefixes: string[] = []
  for (const candidate of sorted) {
    const key = pathKey(candidate.realDir)
    if (keptPrefixes.some(prefix => key.startsWith(prefix))) continue
    kept.push(candidate)
    keptPrefixes.push(key.endsWith(sep) ? key : key + sep)
  }
  return kept
}

function scanLines(
  virtualPath: string,
  text: string,
  regex: RegExp,
  result: LineOutput,
): boolean {
  let lineNo = 0
  for (const line of text.split(/\r?\n/)) {
    lineNo++
    if (regex.test(line) && result.add(virtualPath, `${lineNo}:${line}`)) return true
  }
  return false
}

function scanDiskRoots(
  roots: VirtualRoot[],
  regex: RegExp,
  matchVirtual: VirtualFilter,
  result: LineOutput,
): void {
  const walk = (realDir: string, virtualDir: string, inSource: boolean): boolean => {
    for (const entry of readdirSync(realDir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue
      const nextVirtual = `${virtualDir}/${entry.name}`
      if (entry.isDirectory()) {
        const lower = entry.name.toLowerCase()
        if (lower === 'textures' || lower === 'sounds') continue
        if (inSource && (lower === 'bin' || lower === 'obj')) continue
        if (walk(join(realDir, entry.name), nextVirtual, inSource || lower === 'source')) return true
        continue
      }
      if (!entry.isFile() || !matchVirtual(nextVirtual)) continue
      const bytes = readFileSync(join(realDir, entry.name))
      if (bytes.subarray(0, 8192).includes(0)) continue
      if (scanLines(nextVirtual, bytes.toString('utf8'), regex, result)) return true
    }
    return false
  }

  for (const root of deduplicateRealRoots(roots)) {
    const inSource = /(?:^|\/)source(?:\/|$)/i.test(root.virtualPrefix)
    if (walk(root.realDir, root.virtualPrefix, inSource)) return
  }
}

/**
 * Line-scans the FTS candidate files in heading + `N:text` format (blank line
 * between files). Stops reading further files once the output passes MAX_OUTPUT_SIZE.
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

    if (scanLines(virtualPath, sandbox.readText(virtualPath), regex, result)) return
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
