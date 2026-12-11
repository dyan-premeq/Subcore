import type { Database } from 'bun:sqlite'
import { CSHARP_TYPE_DECLARATION } from '../utils/csharp-type'
import { maskCsharp } from '../utils/csharp-lexer'
import { textResponse } from '../utils/mcp-response'
import { PathSandbox } from '../utils/path-sandbox'
import { findCsharpTypes, type CsharpSearchRow } from '../repositories/csharp-repo'

interface CodeBlock {
  startLine: number
  lineCount: number
  code: string
}

interface CSharpSymbolResult {
  filePath: string
  startLine: number
  lineCount: number
  code: string
  isTruncated: boolean
  nextLine?: number
}

interface ParsedFileCache {
  allLines: string[]
  maskedLines: string[]
}

const MAX_LINES_THRESHOLD = 400

export async function readCsharpSymbolImpl(
  sandbox: PathSandbox,
  rows: CsharpSearchRow[],
  memberName?: string,
): Promise<CSharpSymbolResult[]> {
  const results: CSharpSymbolResult[] = []
  const fileCache = new Map<string, ParsedFileCache>()
  const orderedRows = [...rows].sort((a, b) =>
    a.filePath < b.filePath
      ? -1
      : a.filePath > b.filePath
        ? 1
        : a.startLine - b.startLine,
  )

  for (const row of orderedRows) {
    let cached = fileCache.get(row.filePath)
    if (!cached) {
      const content = await sandbox.readText(row.filePath)
      cached = {
        allLines: content.split(/\r?\n/),
        maskedLines: maskCsharp(content).split(/\r?\n/),
      }
      fileCache.set(row.filePath, cached)
    }

    const { allLines, maskedLines } = cached
    const startColumn = inlineTypeColumn(maskedLines[row.startLine] ?? '', row.typeName)
    const typeBlock = extractScopedBlock(allLines, maskedLines, row.startLine, startColumn)
    const blocks = memberName
      ? extractNamedMethods(
          allLines,
          maskedLines,
          row.startLine,
          typeBlock.lineCount,
          startColumn,
          memberName,
        )
      : [typeBlock]

    for (const block of blocks) {
      const isTruncated = block.lineCount > MAX_LINES_THRESHOLD
      const code = memberName
        ? dedentCode(isTruncated ? block.code.split('\n', MAX_LINES_THRESHOLD).join('\n') : block.code)
        : isTruncated ? generateSignature(block, maskedLines, startColumn) : block.code
      results.push({
        filePath: row.filePath, startLine: block.startLine, lineCount: block.lineCount, code, isTruncated,
        nextLine: memberName && isTruncated ? block.startLine + MAX_LINES_THRESHOLD + 1 : undefined,
      })
    }
  }

  return results
}

export async function readCsharpSymbol(
  db: Database,
  sandbox: PathSandbox,
  symbol: string,
  memberName?: string,
  filePath?: string,
) {
  const segments = symbol.split('.')
  const lookup = (parts: string[]) => findCsharpTypes(db, parts.at(-1)!,
    parts.length > 1 ? parts.slice(0, -1).join('.') : undefined)
  let typeName = symbol
  let allRows = lookup(segments)
  if (allRows.length === 0 && segments.length >= 2 && memberName === undefined) {
    const typeParts = segments.slice(0, -1)
    const rows = lookup(typeParts)
    if (rows.length > 0) {
      typeName = typeParts.join('.')
      memberName = segments.at(-1)!
      allRows = rows
    }
  }

  if (allRows.length === 0) {
    const symbolLabel = memberName
      ? `Member '${memberName}' in type '${typeName}'`
      : `Type '${typeName}'`

    return textResponse(
      `${symbolLabel} not found in index. Please check the name.`,
      true,
    )
  }

  const normalizedPath =
    filePath === undefined ? undefined : normalizeFilePath(filePath)
  const rows =
    normalizedPath === undefined
      ? allRows
      : allRows.filter(row => row.filePath === normalizedPath)

  // file_path given but matched none of the type's definitions: show the
  // candidates instead of pretending the type does not exist
  if (rows.length === 0) {
    return textResponse(
      `Type '${typeName}' exists but file_path '${normalizedPath}' matched none of its ${allRows.length} definitions:\n` +
        formatDefinitionList(allRows),
      true,
    )
  }

  // Only ask for disambiguation when rows span multiple distinct files;
  // multiple rows in the same file (partial classes, nested/sibling types)
  // are all read and returned together.
  const distinctFiles = new Set(rows.map(row => row.filePath))
  if (distinctFiles.size > 1) {
    return textResponse(
      `Type '${typeName}' is defined in ${distinctFiles.size} files. ` +
        `Call read_csharp_symbol again with file_path to pick one:\n` +
        formatDefinitionList(rows),
      true,
    )
  }

  const results = await readCsharpSymbolImpl(sandbox, rows, memberName)

  if (results.length === 0) {
    // the type exists but the requested member does not
    return textResponse(
      `Member '${memberName}' in type '${typeName}' not found in index. Please check the name.`,
      true,
    )
  }

  const parts: string[] = []
  let isTruncatedMode = false

  for (const result of results) {
    const endLine = result.nextLine === undefined ? result.startLine + result.lineCount : result.nextLine - 1
    let header = `// File: ${result.filePath} (Lines ${result.startLine + 1}-${endLine})`
    if (result.isTruncated && result.nextLine === undefined) {
      isTruncatedMode = true
      header += ' [AUTO-SUMMARY: Hidden method bodies due to size]'
    }
    const continuation = result.nextLine === undefined ? ''
      : `\n\n[TRUNCATED] Continue with read_file using path '${result.filePath}', start_line: ${result.nextLine}.`
    parts.push(`${header}\n${result.code}${continuation}`)
  }

  let output = parts.join('\n\n')

  if (isTruncatedMode) {
    output += `\n\n[SYSTEM NOTE] Some code was automatically summarized because it exceeded the output limit.`
    output += `\nTo read the implementation of a specific method, use the 'read_file' tool with the specific line numbers shown above.`
  }

  return textResponse(output)
}

// #region Scoped Block & Member Extraction

function isInitializerEquals(line: string, idx: number): boolean {
  const prev = idx > 0 ? line[idx - 1] : ''
  const next = line[idx + 1] ?? ''
  return (
    prev !== '=' &&
    prev !== '!' &&
    prev !== '<' &&
    prev !== '>' &&
    next !== '=' &&
    next !== '>'
  )
}

function inlineTypeColumn(line: string, typeName: string): number {
  for (const match of line.matchAll(/\b(?:class|struct|interface|enum|record(?:\s+(?:class|struct))?)\s+(@?[\p{L}_][\p{L}\p{N}_]*)/gu)) {
    if (match[1]?.replace(/^@/, '') !== typeName) continue
    const prefix = line.slice(0, match.index)
    return Math.max(prefix.lastIndexOf('{'), prefix.lastIndexOf('}'), prefix.lastIndexOf(';')) + 1
  }
  return 0
}

function extractScopedBlock(
  lines: string[],
  maskedLines: string[],
  startLine: number,
  startColumn: number,
): CodeBlock {
  const buffer: string[] = []
  let braceCount = 0
  let parenCount = 0
  let bracketCount = 0
  let inExprOrInit = false
  let foundBrace = false

  for (let i = startLine; i < lines.length; i++) {
    const offset = i === startLine ? startColumn : 0
    buffer.push(lines[i]!.slice(offset))
    const masked = maskedLines[i]!.slice(offset)

    for (let j = 0; j < masked.length; j++) {
      const ch = masked[j]!
      if (ch === '(') parenCount++
      else if (ch === ')') parenCount = Math.max(0, parenCount - 1)
      else if (ch === '[') bracketCount++
      else if (ch === ']') bracketCount = Math.max(0, bracketCount - 1)
      else if (
        !foundBrace &&
        !inExprOrInit &&
        parenCount === 0 &&
        bracketCount === 0 &&
        ch === '=' &&
        (masked[j + 1] === '>' || isInitializerEquals(masked, j))
      ) {
        inExprOrInit = true
        if (masked[j + 1] === '>') j++
      } else if (ch === '{') {
        braceCount++
        if (!inExprOrInit) foundBrace = true
      } else if (ch === '}') {
        braceCount--
      } else if (
        ch === ';' &&
        !foundBrace &&
        braceCount <= 0 &&
        parenCount === 0 &&
        bracketCount === 0
      ) {
        return {
          startLine,
          code: buffer.join('\n'),
          lineCount: buffer.length,
        }
      }
    }

    if (foundBrace && braceCount <= 0) {
      break
    }
  }

  return {
    startLine,
    code: buffer.join('\n'),
    lineCount: buffer.length,
  }
}

interface LineCursor {
  line: number
  col: number
}

function extractNamedMethods(
  lines: string[],
  maskedLines: string[],
  typeStartLine: number,
  typeLineCount: number,
  typeStartColumn: number,
  memberName: string,
): CodeBlock[] {
  const blocks: CodeBlock[] = []
  const endLine = Math.min(lines.length, typeStartLine + typeLineCount)
  const cur: LineCursor = { line: typeStartLine, col: typeStartColumn }

  const peek = (): string | undefined => {
    while (cur.line < endLine) {
      const l = maskedLines[cur.line]!
      if (cur.col < l.length) return l[cur.col]
      cur.line++
      cur.col = 0
    }
    return undefined
  }

  const advance = (): void => {
    if (cur.line >= endLine) return
    cur.col++
    if (cur.col >= maskedLines[cur.line]!.length) {
      cur.line++
      cur.col = 0
    }
  }

  const skipWhitespace = (): void => {
    while (cur.line < endLine) {
      const ch = peek()
      if (ch === ' ' || ch === '\t') advance()
      else break
    }
  }

  const skipBalanced = (openCh: string, closeCh: string): number => {
    let depth = 0
    let lastLine = cur.line
    while (cur.line < endLine) {
      const ch = peek()
      if (ch === undefined) break
      lastLine = cur.line
      if (ch === openCh) depth++
      else if (ch === closeCh) {
        depth--
        advance()
        if (depth <= 0) return lastLine
        continue
      }
      advance()
    }
    return lastLine
  }

  const skipToTopLevelSemicolon = (extraFieldNames?: string[]): number => {
    let brace = 0
    let paren = 0
    let bracket = 0
    let lastLine = cur.line
    let afterComma = false
    let commaBuf = ''

    while (cur.line < endLine) {
      const ch = peek()
      if (ch === undefined) break
      lastLine = cur.line

      if (afterComma) {
        if (
          brace === 0 &&
          paren === 0 &&
          bracket === 0 &&
          (ch === '=' || ch === ';' || ch === ',')
        ) {
          const match = /([A-Za-z_]\w*)$/.exec(commaBuf.trim())
          if (match) extraFieldNames?.push(match[1]!)
          commaBuf = ''
          afterComma = ch === ','
          if (ch === ';') {
            advance()
            return lastLine
          }
          advance()
          continue
        }
        commaBuf += ch
      }

      if (ch === '{') brace++
      else if (ch === '}') brace = Math.max(0, brace - 1)
      else if (ch === '(') paren++
      else if (ch === ')') paren = Math.max(0, paren - 1)
      else if (ch === '[') bracket++
      else if (ch === ']') bracket = Math.max(0, bracket - 1)
      else if (brace === 0 && paren === 0 && bracket === 0) {
        if (ch === ';') {
          advance()
          return lastLine
        }
        if (ch === ',' && extraFieldNames) {
          afterComma = true
          commaBuf = ''
        }
      }
      advance()
    }
    return lastLine
  }

  // Advance past the enclosing type's header to its opening '{'
  let typeHeader = ''
  let paren = 0
  let bracket = 0
  let openedType = false

  while (cur.line < endLine) {
    const ch = peek()
    if (ch === undefined) break
    if (ch === '(') paren++
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (paren === 0 && bracket === 0) {
      if (ch === '{') {
        advance()
        openedType = true
        break
      }
      if (ch === ';') return []
    }
    typeHeader += ch
    advance()
  }

  if (!openedType) return []

  if (/\benum\b/.test(typeHeader)) {
    return extractEnumMember(lines, maskedLines, cur, endLine, memberName)
  }

  // Walk members at depth === 1 inside the type body
  while (cur.line < endLine) {
    skipWhitespace()
    const first = peek()
    if (first === undefined || first === '}') break
    if (first === ';') {
      advance()
      continue
    }

    const memberStartLine = cur.line

    // Consume leading [Attribute] sections adorning this member
    while (peek() === '[') {
      skipBalanced('[', ']')
      skipWhitespace()
    }

    const afterAttr = peek()
    if (afterAttr === undefined || afterAttr === '}') break

    // Read member declaration header up to '{', '=>', initializer '=', or ';'
    const headerLines: string[] = []
    let headerLineTracker = -1
    let hParen = 0
    let hBracket = 0
    let stopKind: 'brace' | 'arrow' | 'eq' | 'semi' | 'eof' = 'eof'

    while (cur.line < endLine) {
      const ch = peek()
      if (ch === undefined) break
      const lineStr = maskedLines[cur.line]!

      if (hParen === 0 && hBracket === 0) {
        if (ch === '{') {
          stopKind = 'brace'
          break
        }
        if (ch === ';') {
          stopKind = 'semi'
          break
        }
        if (ch === '=' && lineStr[cur.col + 1] === '>') {
          stopKind = 'arrow'
          break
        }
        if (ch === '=' && isInitializerEquals(lineStr, cur.col)) {
          stopKind = 'eq'
          break
        }
      }

      if (ch === '(') hParen++
      else if (ch === ')') hParen = Math.max(0, hParen - 1)
      else if (ch === '[') hBracket++
      else if (ch === ']') hBracket = Math.max(0, hBracket - 1)

      if (headerLineTracker !== -1 && cur.line !== headerLineTracker) {
        headerLines.push(' ')
      }
      headerLineTracker = cur.line
      headerLines.push(ch)
      advance()
    }

    const headerText = headerLines.join('')
    const extraFieldNames: string[] = []
    let memberEndLine = cur.line

    if (stopKind === 'brace') {
      memberEndLine = skipBalanced('{', '}')
      const saved: LineCursor = { line: cur.line, col: cur.col }
      skipWhitespace()
      if (
        cur.line < endLine &&
        peek() === '=' &&
        isInitializerEquals(maskedLines[cur.line]!, cur.col)
      ) {
        advance()
        memberEndLine = skipToTopLevelSemicolon()
      } else {
        cur.line = saved.line
        cur.col = saved.col
      }
    } else if (stopKind === 'arrow') {
      advance()
      advance()
      memberEndLine = skipToTopLevelSemicolon()
    } else if (stopKind === 'eq') {
      advance()
      memberEndLine = skipToTopLevelSemicolon(extraFieldNames)
    } else if (stopKind === 'semi') {
      memberEndLine = cur.line
      advance()
    } else {
      break
    }

    const declaredNames = extractDeclaredMemberNames(headerText)
    for (const extra of extraFieldNames) declaredNames.push(extra)

    if (declaredNames.includes(memberName)) {
      const slice = lines.slice(memberStartLine, memberEndLine + 1)
      blocks.push({
        startLine: memberStartLine,
        lineCount: slice.length,
        code: slice.join('\n'),
      })
    }
  }

  return blocks
}

function extractEnumMember(
  lines: string[],
  maskedLines: string[],
  cur: LineCursor,
  endLine: number,
  memberName: string,
): CodeBlock[] {
  const blocks: CodeBlock[] = []

  while (cur.line < endLine) {
    while (cur.line < endLine) {
      const l = maskedLines[cur.line]!
      if (cur.col >= l.length) {
        cur.line++
        cur.col = 0
        continue
      }
      const ch = l[cur.col]!
      if (ch === ' ' || ch === '\t' || ch === ',') cur.col++
      else break
    }
    if (cur.line >= endLine || maskedLines[cur.line]![cur.col] === '}') break

    const itemStart = cur.line
    let bracket = 0
    while (cur.line < endLine && maskedLines[cur.line]![cur.col] === '[') {
      for (; cur.line < endLine; ) {
        const l = maskedLines[cur.line]!
        if (cur.col >= l.length) {
          cur.line++
          cur.col = 0
          continue
        }
        if (l[cur.col] === '[') bracket++
        else if (l[cur.col] === ']') {
          bracket--
          cur.col++
          if (bracket <= 0) break
          continue
        }
        cur.col++
      }
      while (cur.line < endLine) {
        const l = maskedLines[cur.line]!
        if (cur.col >= l.length) {
          cur.line++
          cur.col = 0
        } else if (l[cur.col] === ' ' || l[cur.col] === '\t') {
          cur.col++
        } else {
          break
        }
      }
    }

    let head = ''
    let itemEnd = cur.line
    let paren = 0
    while (cur.line < endLine) {
      const l = maskedLines[cur.line]!
      if (cur.col >= l.length) {
        cur.line++
        cur.col = 0
        continue
      }
      const ch = l[cur.col]!
      if (paren === 0 && (ch === ',' || ch === '}')) break
      itemEnd = cur.line
      if (ch === '(') paren++
      else if (ch === ')') paren = Math.max(0, paren - 1)
      head += ch
      cur.col++
    }

    const namePart = head.split('=')[0]!.trim()
    if (namePart === memberName) {
      const slice = lines.slice(itemStart, itemEnd + 1)
      blocks.push({
        startLine: itemStart,
        lineCount: slice.length,
        code: slice.join('\n'),
      })
    }

    if (cur.line < endLine && maskedLines[cur.line]?.[cur.col] === ',') {
      cur.col++
    } else {
      break
    }
  }

  return blocks
}

function extractDeclaredMemberNames(headerText: string): string[] {
  const trimmed = headerText.trim()
  if (!trimmed) return []

  // 1. Nested type
  if (!/\bdelegate\b/.test(trimmed)) {
    const nestedType = CSHARP_TYPE_DECLARATION.exec(trimmed)
    if (nestedType?.[1]) return [nestedType[1]]
  }

  // 2. Operator / conversion operator
  if (/\boperator\b/.test(trimmed)) {
    return ['operator']
  }

  // 3. Indexer: `Type this[int i]`
  if (/\bthis\s*\[/.test(trimmed)) {
    return ['this', 'Item']
  }

  // 4. Method / constructor / destructor / delegate (has parameter list '('; skip leading tuple return types)
  let parenDepth = 0
  let angleDepth = 0
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '<') angleDepth++
    else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1)
    else if (ch === '(') {
      if (parenDepth === 0 && angleDepth === 0) {
        const name = parameterListName(trimmed.slice(0, i).trimEnd())
        if (name !== undefined) return [name]
      }
      parenDepth++
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1)
    }
  }

  // 5. Property / event / field (possibly comma-separated declarators `int a, b;`)
  const names: string[] = []
  let angle = 0
  let bracket = 0
  let segStart = 0

  for (let i = 0; i <= trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '<') angle++
    else if (ch === '>') angle = Math.max(0, angle - 1)
    else if (ch === '[') bracket++
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if ((ch === ',' && angle === 0 && bracket === 0) || i === trimmed.length) {
      let piece = trimmed.slice(segStart, i).trimEnd()
      // Strip fixed-size buffer brackets `fixed byte buf[16]`
      if (piece.endsWith(']')) {
        const openB = piece.lastIndexOf('[')
        if (openB > 0) piece = piece.slice(0, openB).trimEnd()
      }
      const match = /([A-Za-z_]\w*)$/.exec(piece)
      if (match) names.push(match[1]!)
      segStart = i + 1
    }
  }

  return names
}

function parameterListName(before: string): string | undefined {
  if (before.endsWith('>')) {
    let depth = 0
    for (let i = before.length - 1; i >= 0; i--) {
      if (before[i] === '>') depth++
      else if (before[i] === '<' && --depth === 0) {
        before = before.slice(0, i).trimEnd()
        break
      }
    }
  }
  const match = /(@?[A-Za-z_]\w*)$/.exec(before)
  if (!match) return undefined
  const name = match[1]!
  if (/^(?:public|protected|internal|private|static|unsafe|async|extern|volatile|required|partial|readonly|ref|scoped|abstract|sealed|virtual|override|new|delegate|event|const|fixed|void|where|base|this)$/.test(name)) {
    return undefined
  }
  return name.replace(/^@/, '')
}

// #endregion

// #region Formatting Helpers

function normalizeFilePath(filePath: string): string {
  return filePath
    .replaceAll('\\', '/')
    .replace(/^\.?\/+/, '')
}

function formatDefinitionList(rows: CsharpSearchRow[]): string {
  return rows
    .map(
      row =>
        `[${row.packageId ?? 'vanilla'}] ${row.namespace ? row.namespace + '.' : ''}${row.typeName} — ${row.filePath} (line ${row.startLine + 1})`,
    )
    .join('\n')
}

function dedentCode(code: string): string {
  const lines = code.split('\n')
  let commonIndent: string | null = null

  for (const line of lines) {
    if (!line.trim()) continue

    const indent = line.match(/^\s*/)![0]

    if (commonIndent === null) {
      commonIndent = indent
      continue
    }

    while (commonIndent && !indent.startsWith(commonIndent)) {
      commonIndent = commonIndent.slice(0, -1)
    }
  }

  if (!commonIndent) {
    return code
  }

  return lines
    .map(line =>
      line.startsWith(commonIndent) ? line.slice(commonIndent.length) : line,
    )
    .join('\n')
}

function countBraceDelta(maskedLine: string): number {
  let delta = 0

  for (const char of maskedLine) {
    if (char === '{') delta += 1
    if (char === '}') delta -= 1
  }

  return delta
}

function generateSignature(block: CodeBlock, maskedLines: string[], startColumn: number): string {
  const lines = block.code.split('\n')
  const output: string[] = []
  let depth = 0
  let hiddenStart = -1

  for (const [i, line] of lines.entries()) {
    const index = block.startLine + i
    const delta = countBraceDelta(maskedLines[index]!.slice(i === 0 ? startColumn : 0))
    if (depth <= 1) {
      output.push(line)
      if (depth === 1 && depth + delta > 1) hiddenStart = index + 2
    } else if (depth + delta <= 1) {
      const indent = line.match(/^\s*/)![0]
      if (hiddenStart !== -1 && hiddenStart <= index) {
        output.push(`${indent}    // ... implementation hidden (lines ${hiddenStart}-${index}) ...`)
      }
      output.push(`${indent}}`)
      hiddenStart = -1
    }
    depth += delta
  }

  return output.join('\n')
}

// #endregion
