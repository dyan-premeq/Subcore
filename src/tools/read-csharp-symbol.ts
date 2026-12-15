import type { Database } from 'bun:sqlite'
import { CSHARP_TYPE_NODES, cleanId, unwrapPreproc, withCsharpTree, type Node } from '../utils/csharp-parser'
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

const MAX_LINES_THRESHOLD = 400

const DIRECT_NAME_MEMBERS = new Set([
  'delegate_declaration',
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'property_declaration',
  'event_declaration',
])

const BLOCK_BODY_MEMBERS = new Set([
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
])

const ACCESSOR_MEMBERS = new Set([
  'property_declaration',
  'indexer_declaration',
  'event_declaration',
])

export async function readCsharpSymbolImpl(
  sandbox: PathSandbox,
  rows: CsharpSearchRow[],
  memberName?: string,
): Promise<CSharpSymbolResult[]> {
  const results: CSharpSymbolResult[] = []
  const orderedRows = [...rows].sort((a, b) =>
    a.filePath < b.filePath
      ? -1
      : a.filePath > b.filePath
        ? 1
        : a.startLine - b.startLine,
  )

  const rowsByFile = new Map<string, CsharpSearchRow[]>()
  for (const row of orderedRows) {
    let group = rowsByFile.get(row.filePath)
    if (!group) {
      group = []
      rowsByFile.set(row.filePath, group)
    }
    group.push(row)
  }

  for (const [filePath, fileRows] of rowsByFile) {
    const content = sandbox.readText(filePath)
    const allLines = content.split(/\r?\n/)

    withCsharpTree(content, tree => {
      const typeNodes = collectTypeNodes(tree.rootNode)

      for (const row of fileRows) {
        const typeNode = findTypeNode(typeNodes, row)
        if (!typeNode) continue

        const targetNodes = memberName
          ? extractMemberNodes(typeNode, memberName)
          : [typeNode]

        for (const targetNode of targetNodes) {
          const block = sliceNodeBlock(allLines, targetNode)
          const isTruncated = block.lineCount > MAX_LINES_THRESHOLD
          const code = memberName
            ? dedentCode(isTruncated ? block.code.split('\n', MAX_LINES_THRESHOLD).join('\n') : block.code)
            : isTruncated ? generateSignature(allLines, typeNode) : block.code

          results.push({
            filePath: row.filePath,
            startLine: block.startLine,
            lineCount: block.lineCount,
            code,
            isTruncated,
            nextLine: memberName && isTruncated ? block.startLine + MAX_LINES_THRESHOLD + 1 : undefined,
          })
        }
      }
    })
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

// #region CST Type & Member Extraction

function collectTypeNodes(container: Node, out: Node[] = []): Node[] {
  for (const child of unwrapPreproc(container.namedChildren)) {
    if (CSHARP_TYPE_NODES.has(child.type)) {
      out.push(child)
      const body = child.childForFieldName('body')
      if (body && body.type === 'declaration_list') {
        collectTypeNodes(body, out)
      }
    } else if (child.type === 'namespace_declaration') {
      const body = child.childForFieldName('body')
      if (body) collectTypeNodes(body, out)
    } else if (child.type === 'file_scoped_namespace_declaration') {
      collectTypeNodes(child, out)
    }
  }
  return out
}

function findTypeNode(typeNodes: readonly Node[], row: CsharpSearchRow): Node | undefined {
  return typeNodes.find(node => {
    const nameNode = node.childForFieldName('name')
    return nameNode !== null && cleanId(nameNode) === row.typeName && nameNode.startPosition.row === row.startLine
  })
}

function sliceNodeBlock(allLines: string[], node: Node): CodeBlock {
  const startRow = node.startPosition.row
  const endRow = node.endPosition.row
  const slice = allLines.slice(startRow, endRow + 1)

  if (slice.length > 0) {
    if (allLines[endRow]!.slice(node.endPosition.column).trim() !== '') {
      slice[slice.length - 1] = slice[slice.length - 1]!.slice(0, node.endPosition.column)
    }
    if (allLines[startRow]!.slice(0, node.startPosition.column).trim() !== '') {
      slice[0] = slice[0]!.slice(node.startPosition.column)
    }
  }

  return {
    startLine: startRow,
    lineCount: slice.length,
    code: slice.join('\n'),
  }
}

function extractMemberNodes(typeNode: Node, memberName: string): Node[] {
  const body = typeNode.childForFieldName('body')
  if (!body) return []

  const members = unwrapPreproc(body.namedChildren)
  const matched: Node[] = []

  if (typeNode.type === 'enum_declaration') {
    for (const m of members) {
      if (m.type === 'enum_member_declaration' && cleanId(m.childForFieldName('name')) === memberName) {
        matched.push(m)
      }
    }
    return matched
  }

  for (const m of members) {
    if (CSHARP_TYPE_NODES.has(m.type) || DIRECT_NAME_MEMBERS.has(m.type)) {
      if (cleanId(m.childForFieldName('name')) === memberName) {
        matched.push(m)
      }
    } else if (m.type === 'field_declaration' || m.type === 'event_field_declaration') {
      const varDecl = m.namedChildren.find(c => c.type === 'variable_declaration')
      if (varDecl?.namedChildren.some(d => d.type === 'variable_declarator' && cleanId(d.childForFieldName('name')) === memberName)) {
        matched.push(m)
      }
    } else if (m.type === 'indexer_declaration') {
      if (memberName === 'this' || memberName === 'Item') {
        matched.push(m)
      }
    } else if (m.type === 'operator_declaration' || m.type === 'conversion_operator_declaration') {
      if (memberName === 'operator') {
        matched.push(m)
      }
    }
  }

  return matched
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

function collectOutermostInitializers(node: Node, out: Node[]): void {
  if (node.type === 'initializer_expression') {
    if (node.startPosition.row < node.endPosition.row) {
      out.push(node)
    }
    return
  }
  for (const child of node.namedChildren) {
    collectOutermostInitializers(child, out)
  }
}

function collectCollapsibleBlocks(typeNode: Node): Node[] {
  const body = typeNode.childForFieldName('body')
  if (!body) return []

  const blocks: Node[] = []
  for (const m of unwrapPreproc(body.namedChildren)) {
    if (CSHARP_TYPE_NODES.has(m.type)) {
      const nestedBody = m.childForFieldName('body')
      if (nestedBody && nestedBody.startPosition.row < nestedBody.endPosition.row) {
        blocks.push(nestedBody)
      }
    } else if (BLOCK_BODY_MEMBERS.has(m.type)) {
      const mBody = m.childForFieldName('body')
      if (mBody && mBody.type === 'block' && mBody.startPosition.row < mBody.endPosition.row) {
        blocks.push(mBody)
      }
    } else if (ACCESSOR_MEMBERS.has(m.type)) {
      const accessors = m.childForFieldName('accessors')
      if (accessors && accessors.type === 'accessor_list' && accessors.startPosition.row < accessors.endPosition.row) {
        blocks.push(accessors)
      }
      if (m.type === 'property_declaration') {
        const value = m.childForFieldName('value')
        if (value) collectOutermostInitializers(value, blocks)
      }
    } else if (m.type === 'field_declaration' || m.type === 'event_field_declaration') {
      const varDecl = m.namedChildren.find(c => c.type === 'variable_declaration')
      if (varDecl) {
        for (const d of varDecl.namedChildren) {
          if (d.type === 'variable_declarator') {
            collectOutermostInitializers(d, blocks)
          }
        }
      }
    }
  }

  blocks.sort((a, b) => a.startPosition.row - b.startPosition.row || a.startPosition.column - b.startPosition.column)
  return blocks
}

function generateSignature(allLines: string[], typeNode: Node): string {
  if (typeNode.type === 'enum_declaration') {
    return sliceNodeBlock(allLines, typeNode).code
  }

  const collapsible = collectCollapsibleBlocks(typeNode)
  const startRow = typeNode.startPosition.row
  const endRow = typeNode.endPosition.row
  const trimStart = allLines[startRow]!.slice(0, typeNode.startPosition.column).trim() !== ''
  const trimEnd = allLines[endRow]!.slice(typeNode.endPosition.column).trim() !== ''
  const output: string[] = []

  let row = startRow
  let bi = 0

  while (row <= endRow) {
    while (bi < collapsible.length && collapsible[bi]!.startPosition.row < row) {
      bi++
    }
    const b = collapsible[bi]
    if (b && b.startPosition.row === row) {
      const startLine = allLines[row]!
      output.push(row === startRow && trimStart ? startLine.slice(typeNode.startPosition.column) : startLine)

      const hiddenStart = b.startPosition.row + 2
      const hiddenEnd = b.endPosition.row
      const endLineText = allLines[hiddenEnd]!
      const indent = endLineText.match(/^\s*/)![0]
      if (hiddenStart <= hiddenEnd) {
        output.push(`${indent}    // ... implementation hidden (lines ${hiddenStart}-${hiddenEnd}) ...`)
      }

      const suffix = hiddenEnd === endRow && trimEnd
        ? endLineText.slice(b.endPosition.column, typeNode.endPosition.column)
        : endLineText.slice(b.endPosition.column)
      output.push(`${indent}}${suffix}`)

      row = hiddenEnd + 1
      bi++
      continue
    }

    let line = allLines[row]!
    if (row === startRow && trimStart) {
      line = line.slice(typeNode.startPosition.column)
    } else if (row === endRow && trimEnd) {
      line = line.slice(0, typeNode.endPosition.column)
    }
    output.push(line)
    row++
  }

  return output.join('\n')
}
