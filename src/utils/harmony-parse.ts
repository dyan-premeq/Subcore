import { CSHARP_TYPE_NODES, cleanId, unwrapPreproc, type Node } from './csharp-parser'

// Static Harmony-patch extraction from C# CST (mod Source/ and decompiled assemblies).
//
// Extracted patterns:
//  1. Attribute patches: [HarmonyPatch(...)] / [HarmonyLib.HarmonyPatch(...)]
//     on classes and/or methods inside classes (stacked attributes merge;
//     method-level patches inherit enclosing class targetType; runtime-resolved
//     TargetMethod classes record targetType='dynamic').
//  2. harmony.PatchAll() calls -> one '*Assembly*' marker row per file.
//  3. Manual .Patch(original, ...) calls -> static targets passed directly as
//     the original argument or assigned to a variable passed as original.

export interface HarmonyPatchRecord {
  patchClass: string | null
  targetType: string | null
  targetMethod: string | null
  prefix: boolean
  postfix: boolean
  transpiler: boolean
  finalizer: boolean
}

interface PatchFlags {
  prefix: boolean
  postfix: boolean
  transpiler: boolean
  finalizer: boolean
}

interface HarmonyPatchSpec {
  targetType?: string
  methodName?: string
  methodType?: string
}

interface CollectedAttributes {
  harmonyPatches: HarmonyPatchSpec[]
  flags: PatchFlags
}

interface ManualTarget {
  targetType: string
  targetMethod: string | null
}

interface FileScanState {
  patchAllSeen: boolean
}

const PATCH_PARAMETERS = ['original', 'prefix', 'postfix', 'transpiler', 'finalizer'] as const

function blankFlags(): PatchFlags {
  return { prefix: false, postfix: false, transpiler: false, finalizer: false }
}

export function extractHarmonyPatches(root: Node): HarmonyPatchRecord[] {
  const records: HarmonyPatchRecord[] = []
  const state: FileScanState = { patchAllSeen: false }
  walkContainer(root, records, state)
  return records
}

// #region Structural Declaration Walk

function walkContainer(
  container: Node,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  for (const node of unwrapPreproc(container.namedChildren)) {
    if (node.type === 'namespace_declaration') {
      const body = node.childForFieldName('body')
      if (body) walkContainer(body, records, state)
    } else if (CSHARP_TYPE_NODES.has(node.type)) {
      if (node.type !== 'enum_declaration') {
        walkTypeDeclaration(node, records, state)
      }
    } else if (node.type === 'global_statement') {
      scanExecutableBody(node, null, new Map(), records, state)
    }
  }
}

function walkTypeDeclaration(
  typeNode: Node,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  const className = cleanId(typeNode.childForFieldName('name'))
  if (!className) return

  const classSpecs = collectAttributes(typeNode).harmonyPatches
  const classLevelFlags = blankFlags()
  const methodRecords: HarmonyPatchRecord[] = []
  const classVarTargets = new Map<string, ManualTarget[]>()

  const bodyMembers = typeNode.childForFieldName('body')?.namedChildren ?? []
  for (const member of unwrapPreproc(bodyMembers)) {
    if (CSHARP_TYPE_NODES.has(member.type)) {
      if (member.type !== 'enum_declaration') {
        walkTypeDeclaration(member, records, state)
      }
      continue
    }

    if (member.type === 'method_declaration' || member.type === 'constructor_declaration') {
      const memberAttrs = collectAttributes(member)
      const methodName = cleanId(member.childForFieldName('name'))
      const flags: PatchFlags = {
        prefix: memberAttrs.flags.prefix || methodName === 'Prefix',
        postfix: memberAttrs.flags.postfix || methodName === 'Postfix',
        transpiler: memberAttrs.flags.transpiler || methodName === 'Transpiler',
        finalizer: memberAttrs.flags.finalizer || methodName === 'Finalizer',
      }

      if (memberAttrs.harmonyPatches.length > 0) {
        const resolved = mergePatchSpecs(classSpecs, memberAttrs.harmonyPatches)
        upsertPatchRecord(
          methodRecords,
          className,
          resolved.targetType,
          resolved.targetMethod,
          flags,
        )
      } else {
        classLevelFlags.prefix ||= flags.prefix
        classLevelFlags.postfix ||= flags.postfix
        classLevelFlags.transpiler ||= flags.transpiler
        classLevelFlags.finalizer ||= flags.finalizer
      }

      const body = member.childForFieldName('body')
      if (body) scanExecutableBody(body, className, classVarTargets, records, state)
      continue
    }

    if (
      member.type === 'destructor_declaration' ||
      member.type === 'operator_declaration' ||
      member.type === 'conversion_operator_declaration'
    ) {
      const body = member.childForFieldName('body')
      if (body) scanExecutableBody(body, className, classVarTargets, records, state)
      continue
    }

    if (member.type === 'field_declaration') {
      for (const child of member.namedChildren) {
        if (child.type !== 'variable_declaration') continue
        for (const decl of child.namedChildren) {
          if (decl.type !== 'variable_declarator') continue
          const varName = cleanId(decl.childForFieldName('name'))
          const initExpr = getDeclaratorInitializer(decl)
          if (!varName || !initExpr) continue
          const targets = extractManualTargets(initExpr)
          if (targets.length > 0) classVarTargets.set(varName, targets)
        }
      }
      continue
    }

    if (
      member.type === 'property_declaration' ||
      member.type === 'indexer_declaration' ||
      member.type === 'event_declaration'
    ) {
      const value = member.childForFieldName('value')
      if (member.type === 'property_declaration' && value) {
        const propName = cleanId(member.childForFieldName('name'))
        const expr = value.type === 'arrow_expression_clause' ? value.firstNamedChild : value
        if (propName && expr) {
          const targets = extractManualTargets(expr)
          if (targets.length > 0) classVarTargets.set(propName, targets)
        }
      }
      const accessors = member.childForFieldName('accessors')
      if (accessors) {
        scanExecutableBody(accessors, className, classVarTargets, records, state)
      }
      if (value?.type === 'arrow_expression_clause') {
        scanExecutableBody(value, className, classVarTargets, records, state)
      }
    }
  }

  if (classSpecs.length > 0) {
    const hasClassFlags =
      classLevelFlags.prefix ||
      classLevelFlags.postfix ||
      classLevelFlags.transpiler ||
      classLevelFlags.finalizer

    if (methodRecords.length === 0 || hasClassFlags) {
      const resolved = mergePatchSpecs(classSpecs)
      records.push({
        patchClass: className,
        targetType: resolved.targetType,
        targetMethod: resolved.targetMethod,
        ...classLevelFlags,
      })
    }
  }

  for (const rec of methodRecords) {
    records.push(rec)
  }
}

// #endregion

// #region Attribute & Argument Parsing

function collectAttributes(declNode: Node): CollectedAttributes {
  const out: CollectedAttributes = { harmonyPatches: [], flags: blankFlags() }
  const rawAttrLists = declNode.namedChildren.filter(
    (c) => c.type === 'attribute_list' || c.type === 'preproc_if_in_attribute_list',
  )

  for (const attrList of unwrapPreproc(rawAttrLists)) {
    if (attrList.type !== 'attribute_list') continue
    const targetSpec = attrList.namedChildren.find((c) => c.type === 'attribute_target_specifier')
    if (targetSpec) {
      const target = targetSpec.text.replace(/[:\s]/g, '')
      if (target !== 'type' && target !== 'method') continue
    }

    for (const attr of attrList.namedChildren) {
      if (attr.type !== 'attribute') continue
      const lastId = rightmostIdentifier(attr.childForFieldName('name'))
      if (!lastId) continue

      const shortName =
        lastId.length > 9 && lastId.endsWith('Attribute') ? lastId.slice(0, -9) : lastId

      switch (shortName) {
        case 'HarmonyPrefix':
          out.flags.prefix = true
          break
        case 'HarmonyPostfix':
          out.flags.postfix = true
          break
        case 'HarmonyTranspiler':
          out.flags.transpiler = true
          break
        case 'HarmonyFinalizer':
          out.flags.finalizer = true
          break
        case 'HarmonyPatch': {
          const argList = attr.namedChildren.find((c) => c.type === 'attribute_argument_list')
          out.harmonyPatches.push(argList ? parseHarmonyPatchArgs(argList) : {})
          break
        }
      }
    }
  }

  return out
}

function parseHarmonyPatchArgs(argList: Node): HarmonyPatchSpec {
  const spec: HarmonyPatchSpec = {}
  const positional: Node[] = []

  for (const arg of argList.namedChildren) {
    if (arg.type !== 'attribute_argument') continue
    const { name, expr } = argumentParts(arg)
    if (!expr) continue

    if (name) {
      if (name === 'declaringType') {
        const t = extractTypeof(expr)
        if (t) spec.targetType = t
      } else if (name === 'typeName') {
        const s = extractStringOrNameof(expr)
        if (s !== null) spec.targetType = s
      } else if (name === 'methodName') {
        const s = extractStringOrNameof(expr)
        if (s !== null) spec.methodName = s
      } else if (name === 'methodType') {
        const mt = extractMethodType(expr)
        if (mt) spec.methodType = mt
      }
    } else {
      positional.push(expr)
    }
  }

  const arg0 = positional[0]
  if (!arg0) return spec

  const typeof0 = extractTypeof(arg0)
  if (typeof0) {
    spec.targetType = typeof0
    const arg1 = positional[1]
    if (arg1) {
      const s1 = extractStringOrNameof(arg1)
      if (s1 !== null) {
        spec.methodName = s1
        const mt2 = positional[2] ? extractMethodType(positional[2]) : null
        if (mt2) spec.methodType = mt2
      } else {
        const mt1 = extractMethodType(arg1)
        if (mt1) spec.methodType = mt1
      }
    }
    return spec
  }

  const str0 = extractStringOrNameof(arg0)
  if (str0 !== null) {
    const arg1 = positional[1]
    const str1 = arg1 ? extractStringOrNameof(arg1) : null
    if (str1 !== null) {
      spec.targetType = str0
      spec.methodName = str1
      const mt2 = positional[2] ? extractMethodType(positional[2]) : null
      if (mt2) spec.methodType = mt2
    } else {
      spec.methodName = str0
      const mt1 = arg1 ? extractMethodType(arg1) : null
      if (mt1) spec.methodType = mt1
    }
    return spec
  }

  const mt0 = extractMethodType(arg0)
  if (mt0) spec.methodType = mt0

  return spec
}

function mergePatchSpecs(
  classSpecs: HarmonyPatchSpec[],
  methodSpecs?: HarmonyPatchSpec[],
): { targetType: string; targetMethod: string | null } {
  let targetType: string | null = null
  let methodName: string | null = null
  let methodType: string | null = null

  for (const spec of classSpecs) {
    if (spec.targetType) targetType = spec.targetType
    if (spec.methodName) methodName = spec.methodName
    if (spec.methodType) methodType = spec.methodType
  }

  const classHadMethodName = methodName !== null

  if (methodSpecs) {
    for (const spec of methodSpecs) {
      if (spec.targetType) targetType = spec.targetType
      if (spec.methodName) {
        if (classHadMethodName) methodType = null
        methodName = spec.methodName
      }
      if (spec.methodType) methodType = spec.methodType
    }
  }

  let targetMethod = methodName
  if (methodType === 'Getter' && targetMethod) {
    targetMethod = prefixAccessor(targetMethod, 'get_')
  } else if (methodType === 'Setter' && targetMethod) {
    targetMethod = prefixAccessor(targetMethod, 'set_')
  } else if (methodType === 'Constructor' && !targetMethod) {
    targetMethod = '.ctor'
  } else if (methodType === 'StaticConstructor' && !targetMethod) {
    targetMethod = '.cctor'
  }

  return {
    targetType: targetType ?? 'dynamic',
    targetMethod,
  }
}

// #endregion

// #region Expression Extractors

function unwrapParens(node: Node | null): Node | null {
  let cur = node
  while (cur && cur.type === 'parenthesized_expression') {
    cur = cur.firstNamedChild
  }
  return cur
}

function rightmostIdentifier(node: Node | null): string | null {
  const cur = unwrapParens(node)
  if (!cur) return null
  if (cur.type === 'identifier') return cleanId(cur)
  if (cur.type === 'generic_name') {
    return cleanId(cur.namedChildren.find((c) => c.type === 'identifier') ?? null)
  }
  if (
    cur.type === 'qualified_name' ||
    cur.type === 'alias_qualified_name' ||
    cur.type === 'member_access_expression'
  ) {
    return rightmostIdentifier(cur.childForFieldName('name'))
  }
  return null
}

function formatTypeName(node: Node | null): string | null {
  if (!node) return null
  switch (node.type) {
    case 'identifier':
      return cleanId(node)
    case 'predefined_type':
      return node.text
    case 'generic_name':
      return cleanId(node.namedChildren.find((c) => c.type === 'identifier') ?? null)
    case 'alias_qualified_name':
      return formatTypeName(node.childForFieldName('name'))
    case 'qualified_name': {
      const q = formatTypeName(node.childForFieldName('qualifier'))
      const n = formatTypeName(node.childForFieldName('name'))
      return q && n ? `${q}.${n}` : (n ?? q)
    }
    case 'array_type':
    case 'nullable_type':
    case 'pointer_type':
    case 'ref_type':
    case 'scoped_type':
      return formatTypeName(node.childForFieldName('type'))
    default:
      return null
  }
}

function extractTypeof(node: Node | null): string | null {
  const expr = unwrapParens(node)
  if (!expr || expr.type !== 'typeof_expression') return null
  const formatted = formatTypeName(expr.childForFieldName('type'))
  return formatted && formatted.length > 0 ? formatted : null
}

function decodeEscape(text: string): string {
  if (!text.startsWith('\\')) return text
  switch (text[1]) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case '0':
      return '\0'
    default:
      return text.slice(1)
  }
}

function extractStringOrNameof(node: Node | null): string | null {
  const expr = unwrapParens(node)
  if (!expr) return null

  if (expr.type === 'binary_expression') {
    if (expr.childForFieldName('operator')?.text !== '+') return null
    const left = extractStringOrNameof(expr.childForFieldName('left'))
    if (left === null) return null
    const right = extractStringOrNameof(expr.childForFieldName('right'))
    return right === null ? null : left + right
  }

  if (expr.type === 'string_literal') {
    let out = ''
    for (const child of expr.namedChildren) {
      if (child.type === 'string_literal_content') out += child.text
      else if (child.type === 'escape_sequence') out += decodeEscape(child.text)
    }
    return out
  }

  if (expr.type === 'verbatim_string_literal') {
    return expr.text.slice(2, expr.text.lastIndexOf('"')).replaceAll('""', '"')
  }

  if (expr.type === 'raw_string_literal') {
    return expr.namedChildren.find((c) => c.type === 'raw_string_content')?.text ?? ''
  }

  if (expr.type === 'interpolated_string_expression') {
    if (expr.namedChildren.some((c) => c.type === 'interpolation')) return null
    const isVerbatim = expr.namedChildren.some(
      (c) => c.type === 'interpolation_start' && c.text.includes('@'),
    )
    let out = ''
    for (const child of expr.namedChildren) {
      if (child.type === 'string_content') {
        out += isVerbatim ? child.text.replaceAll('""', '"') : child.text
      } else if (child.type === 'escape_sequence') {
        out += decodeEscape(child.text)
      }
    }
    return out
  }

  if (expr.type === 'invocation_expression' && expr.childForFieldName('function')?.text === 'nameof') {
    const firstArg = expr
      .childForFieldName('arguments')
      ?.namedChildren.find((c) => c.type === 'argument')
    return firstArg ? rightmostIdentifier(argumentParts(firstArg).expr) : null
  }

  return null
}

function extractMethodType(node: Node | null): string | null {
  const expr = unwrapParens(node)
  if (!expr) return null
  if (expr.type === 'member_access_expression') {
    if (rightmostIdentifier(expr.childForFieldName('expression')) === 'MethodType') {
      return cleanId(expr.childForFieldName('name'))
    }
  }
  for (const child of expr.namedChildren) {
    const found = extractMethodType(child)
    if (found) return found
  }
  return null
}

function argumentParts(arg: Node): { name: string | null; expr: Node | null } {
  const nameNode = arg.childForFieldName('name')
  const expr = nameNode
    ? (arg.namedChildren.find((c) => c.id !== nameNode.id) ?? null)
    : arg.firstNamedChild
  return { name: cleanId(nameNode), expr }
}

function getDeclaratorInitializer(decl: Node): Node | null {
  const nameId = decl.childForFieldName('name')?.id
  for (const child of decl.namedChildren) {
    if (child.id === nameId) continue
    if (child.type === 'bracketed_argument_list' || child.type === 'tuple_pattern') continue
    return child
  }
  return null
}

// #endregion

// #region Manual .Patch & .PatchAll Extraction

function scanExecutableBody(
  rootNode: Node,
  currentClass: string | null,
  classVarTargets: Map<string, ManualTarget[]>,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  const localTargets = new Map<string, ManualTarget[]>()
  const consumedVars = new Set<string>()

  const visit = (node: Node): void => {
    if (node.type === 'foreach_statement') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      const body = node.childForFieldName('body')
      if (left?.type === 'identifier' && right) {
        const varName = cleanId(left)
        if (varName) {
          bindLocalTargets(localTargets, consumedVars, varName, extractManualTargets(right))
        }
      }
      if (right) visit(right)
      if (body) visit(body)
      return
    }

    if (node.type === 'variable_declarator') {
      const varName = cleanId(node.childForFieldName('name'))
      const initExpr = getDeclaratorInitializer(node)
      if (varName && initExpr) {
        bindLocalTargets(localTargets, consumedVars, varName, extractManualTargets(initExpr))
      }
      if (initExpr) visit(initExpr)
      return
    }

    if (node.type === 'assignment_expression' && node.childForFieldName('operator')?.text === '=') {
      const left = node.childForFieldName('left')
      const right = node.childForFieldName('right')
      const varName =
        left?.type === 'identifier'
          ? cleanId(left)
          : left?.type === 'member_access_expression'
            ? cleanId(left.childForFieldName('name'))
            : null
      if (varName && right) {
        bindLocalTargets(localTargets, consumedVars, varName, extractManualTargets(right))
      }
      if (left) visit(left)
      if (right) visit(right)
      return
    }

    if (node.type === 'invocation_expression') {
      const fn = node.childForFieldName('function')
      const argList = node.childForFieldName('arguments')
      if (fn?.type === 'member_access_expression') {
        const receiver = fn.childForFieldName('expression')
        if (receiver) visit(receiver)

        const callName = cleanId(fn.childForFieldName('name'))
        if (callName === 'PatchAll' && !state.patchAllSeen) {
          records.push({
            patchClass: currentClass,
            targetType: '*Assembly*',
            targetMethod: null,
            ...blankFlags(),
          })
          state.patchAllSeen = true
        } else if (callName === 'Patch' && argList) {
          const args = argList.namedChildren.filter((c) => c.type === 'argument')
          const originalExpr = selectOriginalPatchArg(args)
          if (originalExpr) {
            const flags = manualPatchFlags(args)
            let targets = extractManualTargets(originalExpr)
            if (targets.length === 0) {
              const refVar = extractReferencedVarName(originalExpr)
              if (refVar) {
                targets = localTargets.get(refVar) ?? classVarTargets.get(refVar) ?? []
                if (localTargets.has(refVar)) consumedVars.add(refVar)
              }
            }
            for (const target of targets.length
              ? targets
              : [{ targetType: 'dynamic', targetMethod: null }]) {
              upsertPatchRecord(records, currentClass, target.targetType, target.targetMethod, flags)
            }
          }
        }

        if (argList) visit(argList)
        return
      }
    }

    for (const child of node.namedChildren) {
      visit(child)
    }
  }

  visit(rootNode)
}

function bindLocalTargets(
  localTargets: Map<string, ManualTarget[]>,
  consumedVars: Set<string>,
  varName: string,
  targets: ManualTarget[],
): void {
  if (targets.length === 0) {
    if (consumedVars.has(varName)) {
      localTargets.delete(varName)
      consumedVars.delete(varName)
    }
    return
  }

  if (consumedVars.has(varName) || !localTargets.has(varName)) {
    localTargets.set(varName, [...targets])
    consumedVars.delete(varName)
  } else {
    localTargets.get(varName)!.push(...targets)
  }
}

function selectOriginalPatchArg(args: Node[]): Node | null {
  for (const arg of args) {
    const { name, expr } = argumentParts(arg)
    if (name === 'original') return expr
  }
  const first = args[0]
  if (!first) return null
  const { name, expr } = argumentParts(first)
  return name ? null : expr
}

function manualPatchFlags(args: Node[]): PatchFlags {
  const flags = blankFlags()
  for (const [i, arg] of args.entries()) {
    const { name, expr } = argumentParts(arg)
    const paramName = name ?? PATCH_PARAMETERS[i]
    if (
      paramName !== 'prefix' &&
      paramName !== 'postfix' &&
      paramName !== 'transpiler' &&
      paramName !== 'finalizer'
    ) {
      continue
    }
    const unwrapped = unwrapParens(expr)
    flags[paramName] = unwrapped !== null && unwrapped.type !== 'null_literal'
  }
  return flags
}

function extractReferencedVarName(node: Node | null): string | null {
  let cur = node
  while (cur) {
    if (cur.type === 'parenthesized_expression') cur = cur.firstNamedChild
    else if (cur.type === 'cast_expression') cur = cur.childForFieldName('value')
    else break
  }
  if (!cur) return null
  if (cur.type === 'identifier') return cleanId(cur)
  if (cur.type === 'member_access_expression') return cleanId(cur.childForFieldName('name'))
  return null
}

function getCallArgs(inv: Node): Node[] {
  const argList = inv.childForFieldName('arguments')
  if (!argList) return []
  const args: Node[] = []
  for (const child of argList.namedChildren) {
    if (child.type !== 'argument') continue
    const { expr } = argumentParts(child)
    if (expr) args.push(expr)
  }
  return args
}

function parseAccessToolsInvocation(inv: Node): { helper: string; args: Node[] } | null {
  const fn = inv.childForFieldName('function')
  if (fn?.type !== 'member_access_expression') return null
  if (rightmostIdentifier(fn.childForFieldName('expression')) !== 'AccessTools') return null
  const helper = cleanId(fn.childForFieldName('name'))
  return helper ? { helper, args: getCallArgs(inv) } : null
}

function extractManualTargets(node: Node): ManualTarget[] {
  if (node.type === 'invocation_expression') {
    const fn = node.childForFieldName('function')
    if (fn?.type === 'member_access_expression') {
      const callName = cleanId(fn.childForFieldName('name'))
      const receiver = unwrapParens(fn.childForFieldName('expression'))

      if (
        (callName === 'GetGetMethod' ||
          callName === 'GetMethod' ||
          callName === 'GetSetMethod' ||
          callName === 'SetMethod') &&
        receiver?.type === 'invocation_expression'
      ) {
        const inner = parseAccessToolsInvocation(receiver)
        if (inner && (inner.helper === 'Property' || inner.helper === 'DeclaredProperty')) {
          const target = parseAccessToolsCall(inner.helper, inner.args, callName)
          if (target) return [target]
        }
      }

      const typeName = extractTypeof(receiver)
      if (typeName) {
        const args = getCallArgs(node)
        if (callName === 'GetMethod' && args[0]) {
          const m = extractStringOrNameof(args[0])
          if (m) return [{ targetType: typeName, targetMethod: m }]
        } else if (callName === 'GetConstructor') {
          return [{ targetType: typeName, targetMethod: '.ctor' }]
        }
      }
    }

    const atCall = parseAccessToolsInvocation(node)
    if (atCall) {
      const target = parseAccessToolsCall(atCall.helper, atCall.args)
      if (target) return [target]
    }
  }

  const results: ManualTarget[] = []
  for (const child of node.namedChildren) {
    results.push(...extractManualTargets(child))
  }
  return results
}

function prefixAccessor(name: string, prefix: 'get_' | 'set_'): string {
  return name.startsWith(prefix) ? name : `${prefix}${name}`
}

function parseColonPair(raw: string): ManualTarget | null {
  const colon = raw.lastIndexOf(':')
  if (colon <= 0 || colon >= raw.length - 1) return null
  return {
    targetType: raw.slice(0, colon).trim(),
    targetMethod: raw.slice(colon + 1).trim(),
  }
}

function resolveTypeAndMember(args: Node[], allowColon: boolean): ManualTarget | null {
  const arg0 = args[0]
  if (!arg0) return null
  const typeName = extractTypeof(arg0)
  if (typeName && args[1]) {
    const member = extractStringOrNameof(args[1])
    if (member) return { targetType: typeName, targetMethod: member }
  }
  if (!allowColon) return null
  const str0 = extractStringOrNameof(arg0)
  return str0 ? parseColonPair(str0) : null
}

function parseAccessToolsCall(
  helper: string,
  args: Node[],
  accessorMethod?: string,
): ManualTarget | null {
  if (helper === 'Method' || helper === 'DeclaredMethod') {
    return resolveTypeAndMember(args, true)
  }
  if (helper === 'PropertyGetter' || helper === 'DeclaredPropertyGetter') {
    const target = resolveTypeAndMember(args, true)
    if (target?.targetMethod) target.targetMethod = prefixAccessor(target.targetMethod, 'get_')
    return target
  }
  if (helper === 'PropertySetter' || helper === 'DeclaredPropertySetter') {
    const target = resolveTypeAndMember(args, true)
    if (target?.targetMethod) target.targetMethod = prefixAccessor(target.targetMethod, 'set_')
    return target
  }
  if (helper === 'Property' || helper === 'DeclaredProperty') {
    const target = resolveTypeAndMember(args, false)
    if (!target?.targetMethod) return target
    if (accessorMethod === 'GetGetMethod' || accessorMethod === 'GetMethod') {
      target.targetMethod = prefixAccessor(target.targetMethod, 'get_')
    } else if (accessorMethod === 'GetSetMethod' || accessorMethod === 'SetMethod') {
      target.targetMethod = prefixAccessor(target.targetMethod, 'set_')
    }
    return target
  }
  if (helper === 'Constructor' || helper === 'DeclaredConstructor') {
    const typeName = extractTypeof(args[0] ?? null)
    return typeName ? { targetType: typeName, targetMethod: '.ctor' } : null
  }
  if (helper === 'StaticConstructor' || helper === 'DeclaredStaticConstructor') {
    const typeName = extractTypeof(args[0] ?? null)
    return typeName ? { targetType: typeName, targetMethod: '.cctor' } : null
  }
  return null
}

function upsertPatchRecord(
  records: HarmonyPatchRecord[],
  patchClass: string | null,
  targetType: string,
  targetMethod: string | null,
  flags: PatchFlags,
): void {
  const existing = records.find(
    (r) =>
      r.patchClass === patchClass &&
      r.targetType === targetType &&
      r.targetMethod === targetMethod,
  )
  if (existing) {
    existing.prefix ||= flags.prefix
    existing.postfix ||= flags.postfix
    existing.transpiler ||= flags.transpiler
    existing.finalizer ||= flags.finalizer
    return
  }
  records.push({
    patchClass,
    targetType,
    targetMethod,
    ...flags,
  })
}

// #endregion
