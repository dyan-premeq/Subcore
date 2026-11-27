import {
  XmlCData,
  XmlDocument,
  XmlElement,
  XmlNode,
  XmlText,
  XmlTreeNode,
} from 'libxml2-wasm'
import { readFile } from 'node:fs/promises'
import type { AssetFileRef } from './asset-scan'
import { isMayRequireSatisfied } from './def-resolver'

// #region Public interface

export type PatchOpStatus =
  | 'applied' // op reported success (after the success modifier)
  | 'no-match' // xpath selected nothing
  | 'failed' // matched but the operation returned false
  | 'skipped' // inside a Sequence after an earlier failure (never ran)
  | 'error' // xpath evaluation / malformed operation threw
  | 'unsupported-custom' // custom C# PatchOperation subclass
  | 'not-evaluated' // static compatibility audit

/** An operation in application order, with its patch file and owning mod. */
export interface PatchOpRecord extends NodeOrigin {
  /** document-order index across all operations, nesting flattened DFS */
  seq: number
  /** normalized lowercase op class, e.g. 'patchoperationadd' */
  opClass: string
  xpath: string | null
  /** defNames of the defs this op selected or introduced (backfilled for reverse lookup) */
  targetDefs: string[]
  status: PatchOpStatus
}

export interface PatchEvaluatorOptions {
  /**
   * Display names of profile-active mods, for PatchOperationFindMod
   * (game: ModLister.HasActiveModWithName — exact, case-sensitive).
   */
  activeModNames: ReadonlySet<string>
  /** Normalized (lowercase, no-suffix) active packageIds for ListFromXml MayRequire filtering; omit in static metadata scans. */
  activePackageIds?: ReadonlySet<string>
  onFindMod?: (names: string[]) => void
  onMayRequire?: (mayRequire?: string, mayRequireAnyOf?: string) => void
}

// #endregion

interface NodeOrigin {
  modId: number
  loadOrder: number
  filePath: string
}

/**
 * The PatchOperations interpreter: the only code holding .NET change
 * semantics. Builds the unified `<Defs>` tree exactly like
 * LoadedModManager.CombineIntoUnifiedXML (same-name defs coexist, no
 * merging), applies every patch in game order (XPath 1.0 via libxml2-wasm,
 * matching System.Xml.XmlDocument.SelectNodes), then serializes each def
 * back to XML text at the pipeline boundary.
 *
 * All "is it active" judgments (FindMod) run against the dev profile, never
 * against the player's ModsConfig.
 */
export class PatchEvaluator {
  private readonly doc: XmlDocument
  private readonly defsRoot: XmlElement
  /** `/` document node: context for both `Defs/...` and `/Defs/...` XPaths. */
  private readonly docNode: XmlNode

  /**
   * Keyed by libxml2 C node pointer because libxml2-wasm constructs a fresh
   * JS wrapper object on each traversal/query call. Any top-level def
   * removed or replaced MUST go through `releaseIfTopLevelDef` before calling
   * `.remove()` so freed WASM addresses cannot alias new nodes.
   */
  private readonly nodeSource = new Map<number, NodeOrigin & { patchAdded: boolean }>()
  /** Direct changes to each surviving top-level element. Inheritance is resolved later. */
  private readonly changedDefs = new Map<number, Set<number>>()

  readonly opRecords: PatchOpRecord[] = []

  private readonly options: PatchEvaluatorOptions
  private seq = 0

  constructor(options: PatchEvaluatorOptions) {
    this.options = options
    this.doc = XmlDocument.create()
    this.defsRoot = this.doc.createRoot('Defs')
    const rootNode = this.doc.get('/')
    if (!rootNode) {
      this.doc.dispose()
      throw new Error('Failed to obtain document node for PatchEvaluator')
    }
    this.docNode = rootNode
  }

  dispose(): void {
    this.nodeSource.clear()
    this.changedDefs.clear()
    this.doc.dispose()
  }

  [Symbol.dispose](): void {
    this.dispose()
  }

  // #region Tree building (game: CombineIntoUnifiedXML)

  /**
   * Mounts files in profile and load-folder enumeration order. The raw index
   * consumes the same file contents before patches run.
   * Unreadable/unparseable files are warned about and skipped (game:
   * LoadableXmlAsset with xmlDoc == null).
   */
  async buildTree(
    files: AssetFileRef[],
    onFile?: (ref: AssetFileRef, xml: string) => void,
  ): Promise<void> {
    for (const ref of files) {
      const parsed = await this.parseXmlDoc(ref, 'Defs')
      if (!parsed) continue
      try {
        onFile?.(ref, parsed.xml)
        const { modId, loadOrder, filePath } = ref
        const source = { modId, loadOrder, filePath, patchAdded: false }
        for (const child of childElements(parsed.doc.root)) {
          const imported = copyElementInto(child, name => this.defsRoot.addElement(name))
          this.nodeSource.set(nodePtr(imported), source)
        }
      } finally {
        parsed.doc.dispose()
      }
    }
  }

  // #endregion

  // #region Patch application (game: ModContentPack.LoadPatches + ApplyPatches)

  /**
   * Applies every patch file in game order: mod loadOrder × file enumeration
   * × document order (`<Patch>` roots, `<Operation>` children only).
   */
  async applyPatches(files: AssetFileRef[]): Promise<void> {
    for (const ref of files) {
      const parsed = await this.parseXmlDoc(ref, 'Patch')
      if (!parsed) continue
      const fileDoc = parsed.doc
      try {
        if (this.options.onMayRequire) this.collectListMayRequires(fileDoc.root)
        for (const opEl of childElements(fileDoc.root)) {
          if (opEl.name !== 'Operation') {
            console.warn(
              `[patch-evaluator] unexpected element in patch XML ${ref.filePath}, expected 'Operation'`,
            )
            continue
          }
          this.applyOperation(opEl, ref)
        }
      } finally {
        fileDoc.dispose()
      }
    }
  }

  /**
   * Parses patch files and records operation metadata without applying
   * anything, for the regression:patches --workshop compatibility audit.
   */
  async collectPatchMetadata(files: AssetFileRef[]): Promise<void> {
    for (const ref of files) {
      const parsed = await this.parseXmlDoc(ref, 'Patch')
      if (!parsed) continue
      const fileDoc = parsed.doc
      try {
        for (const opEl of childElements(fileDoc.root)) {
          if (opEl.name !== 'Operation') continue
          this.collectMetadata(opEl, ref)
        }
      } finally {
        fileDoc.dispose()
      }
    }
  }

  private collectMetadata(opEl: XmlElement, ref: AssetFileRef): void {
    const xpath = childText(opEl, 'xpath')
    const opClass = normalizeOpClass(opEl.attr('Class')?.value ?? null)
    this.opRecords.push({
      modId: ref.modId,
      loadOrder: ref.loadOrder,
      filePath: ref.filePath,
      seq: this.seq++,
      opClass,
      xpath,
      targetDefs: [],
      // statically decidable: a custom C# class can never be applied
      status: isKnownOpClass(opClass) ? 'not-evaluated' : 'unsupported-custom',
    })
    this.walkNestedOperations(opEl, nested => this.collectMetadata(nested, ref))
  }

  /** Visits nested operations of containers (match/nomatch/operations li). */
  private walkNestedOperations(opEl: XmlElement, visit: (el: XmlElement) => void): void {
    // <match>/<nomatch> hold a single PatchOperation; <operations> holds a
    // list where each <li> IS the operation element (Class attr on the li)
    for (const name of ['match', 'nomatch']) {
      const branch = childElement(opEl, name)
      if (branch && branch.attr('Class')) visit(branch)
    }
    const operations = childElement(opEl, 'operations')
    if (operations) for (const li of childElements(operations)) if (this.isListItemActive(li)) visit(li)
  }

  private isListItemActive(li: XmlElement): boolean {
    const all = li.attr('MayRequire')?.value
    const any = li.attr('MayRequireAnyOf')?.value
    if (all !== undefined || any !== undefined) {
      this.options.onMayRequire?.(all, any)
    }
    if (!this.options.activePackageIds) return true
    return isMayRequireSatisfied(all, any, this.options.activePackageIds)
  }

  private collectListMayRequires(el: XmlElement): void {
    if (el.name === 'operations' || el.name === 'mods') {
      for (const li of childElements(el)) {
        const all = li.attr('MayRequire')?.value
        const any = li.attr('MayRequireAnyOf')?.value
        if (all !== undefined || any !== undefined) this.options.onMayRequire!(all, any)
      }
    }
    for (const child of childElements(el)) this.collectListMayRequires(child)
  }

  // #endregion

  // #region Operation dispatch (game: PatchOperation.Apply + subclasses)

  /**
   * Applies one operation element. The returned bool is the post-`success`
   * result (game Apply); `record.status` mirrors it for indexing.
   */
  private applyOperation(
    opEl: XmlElement,
    origin: NodeOrigin,
    skipped = false,
  ): boolean {
    const { modId, filePath, loadOrder } = origin
    const record: PatchOpRecord = {
      modId,
      filePath,
      loadOrder,
      seq: this.seq++,
      opClass: normalizeOpClass(opEl.attr('Class')?.value ?? null),
      xpath: null,
      targetDefs: [],
      status: 'applied',
    }
    this.opRecords.push(record)

    if (skipped) {
      // a Sequence stops at its first failure: the rest never runs
      record.status = 'skipped'
      record.xpath = childText(opEl, 'xpath')
      this.walkNestedOperations(opEl, nested => this.applyOperation(nested, origin, true))
      return false
    }

    let raw: boolean
    try {
      raw = this.applyWorker(opEl, record)
    } catch (error) {
      // game: ApplyPatches catches per-patch exceptions and logs an error
      record.status = 'error'
      console.warn(`[patch-evaluator] ${record.opClass} failed in ${filePath}: ${error}`)
      return false
    }
    return this.applySuccessModifier(opEl, record, raw)
  }

  /** game: the `success` field post-processing in PatchOperation.Apply */
  private applySuccessModifier(opEl: XmlElement, record: PatchOpRecord, raw: boolean): boolean {
    const success = childText(opEl, 'success')?.toLowerCase()
    let result = raw
    if (success === 'always') result = true
    else if (success === 'never') result = false
    else if (success === 'invert') result = !raw

    // status mirrors the final Apply result, like the game's
    // neverSucceeded/Complete error log
    if (result && (record.status === 'no-match' || record.status === 'failed')) {
      record.status = 'applied'
    } else if (!result && record.status === 'applied') {
      record.status = 'failed'
    }
    return result
  }

  /** game: PatchOperation.ApplyWorker overrides, dispatched on Class */
  private applyWorker(opEl: XmlElement, record: PatchOpRecord): boolean {
    switch (record.opClass) {
      case 'patchoperationadd':
        return this.opAdd(opEl, record)
      case 'patchoperationinsert':
        return this.opInsert(opEl, record)
      case 'patchoperationreplace':
        return this.opReplace(opEl, record)
      case 'patchoperationremove':
        return this.opRemove(opEl, record)
      case 'patchoperationaddmodextension':
        return this.opAddModExtension(opEl, record)
      case 'patchoperationattributeset':
        return this.opAttribute(opEl, record, 'set')
      case 'patchoperationattributeadd':
        return this.opAttribute(opEl, record, 'add')
      case 'patchoperationattributeremove':
        return this.opAttribute(opEl, record, 'remove')
      case 'patchoperationsetname':
        return this.opSetName(opEl, record)
      case 'patchoperationsequence':
        return this.opSequence(opEl, record)
      case 'patchoperationconditional':
        return this.opConditional(opEl, record)
      case 'patchoperationfindmod':
        return this.opFindMod(opEl, record)
      case 'patchoperationtest':
        return this.opTest(opEl, record)
      default:
        record.status = 'unsupported-custom'
        console.warn(
          `[patch-evaluator] unsupported custom PatchOperation class "${opEl.attr('Class')?.value ?? ''}" in ${record.filePath}`,
        )
        return false
    }
  }

  // #endregion

  // #region Individual operations (each mirrors its decompiled ApplyWorker)

  /**
   * PatchOperationAdd: `<value>` children are appended to (order=Append,
   * default) or prepended into (order=Prepend) each selected node.
   */
  private opAdd(opEl: XmlElement, record: PatchOpRecord): boolean {
    const value = this.requiredValue(opEl, record)
    const prepend = (childText(opEl, 'order') ?? 'Append').toLowerCase() === 'prepend'
    const targets = this.selectElements(opEl, record)
    if (!targets) return false

    const children = meaningfulChildren(value)
    for (const target of targets) {
      if (children.length) this.markChanged(target, record.modId)
      const imported: XmlElement[] = []
      if (prepend) {
        // game: reverse ChildNodes, PrependChild each — equivalent to
        // inserting each in front of the current first child, reversed
        for (const child of [...children].reverse()) {
          const first = target.firstChild
          const created = cloneTreeNode(
            child,
            first
              ? {
                  element: n => first.prependElement(n),
                  text: t => first.prependText(t),
                  cdata: c => first.prependCData(c),
                }
              : {
                  element: n => target.addElement(n),
                  text: t => target.addText(t),
                  cdata: c => target.addCData(c),
                },
          )
          if (created instanceof XmlElement) imported.push(created)
        }
      } else {
        for (const child of children) {
          const created = cloneTreeNode(child, {
            element: n => target.addElement(n),
            text: t => target.addText(t),
            cdata: c => target.addCData(c),
          })
          if (created instanceof XmlElement) imported.push(created)
        }
      }
      this.claimPatchAddedDefs(imported, record)
    }
    return true
  }

  /**
   * PatchOperationInsert: `<value>` children become siblings.
   * order=Append → InsertAfter with the target as a FIXED refChild (game
   * code never moves it), so ≥2 children land in reverse document order;
   * Prepend (the default!) → InsertBefore in reverse.
   */
  private opInsert(opEl: XmlElement, record: PatchOpRecord): boolean {
    const value = this.requiredValue(opEl, record)
    const append = (childText(opEl, 'order') ?? 'Prepend').toLowerCase() === 'append'
    const targets = this.selectTreeNodes(opEl, record)
    if (!targets) return false

    const children = meaningfulChildren(value)
    for (const target of targets) {
      const parent = target.parent
      if (!parent) continue
      if (children.length) this.markChanged(parent, record.modId)
      const imported: XmlElement[] = []
      if (append) {
        // game: parentNode.InsertAfter(..., xmlNode) — refChild stays the
        // target, each child lands directly after it (later child first)
        for (const child of children) {
          const created = cloneTreeNode(child, {
            element: n => target.appendElement(n),
            text: t => target.appendText(t),
            cdata: c => target.appendCData(c),
          })
          if (created instanceof XmlElement) imported.push(created)
        }
      } else {
        for (const child of [...children].reverse()) {
          const created = cloneTreeNode(child, {
            element: n => target.prependElement(n),
            text: t => target.prependText(t),
            cdata: c => target.prependCData(c),
          })
          if (created instanceof XmlElement) imported.push(created)
        }
      }
      this.claimPatchAddedDefs(imported, record)
    }
    return true
  }

  /**
   * PatchOperationReplace: the selected node is replaced by ALL children of
   * `<value>` (decompiled code iterates node.ChildNodes, not just the first).
   */
  private opReplace(opEl: XmlElement, record: PatchOpRecord): boolean {
    const value = this.requiredValue(opEl, record)
    const rawTargets = this.selectTreeNodes(opEl, record)
    if (!rawTargets) return false

    const children = meaningfulChildren(value)
    for (const target of filterOutDescendants(rawTargets)) {
      if (!target.parent) continue
      this.markChanged(target.parent, record.modId)
      const imported: XmlElement[] = []
      for (const child of children) {
        const created = cloneTreeNode(child, {
          element: n => target.prependElement(n),
          text: t => target.prependText(t),
          cdata: c => target.prependCData(c),
        })
        if (created instanceof XmlElement) imported.push(created)
      }
      this.claimPatchAddedDefs(imported, record)
      this.releaseIfTopLevelDef(target)
      target.remove()
    }
    return true
  }

  /** PatchOperationRemove */
  private opRemove(opEl: XmlElement, record: PatchOpRecord): boolean {
    const rawTargets = this.selectTreeNodes(opEl, record)
    if (!rawTargets) return false
    for (const target of filterOutDescendants(rawTargets)) {
      if (!target.parent) continue
      this.markChanged(target.parent, record.modId)
      this.releaseIfTopLevelDef(target)
      target.remove()
    }
    return true
  }

  /**
   * PatchOperationAddModExtension: appends `<value>` children into the
   * selected def's `<modExtensions>` container, creating it if absent.
   */
  private opAddModExtension(opEl: XmlElement, record: PatchOpRecord): boolean {
    const value = this.requiredValue(opEl, record)
    const targets = this.selectElements(opEl, record)
    if (!targets) return false

    const children = meaningfulChildren(value)
    for (const target of targets) {
      // game: xmlNode["modExtensions"] — first direct child by that name
      const existing = childElement(target, 'modExtensions')
      const container = existing ?? target.addElement('modExtensions')
      if (!existing) this.claimPatchAddedDefs([container], record)
      if (!existing || children.length) this.markChanged(container, record.modId)
      for (const child of children) {
        cloneTreeNode(child, {
          element: n => container.addElement(n),
          text: t => container.addText(t),
          cdata: c => container.addCData(c),
        })
      }
    }
    return true
  }

  /**
   * PatchOperationAttribute{Set,Add,Remove}. Note Add only succeeds when the
   * attribute was absent (game returns false otherwise).
   */
  private opAttribute(
    opEl: XmlElement,
    record: PatchOpRecord,
    kind: 'set' | 'add' | 'remove',
  ): boolean {
    const attribute = childText(opEl, 'attribute')
    if (!attribute) {
      record.status = 'failed'
      return false
    }
    const targets = this.selectElements(opEl, record)
    if (!targets) return false

    let result = false
    for (const target of targets) {
      const existing = target.attr(attribute)
      if (kind === 'remove') {
        if (!existing) continue
        existing.remove()
      } else {
        if (kind === 'add' && existing) continue
        target.setAttr(attribute, childText(opEl, 'value') ?? '')
      }
      this.markChanged(target, record.modId)
      result = true
    }
    if (!result) record.status = 'failed'
    return result
  }

  /**
   * PatchOperationSetName: CreateElement(name) + move child nodes — the
   * game copies InnerXml only, so ALL attributes of the original node
   * (@Name/@ParentName/@MayRequire…) are dropped.
   */
  private opSetName(opEl: XmlElement, record: PatchOpRecord): boolean {
    const name = childText(opEl, 'name')
    if (!name) {
      record.status = 'failed'
      return false
    }
    const rawTargets = this.selectElements(opEl, record)
    if (!rawTargets) return false

    for (const target of filterOutDescendants(rawTargets)) {
      if (!target.parent) continue
      const oldPtr = nodePtr(target)
      const renamed = target.prependElement(name)
      for (const child of meaningfulChildren(target)) {
        cloneTreeNode(child, {
          element: n => renamed.addElement(n),
          text: t => renamed.addText(t),
          cdata: c => renamed.addCData(c),
        })
      }
      this.markChanged(target, record.modId)
      const newPtr = nodePtr(renamed)
      const changed = this.changedDefs.get(oldPtr)
      if (changed) this.changedDefs.set(newPtr, new Set(changed))
      this.releaseIfTopLevelDef(target)
      target.remove()
      this.claimPatchAddedDefs([renamed], record)
    }
    return true
  }

  /**
   * PatchOperationSequence: run operations in order, stop at the first
   * failure — remaining ops are recorded as skipped, never applied.
   */
  private opSequence(opEl: XmlElement, record: PatchOpRecord): boolean {
    const operations = childElement(opEl, 'operations')
    if (!operations) return true

    const list = childElements(operations).filter(li => this.isListItemActive(li))
    for (let i = 0; i < list.length; i++) {
      if (this.applyOperation(list[i]!, record)) continue
      // first failure stops the sequence; remaining ops are recorded as
      // skipped but never applied (game: lastFailedOperation semantics)
      for (let j = i + 1; j < list.length; j++) {
        this.applyOperation(list[j]!, record, true)
      }
      return false
    }
    return true
  }

  /**
   * PatchOperationConditional: fall-through semantics copied from the
   * decompiled ApplyWorker — match missing + hit → `nomatch != null`;
   * nomatch missing + no hit → true iff a match exists.
   */
  private opConditional(opEl: XmlElement, record: PatchOpRecord): boolean {
    const match = childElement(opEl, 'match')
    const nomatch = childElement(opEl, 'nomatch')
    const hit = this.selectFirst(record, opEl)

    if (hit) {
      if (match) return this.applyOperation(match, record)
      return nomatch !== null
    }
    if (nomatch) return this.applyOperation(nomatch, record)
    return match !== null
  }

  /**
   * PatchOperationFindMod: any mod display name in `<mods>` matching an
   * active mod (exact, case-sensitive — ModLister.HasActiveModWithName).
   */
  private opFindMod(opEl: XmlElement, record: PatchOpRecord): boolean {
    const modsEl = childElement(opEl, 'mods')
    const names: string[] = []
    if (modsEl) {
      for (const li of childElements(modsEl)) {
        if (!this.isListItemActive(li)) continue
        const name = li.content.trim()
        if (name) names.push(name)
      }
    }
    const match = childElement(opEl, 'match')
    const nomatch = childElement(opEl, 'nomatch')

    this.options.onFindMod?.(names)
    if (names.some(name => this.options.activeModNames.has(name))) {
      if (match) return this.applyOperation(match, record)
      return true
    }
    if (nomatch) return this.applyOperation(nomatch, record)
    return true
  }

  /** PatchOperationTest: true iff the xpath selects at least one node. */
  private opTest(opEl: XmlElement, record: PatchOpRecord): boolean {
    const hit = this.selectFirst(record, opEl)
    if (!hit) record.status = 'no-match'
    return hit
  }

  // #endregion

  // #region XPath + bookkeeping helpers

  private selectElements(opEl: XmlElement, record: PatchOpRecord): XmlElement[] | null {
    return this.selectAndRecord(opEl, record, (n): n is XmlElement => n instanceof XmlElement)
  }

  private selectTreeNodes(opEl: XmlElement, record: PatchOpRecord): XmlTreeNode[] | null {
    return this.selectAndRecord(
      opEl,
      record,
      (n): n is XmlTreeNode =>
        n instanceof XmlElement || n instanceof XmlText || n instanceof XmlCData,
    )
  }

  /**
   * Evaluates the op's xpath against the `/` document node. Returns matching
   * nodes matching `guard` with targetDefs backfilled,
   * or null on no-match / error.
   */
  private selectAndRecord<T extends XmlNode>(
    opEl: XmlElement,
    record: PatchOpRecord,
    guard: (node: XmlNode) => node is T,
  ): T[] | null {
    const xpath = childText(opEl, 'xpath')
    if (!xpath) {
      record.status = 'failed'
      console.warn(`[patch-evaluator] operation without <xpath> in ${record.filePath}`)
      return null
    }
    record.xpath = xpath

    let nodes: XmlNode[]
    try {
      nodes = this.docNode.find(xpath)
    } catch (error) {
      record.status = 'error'
      console.warn(`[patch-evaluator] xpath error in ${record.filePath}: ${error}`)
      return null
    }
    const matched = nodes.filter(guard)
    if (matched.length === 0) {
      record.status = 'no-match'
      return null
    }

    for (const node of matched) {
      const def = this.defAncestorOf(node)
      if (def) this.recordTarget(def, record)
    }
    return matched
  }

  /**
   * xpath hit test for Conditional/Test (no targetDefs, no changes marked).
   * Throws on invalid xpath — the caller's catch records status=error.
   */
  private selectFirst(record: PatchOpRecord, opEl: XmlElement): boolean {
    const xpath = childText(opEl, 'xpath')
    if (!xpath) {
      record.status = 'failed'
      console.warn(`[patch-evaluator] operation without <xpath> in ${record.filePath}`)
      return false
    }
    record.xpath = xpath
    return this.docNode.get(xpath) !== null
  }

  /** Nearest ancestor-or-self that is a direct child of the unified <Defs>. */
  private defAncestorOf(node: XmlNode): XmlElement | null {
    let current: XmlNode | null = node
    while (current && !current.isSameNode(this.defsRoot)) {
      const parent: XmlElement | null = current.parent
      if (!parent) return null
      if (parent.isSameNode(this.defsRoot) && current instanceof XmlElement) {
        return current
      }
      current = parent
    }
    return null
  }

  private recordTarget(def: XmlElement, record: PatchOpRecord): void {
    const name = directChildText(def, 'defName') ?? def.attr('Name')?.value
    if (name && !record.targetDefs.includes(name)) record.targetDefs.push(name)
  }

  private markChanged(node: XmlNode, modId: number): void {
    const def = this.defAncestorOf(node)
    if (!def) return
    const ptr = nodePtr(def)
    const mods = this.changedDefs.get(ptr) ?? new Set<number>()
    mods.add(modId)
    this.changedDefs.set(ptr, mods)
  }

  private claimPatchAddedDefs(imported: XmlElement[], record: PatchOpRecord): void {
    const { modId, loadOrder, filePath } = record
    for (const node of imported) {
      if (!node.parent?.isSameNode(this.defsRoot)) continue
      this.nodeSource.set(nodePtr(node), { modId, loadOrder, filePath, patchAdded: true })
      this.markChanged(node, modId)
      this.recordTarget(node, record)
    }
  }

  /** Must run BEFORE target.remove() so freed pointers never stay indexed. */
  private releaseIfTopLevelDef(target: XmlTreeNode): void {
    if (!(target instanceof XmlElement) || !target.parent?.isSameNode(this.defsRoot)) return
    const ptr = nodePtr(target)
    this.nodeSource.delete(ptr)
    this.changedDefs.delete(ptr)
  }

  private requiredValue(opEl: XmlElement, record: PatchOpRecord): XmlElement {
    const value = childElement(opEl, 'value')
    if (!value) {
      record.status = 'failed'
      throw new Error(`operation without <value> in ${record.filePath}`)
    }
    return value
  }

  private async parseXmlDoc(ref: AssetFileRef, expectedRoot: string) {
    let text: string
    try {
      text = await readFile(ref.absPath, 'utf8')
    } catch (error) {
      console.warn(`[patch-evaluator] cannot read ${ref.filePath}: ${error}`)
      return null
    }
    let doc: XmlDocument
    try {
      doc = XmlDocument.fromString(text)
    } catch (error) {
      console.warn(`[patch-evaluator] XML parse failed for ${ref.filePath}: ${error}`)
      return null
    }
    try {
      if (doc.root.name !== expectedRoot) {
        console.warn(
          `[patch-evaluator] unexpected root element in ${ref.filePath}, expected '${expectedRoot}'`,
        )
        doc.dispose()
        return null
      }
      return { doc, xml: text }
    } catch (error) {
      doc.dispose()
      console.warn(`[patch-evaluator] XML parse failed for ${ref.filePath}: ${error}`)
      return null
    }
  }

  // #endregion

  // #region Serialization (pipeline boundary to the JSON layer)

  /** One surviving XML element per entry, in unified document order. */
  *serialize() {
    for (const node of childElements(this.defsRoot)) {
      const ptr = nodePtr(node)
      yield {
        ...this.nodeSource.get(ptr)!,
        xml: node.toString({ format: false }),
        changedBy: [...(this.changedDefs.get(ptr) ?? [])],
      }
    }
  }

  stats(): Record<PatchOpStatus, number> {
    const stats: Record<PatchOpStatus, number> = {
      applied: 0,
      'no-match': 0,
      failed: 0,
      skipped: 0,
      error: 0,
      'unsupported-custom': 0,
      'not-evaluated': 0,
    }
    for (const record of this.opRecords) stats[record.status]++
    return stats
  }

  // #endregion
}

// #region Module-level helpers

function nodePtr(node: XmlNode): number {
  const ptr = (node as unknown as { _nodePtr?: number })._nodePtr
  if (typeof ptr !== 'number' || ptr === 0) {
    throw new Error('libxml2-wasm XmlNode missing valid _nodePtr')
  }
  return ptr
}

/** Drops any matched node whose ancestor is also in `nodes` (avoids UAF on remove). */
function filterOutDescendants<T extends XmlTreeNode>(nodes: T[]): T[] {
  const selected = new Set(nodes.map(nodePtr))
  return nodes.filter(node => {
    let parent: XmlElement | null = node.parent
    while (parent) {
      if (selected.has(nodePtr(parent))) return false
      parent = parent.parent
    }
    return true
  })
}

function childElements(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = []
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement) out.push(child)
  }
  return out
}

function childElement(el: XmlElement, name: string): XmlElement | null {
  for (let child = el.firstChild; child; child = child.next) {
    if (child instanceof XmlElement && child.name === name) return child
  }
  return null
}

function childText(el: XmlElement, name: string): string | null {
  const child = childElement(el, name)
  return child ? child.content : null
}

function directChildText(el: XmlElement, name: string): string | null {
  return childElement(el, name)?.content.trim() ?? null
}

/**
 * Significant children of an element, mirroring RimWorld's
 * XmlReaderSettings { IgnoreWhitespace = true, IgnoreComments = true }.
 */
function meaningfulChildren(el: XmlElement): XmlTreeNode[] {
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

interface NodeSink {
  element(name: string): XmlElement
  text(content: string): XmlText
  cdata(content: string): XmlCData
}

function cloneTreeNode(src: XmlTreeNode, sink: NodeSink): XmlTreeNode | null {
  if (src instanceof XmlElement) return copyElementInto(src, name => sink.element(name))
  if (src instanceof XmlText) return src.content.trim() !== '' ? sink.text(src.content) : null
  if (src instanceof XmlCData) return sink.cdata(src.content)
  return null
}

function copyElementInto(src: XmlElement, create: (name: string) => XmlElement): XmlElement {
  const dst = create(src.name)
  const nsDecls = src.nsDeclarations
  for (const [prefix, uri] of Object.entries(nsDecls)) {
    dst.addNsDeclaration(uri, prefix || undefined)
  }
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

/** All PatchOperation classes the interpreter implements (lowercase). */
const KNOWN_OP_CLASSES = new Set([
  'patchoperationadd',
  'patchoperationinsert',
  'patchoperationreplace',
  'patchoperationremove',
  'patchoperationaddmodextension',
  'patchoperationattributeset',
  'patchoperationattributeadd',
  'patchoperationattributeremove',
  'patchoperationsetname',
  'patchoperationsequence',
  'patchoperationconditional',
  'patchoperationfindmod',
  'patchoperationtest',
])

export function isKnownOpClass(opClass: string): boolean {
  return KNOWN_OP_CLASSES.has(opClass)
}

function normalizeOpClass(classAttr: string | null): string {
  return (classAttr ?? '').toLowerCase()
}

// #endregion
