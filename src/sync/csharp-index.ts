import { maskCsharp } from '../utils/csharp-lexer'
import { extractHarmonyPatches } from '../utils/harmony-parse'
import type { CsharpInsertRow } from '../repositories/csharp-repo'

const IDENTIFIER = String.raw`@?[\p{L}_][\p{L}\p{N}_]*`
const DECLARATIONS = new RegExp(
  String.raw`(?<![\w@])namespace\s+(${IDENTIFIER}(?:\s*\.\s*${IDENTIFIER})*)\s*([;{])` +
  String.raw`|(?<![\w@])(?:class|struct|interface|enum|record(?:\s+(?:class|struct))?)\s+(${IDENTIFIER})(?=\s*(?:[<(:{;]|where\b))` +
  String.raw`|[{}\n]`,
  'gu',
)

function extractTypeDeclarations(content: string): Omit<CsharpInsertRow, 'filePath' | 'modId'>[] {
  const rows: Omit<CsharpInsertRow, 'filePath' | 'modId'>[] = []
  const namespaces: { depth: number; parent: string }[] = []
  let namespace = ''
  let depth = 0
  let line = 0

  for (const [text, name, delimiter, typeName] of maskCsharp(content).matchAll(DECLARATIONS)) {
    if (name !== undefined) {
      if (delimiter === '{') namespaces.push({ depth: ++depth, parent: namespace })
      namespace = (namespace ? namespace + '.' : '') + name.replace(/[\s@]/g, '')
    } else if (typeName !== undefined) {
      rows.push({ namespace, typeName: typeName.replace(/^@/, ''), startLine: line })
    } else if (text === '{') {
      depth++
    } else if (text === '}') {
      if (namespaces.at(-1)?.depth === depth) namespace = namespaces.pop()!.parent
      depth--
    }
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) line++
  }
  return rows
}

export function analyzeCsharp(content: string, skipHarmony: boolean) {
  return {
    types: extractTypeDeclarations(content),
    patches: !skipHarmony && /Harmony|\.\s*Patch(?:All)?\s*\(/.test(content)
      ? extractHarmonyPatches(content)
      : [],
  }
}
