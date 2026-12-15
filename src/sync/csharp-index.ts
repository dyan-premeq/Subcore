import {
  CSHARP_TYPE_NODES,
  cleanId,
  unwrapPreproc,
  withCsharpTree,
  type Node,
} from '../utils/csharp-parser'
import { extractHarmonyPatches } from '../utils/harmony-parse'
import type { CsharpInsertRow } from '../repositories/csharp-repo'

type TypeDeclRow = Omit<CsharpInsertRow, 'filePath' | 'modId'>

function extractTypeDeclarations(root: Node): TypeDeclRow[] {
  const rows: TypeDeclRow[] = []

  function walk(nodes: readonly (Node | null)[], namespace: string): void {
    for (const node of unwrapPreproc(nodes)) {
      if (node.type === 'file_scoped_namespace_declaration') {
        const name = node.childForFieldName('name')
        if (name) {
          const ns = name.text.replace(/[\s@]/g, '')
          if (ns) namespace = namespace ? `${namespace}.${ns}` : ns
        }
      } else if (node.type === 'namespace_declaration') {
        const name = node.childForFieldName('name')
        const body = node.childForFieldName('body')
        if (body) {
          const ns = name ? name.text.replace(/[\s@]/g, '') : ''
          const childNs = ns ? (namespace ? `${namespace}.${ns}` : ns) : namespace
          walk(body.namedChildren, childNs)
        }
      } else if (CSHARP_TYPE_NODES.has(node.type)) {
        const nameNode = node.childForFieldName('name')
        const typeName = cleanId(nameNode)
        if (nameNode && typeName) {
          rows.push({ namespace, typeName, startLine: nameNode.startPosition.row })
        }
        if (node.type !== 'enum_declaration') {
          const body = node.childForFieldName('body')
          if (body) walk(body.namedChildren, namespace)
        }
      }
    }
  }

  walk(root.namedChildren, '')
  return rows
}

export function analyzeCsharp(content: string, skipHarmony: boolean) {
  return withCsharpTree(content, (tree) => ({
    types: extractTypeDeclarations(tree.rootNode),
    patches: !skipHarmony && /Harmony|\.\s*Patch(?:All)?\s*\(/.test(content)
      ? extractHarmonyPatches(tree.rootNode)
      : [],
  }))
}
