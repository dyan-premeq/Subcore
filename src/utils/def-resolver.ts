import type { Def, XmlNode, XmlObject } from '../types'
import { compareStrings } from './compare'

/**
 * One indexed def plus the context Verse.XmlInheritance needs.
 */
export interface DefEntry {
  def: Def
  modId: number
  loadOrder: number
  /** Newly created top-level nodes have no ModContentPack in XmlInheritance. */
  patchAdded: boolean
  changedBy: number[]
}

interface ResolvedDef {
  def: Def
  changedBy: number[]
}

export type DefResolveIssueKind = 'missing-parent' | 'cycle' | 'duplicate-name'

export interface DefResolveIssue {
  kind: DefResolveIssueKind
  /** the @Name / @ParentName involved */
  name: string
  modId: number
  loadOrder: number
  defName: string | null
  detail: string
}

export interface DefResolution {
  /** same order as the input entries */
  resolved: ResolvedDef[]
  issues: DefResolveIssue[]
}

/** Register templates, link each child to its selected parent, then resolve from the roots (Verse.XmlInheritance). */
export function processDefs(entries: DefEntry[]): DefResolution {
  const registry = new Map<string, DefEntry[]>()
  const rejected = new Set<DefEntry>()
  const issues: DefResolveIssue[] = []
  const report = (kind: DefResolveIssueKind, entry: DefEntry, name: string, detail: string) => {
    issues.push({ kind, name, modId: entry.modId, loadOrder: entry.loadOrder, defName: entry.def.defName ?? null, detail })
  }

  for (const entry of entries) {
    const name = entry.def['@_Name']
    if (!name) continue
    const candidates = registry.get(name) ?? []
    if (candidates.some(candidate => inheritanceOwner(candidate) === inheritanceOwner(entry))) {
      report('duplicate-name', entry, name, `duplicate @Name "${name}" inside one mod; keeping the first registration`)
      rejected.add(entry)
    } else {
      candidates.push(entry)
      registry.set(name, candidates)
    }
  }
  for (const candidates of registry.values()) candidates.sort((a, b) => a.loadOrder - b.loadOrder)

  const children = new Map<DefEntry, DefEntry[]>()
  const resolved = new Map<DefEntry, ResolvedDef>()
  const queue: DefEntry[] = []
  for (const entry of entries) {
    const name = rejected.has(entry) ? undefined : entry.def['@_ParentName']
    const parent = name && bestParent(registry.get(name) ?? [], entry)
    if (parent) {
      const siblings = children.get(parent) ?? []
      siblings.push(entry)
      children.set(parent, siblings)
    } else {
      if (name) {
        report('missing-parent', entry, name, `parent "${name}" not found at load order ${entry.loadOrder}`)
      }
      resolved.set(entry, asRoot(entry))
      queue.push(entry)
    }
  }

  // A child receives the selected parent's complete attribution even if it has direct changes.
  for (const parent of queue) {
    const inherited = resolved.get(parent)!
    for (const child of children.get(parent) ?? []) {
      resolved.set(child, {
        def: sortDefKeys(stripInheritanceAttrs(mergeNodes(inherited.def, child.def) as Def)),
        changedBy: [...new Set([...inherited.changedBy, ...child.changedBy])],
      })
      queue.push(child)
    }
  }

  return {
    resolved: entries.map(entry => {
      const result = resolved.get(entry)
      if (result) return result
      // GetResolvedNodeFor returns the original XML for every node unreachable from a root.
      const name = entry.def['@_ParentName']!
      report('cycle', entry, name, `unresolved cyclic inheritance through "${name}"; using the original definition`)
      return asRoot(entry)
    }),
    issues,
  }
}

function asRoot(entry: DefEntry): ResolvedDef {
  return { def: sortDefKeys(stripInheritanceAttrs(entry.def)), changedBy: entry.changedBy }
}

function inheritanceOwner(entry: DefEntry): number | null {
  return entry.patchAdded ? null : entry.modId
}

/** Verse.XmlInheritance.GetBestParentFor, including the null-ModContentPack branch. */
function bestParent(candidates: DefEntry[], child: DefEntry): DefEntry | undefined {
  const patchParent = candidates.find(entry => entry.patchAdded)
  if (child.patchAdded) return patchParent ?? candidates[0]
  return candidates.findLast(entry => !entry.patchAdded && entry.loadOrder <= child.loadOrder) ?? patchParent
}

// #region MayRequire

/**
 * Node-level load condition: MayRequire = every listed packageId must be
 * active, MayRequireAnyOf = at least one. Matching is case-insensitive and
 * ignores `|postfix` suffixes (game: GetActiveModWithIdentifier(ignorePostfix)).
 */
export function isMayRequireSatisfied(
  mayRequire: string | undefined,
  mayRequireAnyOf: string | undefined,
  activePackageIds: ReadonlySet<string>,
): boolean {
  const isActive = (raw: string): boolean =>
    activePackageIds.has(raw.trim().toLowerCase().split('|')[0]!)

  if (mayRequire && !mayRequire.split(',').every(isActive)) return false
  if (mayRequireAnyOf && !mayRequireAnyOf.split(',').some(isActive)) return false
  return true
}

// #endregion

// #region Merge (game: RecursiveNodeCopyOverwriteElements)

const INHERITANCE_ATTRS = new Set(['@_Name', '@_ParentName', '@_Abstract', '@_Inherit'])

/** Remove the inheritance machinery attributes from a resolved def. */
function stripInheritanceAttrs<T extends XmlNode>(node: T): T {
  if (!isXmlObject(node)) return node
  const result: XmlObject = {}
  for (const [key, value] of Object.entries(node)) {
    if (!INHERITANCE_ATTRS.has(key)) result[key] = value
  }
  return result as T
}

function mergeNodes(parent: XmlNode, child: XmlNode): XmlNode {
  // empty child element: keep the parent's children (game rule)
  if (child === undefined || child === null || child === '') return parent
  if (parent === undefined || parent === null) return child

  // <li> lists append (game: XmlInheritanceAllowDuplicate fields)
  if (Array.isArray(parent) && Array.isArray(child)) return [...parent, ...child]

  if (isXmlObject(parent) && isXmlObject(child)) {
    const inherit = child['@_Inherit']
    if (typeof inherit === 'string' && inherit.toLowerCase() === 'false') {
      // Inherit=false: discard the parent's content entirely; the Inherit
      // marker itself must not leak into the result
      const { '@_Inherit': _drop, ...rest } = child
      return rest
    }

    const childText = child['#text']
    if (typeof childText === 'string') {
      // child has a text value: all of the parent's child nodes are dropped
      const result: XmlObject = { '#text': childText }
      for (const [key, value] of Object.entries(child)) {
        if (key.startsWith('@_')) result[key] = value
      }
      return result
    }

    const result: XmlObject = {}

    // attributes: the child's attribute set fully replaces the parent's
    for (const [key, value] of Object.entries(child)) {
      if (key.startsWith('@_')) result[key] = value
    }
    const text = child['#text'] ?? parent['#text']
    if (text !== undefined) result['#text'] = text

    // elements: same-name recursion; parent-only elements are kept
    for (const [key, value] of Object.entries(parent)) {
      if (key.startsWith('@_') || key === '#text') continue
      const childValue = child[key]
      result[key] = childValue === undefined ? value : mergeNodes(value, childValue)
    }
    // child-only elements append
    for (const [key, value] of Object.entries(child)) {
      if (key.startsWith('@_') || key === '#text') continue
      if (result[key] === undefined) result[key] = value
    }
    return result
  }

  return child
}

// #endregion

function sortDefKeys(def: Def): Def {
  const priorityKeys = ['defName', 'label', 'description']
  const sorted: Def = {}

  const keys = Object.keys(def).sort((a, b) => {
    const idxA = priorityKeys.indexOf(a)
    const idxB = priorityKeys.indexOf(b)

    if (idxA !== -1 && idxB !== -1) return idxA - idxB
    if (idxA !== -1) return -1
    if (idxB !== -1) return 1

    return compareStrings(a, b)
  })

  keys.forEach(key => (sorted[key] = def[key]))

  return sorted
}

function isXmlObject(item: unknown): item is XmlObject {
  return Boolean(item) && typeof item === 'object' && !Array.isArray(item)
}
