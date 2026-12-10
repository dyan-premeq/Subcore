import {
  XmlCData,
  XmlDocument,
  XmlElement,
  XmlText,
  type XmlTreeNode,
} from 'libxml2-wasm'

/**
 * One surviving post-patch Def element plus the context Verse.XmlInheritance needs.
 */
export interface DefEntry {
  element: XmlElement
  modId: number
  loadOrder: number
  /** Newly created top-level nodes have no ModContentPack in XmlInheritance. */
  patchAdded: boolean
  changedBy: number[]
}

export interface ResolvedDef {
  element: XmlElement
  changedBy: number[]
}

export interface DefResolution {
  /** Same order as the input entries. Elements remain valid until dispose() is called. */
  resolved: ResolvedDef[]
  dispose(): void
}

const INHERITANCE_ATTRS = ['Name', 'ParentName', 'Abstract', 'Inherit'] as const

/**
 * All fields carrying [XmlInheritanceAllowDuplicateNodes] across Verse + RimWorld.
 * Children of these elements behave like <li> during inheritance (append, never overwrite).
 */
const ALLOW_DUPLICATE_NODES_FIELD_NAMES = new Set([
  'descriptionHyperlinks',
  'forcedTraits',
  'disallowedTraitsWithDegree',
  'agreeableTraits',
  'disagreeableTraits',
  'nullifyingTraitDegrees',
])

/**
 * Register templates, link each child to its selected parent, and resolve top-down
 * directly on libxml2-wasm DOM nodes (Verse.XmlInheritance).
 *
 * Input elements are never mutated; any merged or attribute-stripped element is
 * allocated inside an owned working XmlDocument freed by the returned `dispose()`.
 */
export function processDefs(entries: DefEntry[]): DefResolution {
  const workDoc = XmlDocument.create()
  try {
    const workRoot = workDoc.createRoot('Defs')
    const registry = new Map<string, DefEntry[]>()
    const rejected = new Set<DefEntry>()

    for (const entry of entries) {
      const nameAttr = entry.element.attr('Name')
      if (!nameAttr) continue
      const name = nameAttr.value
      const candidates = registry.get(name) ?? []
      if (candidates.some(candidate => inheritanceOwner(candidate) === inheritanceOwner(entry))) {
        rejected.add(entry)
      } else {
        candidates.push(entry)
        registry.set(name, candidates)
      }
    }

    const children = new Map<DefEntry, DefEntry[]>()
    const resolved = new Map<DefEntry, ResolvedDef>()
    const ownedElements = new Set<XmlElement>()
    const queue: DefEntry[] = []

    for (const entry of entries) {
      const parentAttr = rejected.has(entry) ? null : entry.element.attr('ParentName')
      const parent = parentAttr ? bestParent(registry.get(parentAttr.value) ?? [], entry) : undefined
      if (parent) {
        const siblings = children.get(parent) ?? []
        siblings.push(entry)
        children.set(parent, siblings)
      } else {
        resolved.set(entry, { element: entry.element, changedBy: entry.changedBy })
        queue.push(entry)
      }
    }

    // A child receives the selected parent's complete attribution even if it has direct changes.
    for (const parent of queue) {
      const inherited = resolved.get(parent)!
      for (const child of children.get(parent) ?? []) {
        const merged = copyElementInto(
          inherited.element,
          () => workRoot.addElement(child.element.name),
        )
        ensureElementNamespaces(child.element, merged)
        if (merged.prefix !== child.element.prefix) merged.prefix = child.element.prefix
        recursiveNodeCopyOverwriteElements(child.element, merged)
        ownedElements.add(merged)
        resolved.set(child, {
          element: merged,
          changedBy: [...new Set([...inherited.changedBy, ...child.changedBy])],
        })
        queue.push(child)
      }
    }

    const finalResolved = entries.map(entry => {
      // GetResolvedNodeFor returns the original XML node for any node unreachable from a root (cycles).
      const res = resolved.get(entry) ?? { element: entry.element, changedBy: entry.changedBy }
      if (!hasInheritanceAttr(res.element)) return res
      const target = ownedElements.has(res.element)
        ? res.element
        : copyElementInto(res.element, name => workRoot.addElement(name))
      stripInheritanceAttrs(target)
      return { element: target, changedBy: res.changedBy }
    })

    return {
      resolved: finalResolved,
      dispose: () => workDoc.dispose(),
    }
  } catch (error) {
    workDoc.dispose()
    throw error
  }
}

function inheritanceOwner(entry: DefEntry): number | null {
  return entry.patchAdded ? null : entry.modId
}

/** Verse.XmlInheritance.GetBestParentFor, including the null-ModContentPack branch. */
function bestParent(candidates: DefEntry[], child: DefEntry): DefEntry | undefined {
  const patchParent = candidates.find(entry => entry.patchAdded)
  if (child.patchAdded) {
    if (patchParent) return patchParent
    let best: DefEntry | undefined
    for (const entry of candidates) {
      if (!entry.patchAdded && (!best || entry.loadOrder < best.loadOrder)) best = entry
    }
    return best
  }
  let best: DefEntry | undefined
  for (const entry of candidates) {
    if (!entry.patchAdded && entry.loadOrder <= child.loadOrder && (!best || entry.loadOrder > best.loadOrder)) {
      best = entry
    }
  }
  return best ?? patchParent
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

// #region Merge (game: Verse.XmlInheritance.RecursiveNodeCopyOverwriteElements)

function hasInheritanceAttr(el: XmlElement): boolean {
  return INHERITANCE_ATTRS.some(attr => el.attr(attr) !== null)
}

function stripInheritanceAttrs(el: XmlElement): void {
  for (const name of INHERITANCE_ATTRS) {
    el.attr(name)?.remove()
  }
}

function isListElement(el: XmlElement): boolean {
  return el.name === 'li' || (el.parent !== null && ALLOW_DUPLICATE_NODES_FIELD_NAMES.has(el.parent.name))
}

function removeAllChildren(el: XmlElement): void {
  while (el.firstChild) {
    el.firstChild.remove()
  }
}

function recursiveNodeCopyOverwriteElements(child: XmlElement, current: XmlElement): void {
  const inheritAttr = child.attr('Inherit')
  if (inheritAttr && inheritAttr.value.toLowerCase() === 'false') {
    removeAllChildren(current)
    for (const item of meaningfulChildren(child)) {
      cloneTreeNode(item, {
        element: name => current.addElement(name),
        text: content => current.addText(content),
        cdata: content => current.addCData(content),
      })
    }
    ensureElementNamespaces(child, current)
    for (const attr of child.attrs) {
      if (attr.name !== 'Inherit') {
        current.setAttr(attr.name, attr.value, attr.prefix || undefined)
      }
    }
    return
  }

  for (const attr of [...current.attrs]) attr.remove()
  ensureElementNamespaces(child, current)
  for (const attr of child.attrs) {
    current.setAttr(attr.name, attr.value, attr.prefix || undefined)
  }

  let hasElementChild = false
  let textChild: XmlText | null = null
  for (const item of meaningfulChildren(child)) {
    if (item instanceof XmlText) {
      textChild = item
    } else if (item instanceof XmlElement) {
      hasElementChild = true
    }
  }

  if (textChild !== null) {
    // Verse.XmlInheritance.cs:335-341 removes via foreach over ChildNodes;
    // .NET RemoveChild nulls NextSibling so the loop stops after the first child.
    current.firstChild?.remove()
    current.addText(textChild.content)
    return
  }

  if (!hasElementChild) {
    for (let c = current.firstChild; c; c = c.next) {
      if (c instanceof XmlElement) return
    }
    // Same .NET foreach/RemoveChild quirk (Verse.XmlInheritance.cs:363-369).
    current.firstChild?.remove()
    return
  }

  for (let item = child.firstChild; item; item = item.next) {
    if (!(item instanceof XmlElement)) continue
    if (isListElement(item)) {
      copyElementInto(item, name => current.addElement(name))
      continue
    }
    const existing = childElement(current, item.name)
    if (existing !== null) {
      recursiveNodeCopyOverwriteElements(item, existing)
      continue
    }
    copyElementInto(item, name => current.addElement(name))
  }
}

// #endregion

// #region Shared libxml2-wasm DOM helpers

export function childElements(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = []
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement) out.push(child)
  }
  return out
}

export function childElement(el: XmlElement, name: string): XmlElement | null {
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement && child.name === name) return child
  }
  return null
}

export function directChildText(el: XmlElement, name: string): string | null {
  return childElement(el, name)?.content.trim() ?? null
}

/**
 * Significant children of an element, mirroring RimWorld's
 * XmlReaderSettings { IgnoreWhitespace = true, IgnoreComments = true }.
 */
export function meaningfulChildren(el: XmlElement): XmlTreeNode[] {
  const out: XmlTreeNode[] = []
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement || child instanceof XmlCData) {
      out.push(child)
    } else if (child instanceof XmlText && child.content.trim() !== '') {
      out.push(child)
    }
  }
  return out
}

export interface NodeSink {
  element(name: string): XmlElement
  text(content: string): XmlText
  cdata(content: string): XmlCData
}

export function cloneTreeNode(src: XmlTreeNode, sink: NodeSink): XmlTreeNode | null {
  if (src instanceof XmlElement) return copyElementInto(src, name => sink.element(name))
  if (src instanceof XmlText) return src.content.trim() !== '' ? sink.text(src.content) : null
  if (src instanceof XmlCData) return sink.cdata(src.content)
  return null
}

function ensureElementNamespaces(src: XmlElement, dst: XmlElement): void {
  const existingNs = dst.namespaces
  for (const [prefix, uri] of Object.entries(src.nsDeclarations)) {
    if (!(prefix in existingNs)) {
      dst.addNsDeclaration(uri, prefix || undefined)
      existingNs[prefix] = uri
    }
  }
  const ensurePrefix = (prefix: string) => {
    if (!prefix || prefix in existingNs) return
    const uri = src.namespaceForPrefix(prefix)
    if (uri !== null) {
      dst.addNsDeclaration(uri, prefix)
      existingNs[prefix] = uri
    }
  }
  ensurePrefix(src.prefix)
  for (const attr of src.attrs) ensurePrefix(attr.prefix)
}

export function copyElementInto(src: XmlElement, create: (name: string) => XmlElement): XmlElement {
  const dst = create(src.name)
  ensureElementNamespaces(src, dst)
  if (src.prefix) dst.prefix = src.prefix
  for (const attr of src.attrs) {
    dst.setAttr(attr.name, attr.value, attr.prefix || undefined)
  }
  for (const child of meaningfulChildren(src)) {
    cloneTreeNode(child, {
      element: name => dst.addElement(name),
      text: content => dst.addText(content),
      cdata: content => dst.addCData(content),
    })
  }
  return dst
}

// #endregion
