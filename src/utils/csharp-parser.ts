import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';
import type { Node, Tree } from 'web-tree-sitter';

export type { Node, Tree } from 'web-tree-sitter';

await Parser.init();
const language = await Language.load(
  fileURLToPath(import.meta.resolve('tree-sitter-c-sharp/tree-sitter-c_sharp.wasm')),
);
const parser = new Parser();
parser.setLanguage(language);

export const CSHARP_TYPE_NODES = new Set([
  'class_declaration',
  'struct_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
]);

const PREPROC_NODES = new Set([
  'preproc_if',
  'preproc_elif',
  'preproc_else',
  'preproc_if_in_attribute_list',
]);

export function withCsharpTree<T>(source: string, fn: (tree: Tree) => T): T {
  const tree = parser.parse(source);
  if (!tree) {
    throw new Error('Failed to parse C# source');
  }
  try {
    return fn(tree);
  } finally {
    tree.delete();
  }
}

export function* unwrapPreproc(nodes: readonly (Node | null)[]): IterableIterator<Node> {
  for (const node of nodes) {
    if (!node) continue;
    if (PREPROC_NODES.has(node.type)) {
      const conditionId = node.childForFieldName('condition')?.id;
      yield* unwrapPreproc(
        conditionId === undefined
          ? node.namedChildren
          : node.namedChildren.filter((child) => child.id !== conditionId),
      );
    } else {
      yield node;
    }
  }
}

export function cleanId(node: Node | null): string | null {
  return node ? node.text.replace(/^@/, '') : null;
}
