// Static Harmony-patch extraction from C# source text (mod Source/ and
// decompiled assemblies) using a comment- & string-aware C# lexical scanner.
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

interface Token {
  kind: 'id' | 'str' | 'atom' | 'punct'
  value: string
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
  hasUnresolvedManualPatch: boolean
  nonTranspilerTargets: { patchClass: string | null; target: ManualTarget }[]
}

const TYPE_KEYWORDS = new Set(['class', 'struct', 'interface', 'enum', 'record'])

const TWO_CHAR_PUNCT = new Set([
  '=>',
  '::',
  '==',
  '!=',
  '<=',
  '>=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '??',
])

function blankFlags(): PatchFlags {
  return { prefix: false, postfix: false, transpiler: false, finalizer: false }
}

function blankRecord(): HarmonyPatchRecord {
  return {
    patchClass: null,
    targetType: null,
    targetMethod: null,
    prefix: false,
    postfix: false,
    transpiler: false,
    finalizer: false,
  }
}

export function extractHarmonyPatches(content: string): HarmonyPatchRecord[] {
  const tokens = tokenizeCsharp(content)
  const records: HarmonyPatchRecord[] = []
  const state: FileScanState = {
    patchAllSeen: false,
    hasUnresolvedManualPatch: false,
    nonTranspilerTargets: [],
  }
  scanNamespaceOrFile(tokens, 0, tokens.length, records, state)
  if (state.hasUnresolvedManualPatch) {
    for (const { patchClass, target } of state.nonTranspilerTargets) {
      pushUniqueManualRecord(records, patchClass, target)
    }
  }
  return records
}

// #region C# Lexical Scanner

function isIdStart(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code > 127
  )
}

function isIdPart(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code > 127
  )
}

function isDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function unescapeChar(ch: string): string {
  switch (ch) {
    case 'n':
      return '\n'
    case 'r':
      return '\r'
    case 't':
      return '\t'
    case '0':
      return '\0'
    default:
      return ch
  }
}

function skipCharLiteral(source: string, start: number): number {
  const n = source.length
  let i = start + 1
  while (i < n && source[i] !== '\n' && source[i] !== '\r') {
    if (source[i] === '\\') {
      i += i + 1 < n && source[i + 1] !== '\n' && source[i + 1] !== '\r' ? 2 : 1
    } else if (source[i] === "'") {
      return i + 1
    } else {
      i++
    }
  }
  return i
}

function scanStringLiteral(
  source: string,
  prefixStart: number,
): { next: number; token: Token } | null {
  const n = source.length
  let j = prefixStart
  let dollars = 0
  let verbatim = false

  while (j < n && (source[j] === '$' || source[j] === '@')) {
    if (source[j] === '$') dollars++
    else verbatim = true
    j++
  }

  if (source[j] !== '"') return null

  let quoteCount = 0
  while (j + quoteCount < n && source[j + quoteCount] === '"') {
    quoteCount++
  }

  // C# 11+ raw string literal: """...""" or $"""...""" (never verbatim @"")
  if (!verbatim && quoteCount >= 3) {
    let k = j + quoteCount
    let hasHole = false
    let value = ''

    while (k < n) {
      if (source[k] === '"') {
        let run = 0
        while (k + run < n && source[k + run] === '"') run++
        if (run >= quoteCount) {
          return {
            next: k + quoteCount,
            token: hasHole
              ? { kind: 'atom', value: '' }
              : { kind: 'str', value },
          }
        }
        value += source.slice(k, k + run)
        k += run
        continue
      }

      if (dollars > 0 && source[k] === '{') {
        let braces = 0
        while (k + braces < n && source[k + braces] === '{') braces++
        if (braces >= dollars) {
          const literalBraces = braces - dollars
          if (literalBraces > 0) value += '{'.repeat(literalBraces)
          hasHole = true
          k = skipInterpolationHole(source, k + braces, dollars)
          continue
        }
        value += '{'.repeat(braces)
        k += braces
        continue
      }

      value += source[k++]
    }

    return {
      next: n,
      token: hasHole ? { kind: 'atom', value: '' } : { kind: 'str', value },
    }
  }

  // Verbatim string: @"..." / $@"..." / @$"..."
  if (verbatim) {
    let k = j + 1
    let value = ''
    let hasHole = false

    while (k < n) {
      if (source[k] === '"') {
        if (source[k + 1] === '"') {
          value += '"'
          k += 2
          continue
        }
        k++
        break
      }
      if (dollars > 0 && source[k] === '{') {
        if (source[k + 1] === '{') {
          value += '{'
          k += 2
          continue
        }
        hasHole = true
        k = skipInterpolationHole(source, k + 1, 1)
        continue
      }
      if (dollars > 0 && source[k] === '}' && source[k + 1] === '}') {
        value += '}'
        k += 2
        continue
      }
      value += source[k++]
    }

    return {
      next: k,
      token: hasHole ? { kind: 'atom', value: '' } : { kind: 'str', value },
    }
  }

  // Regular / interpolated string: "..." / $"..."
  let k = j + 1
  let value = ''
  let hasHole = false

  while (k < n && source[k] !== '\n' && source[k] !== '\r') {
    if (source[k] === '\\') {
      const next = source[k + 1]
      if (next === undefined || next === '\n' || next === '\r') {
        k++
        break
      }
      value += unescapeChar(next)
      k += 2
      continue
    }
    if (source[k] === '"') {
      k++
      break
    }
    if (dollars > 0 && source[k] === '{') {
      if (source[k + 1] === '{') {
        value += '{'
        k += 2
        continue
      }
      hasHole = true
      k = skipInterpolationHole(source, k + 1, 1)
      continue
    }
    if (dollars > 0 && source[k] === '}' && source[k + 1] === '}') {
      value += '}'
      k += 2
      continue
    }
    value += source[k++]
  }

  return {
    next: k,
    token: hasHole ? { kind: 'atom', value: '' } : { kind: 'str', value },
  }
}

function skipInterpolationHole(
  source: string,
  start: number,
  closingBraces: number,
): number {
  const n = source.length
  let i = start
  let depth = 0

  while (i < n) {
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++
      if (i < n) i += 2
      continue
    }
    if (ch === "'") {
      i = skipCharLiteral(source, i)
      continue
    }
    if (ch === '"' || ch === '$' || ch === '@') {
      const str = scanStringLiteral(source, i)
      if (str) {
        i = str.next
        continue
      }
    }
    if (ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === '}') {
      if (depth === 0) {
        if (closingBraces === 1) return i + 1
        let run = 0
        while (i + run < n && source[i + run] === '}') run++
        if (run >= closingBraces) return i + closingBraces
        i += run
        continue
      }
      depth--
      i++
      continue
    }
    i++
  }

  return i
}

function tokenizeCsharp(source: string): Token[] {
  const tokens: Token[] = []
  const n = source.length
  let i = 0
  let lineStart = true

  while (i < n) {
    const ch = source[i]!

    if (ch === ' ' || ch === '\t' || ch === '\ufeff') {
      i++
      continue
    }
    if (ch === '\n' || ch === '\r') {
      lineStart = true
      i++
      continue
    }
    if (lineStart && ch === '#') {
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i < n) {
        if (source[i] === '\n' || source[i] === '\r') lineStart = true
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2
          break
        }
        i++
      }
      continue
    }

    lineStart = false

    if (ch === "'") {
      i = skipCharLiteral(source, i)
      tokens.push({ kind: 'atom', value: '' })
      continue
    }

    if (ch === '"' || ch === '$' || ch === '@') {
      const str = scanStringLiteral(source, i)
      if (str) {
        tokens.push(str.token)
        i = str.next
        continue
      }
    }

    if (isIdStart(ch) || (ch === '@' && isIdStart(source[i + 1]))) {
      const start = ch === '@' ? i + 1 : i
      let k = start + 1
      while (k < n && isIdPart(source[k])) k++
      tokens.push({ kind: 'id', value: source.slice(start, k) })
      i = k
      continue
    }

    if (isDigit(ch)) {
      let k = i + 1
      while (k < n && isIdPart(source[k])) k++
      if (source[k] === '.' && isDigit(source[k + 1])) {
        k += 2
        while (k < n && isIdPart(source[k])) k++
      }
      tokens.push({ kind: 'atom', value: '' })
      i = k
      continue
    }

    const two = source.slice(i, i + 2)
    if (TWO_CHAR_PUNCT.has(two)) {
      tokens.push({ kind: 'punct', value: two })
      i += 2
      continue
    }

    tokens.push({ kind: 'punct', value: ch })
    i++
  }

  return tokens
}

// #endregion

// #region Token Navigation Helpers

function findMatchingToken(
  tokens: Token[],
  openIdx: number,
  end: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0
  for (let i = openIdx; i < end; i++) {
    const val = tokens[i]!.value
    if (val === openChar) depth++
    else if (val === closeChar) {
      depth--
      if (depth === 0) return i
    }
  }
  return end - 1
}

function splitTopLevelCommas(
  tokens: Token[],
  start: number,
  end: number,
): Token[][] {
  const parts: Token[][] = []
  let paren = 0
  let bracket = 0
  let brace = 0
  let segStart = start

  for (let i = start; i < end; i++) {
    const val = tokens[i]!.value
    if (val === '(') paren++
    else if (val === ')') paren = Math.max(0, paren - 1)
    else if (val === '[') bracket++
    else if (val === ']') bracket = Math.max(0, bracket - 1)
    else if (val === '{') brace++
    else if (val === '}') brace = Math.max(0, brace - 1)
    else if (val === ',' && paren === 0 && bracket === 0 && brace === 0) {
      if (i > segStart) parts.push(tokens.slice(segStart, i))
      segStart = i + 1
    }
  }

  if (end > segStart) parts.push(tokens.slice(segStart, end))
  return parts
}

function scanToTopLevelSemicolon(
  tokens: Token[],
  start: number,
  end: number,
): number {
  let paren = 0
  let bracket = 0
  let brace = 0
  for (let i = start; i < end; i++) {
    const val = tokens[i]!.value
    if (val === '(') paren++
    else if (val === ')') paren = Math.max(0, paren - 1)
    else if (val === '[') bracket++
    else if (val === ']') bracket = Math.max(0, bracket - 1)
    else if (val === '{') brace++
    else if (val === '}') brace = Math.max(0, brace - 1)
    else if (val === ';' && paren === 0 && bracket === 0 && brace === 0) {
      return i
    }
  }
  return end - 1
}

// #endregion

// #region Attribute & Argument Parsing

function collectAttributes(
  tokens: Token[],
  start: number,
  end: number,
): { nextIdx: number; attrs: CollectedAttributes } {
  const attrs: CollectedAttributes = {
    harmonyPatches: [],
    flags: blankFlags(),
  }
  let idx = start

  while (idx < end && tokens[idx]!.value === '[') {
    const closeIdx = findMatchingToken(tokens, idx, end, '[', ']')
    parseAttributeSection(tokens, idx + 1, closeIdx, attrs)
    idx = closeIdx + 1
  }

  return { nextIdx: idx, attrs }
}

function parseAttributeSection(
  tokens: Token[],
  start: number,
  end: number,
  out: CollectedAttributes,
): void {
  let innerStart = start

  // Check attribute target specifier: [assembly: ...], [method: ...], etc.
  // Note: [global::HarmonyLib.HarmonyPatch] uses '::', not ':'.
  if (
    innerStart + 1 < end &&
    tokens[innerStart]!.kind === 'id' &&
    tokens[innerStart + 1]!.value === ':'
  ) {
    const target = tokens[innerStart]!.value
    if (target !== 'type' && target !== 'method') return
    innerStart += 2
  }

  const items = splitTopLevelCommas(tokens, innerStart, end)
  for (const item of items) {
    let k = 0
    if (item[0]?.kind === 'id' && item[0].value === 'global' && item[1]?.value === '::') {
      k = 2
    }

    let lastId: string | null = null
    while (k < item.length && item[k]!.kind === 'id') {
      lastId = item[k]!.value
      k++
      if (item[k]?.value === '.') k++
      else break
    }
    if (!lastId) continue

    const shortName =
      lastId.length > 9 && lastId.endsWith('Attribute')
        ? lastId.slice(0, -9)
        : lastId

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
        if (item[k]?.value === '(') {
          const closeParen = findMatchingToken(item, k, item.length, '(', ')')
          out.harmonyPatches.push(parseHarmonyPatchArgs(item, k + 1, closeParen))
        } else {
          out.harmonyPatches.push({})
        }
        break
      }
    }
  }
}

function parseHarmonyPatchArgs(
  tokens: Token[],
  start: number,
  end: number,
): HarmonyPatchSpec {
  const args = splitTopLevelCommas(tokens, start, end)
  const spec: HarmonyPatchSpec = {}
  const positional: Token[][] = []

  for (const arg of args) {
    if (
      arg.length >= 3 &&
      arg[0]!.kind === 'id' &&
      (arg[1]!.value === ':' || arg[1]!.value === '=')
    ) {
      const name = arg[0]!.value
      const rhs = arg.slice(2)
      if (name === 'declaringType') {
        const t = extractTypeof(rhs)
        if (t) spec.targetType = t
      } else if (name === 'typeName') {
        const s = extractStringOrNameof(rhs)
        if (s !== null) spec.targetType = s
      } else if (name === 'methodName') {
        const s = extractStringOrNameof(rhs)
        if (s !== null) spec.methodName = s
      } else if (name === 'methodType') {
        const mt = extractMethodType(rhs)
        if (mt) spec.methodType = mt
      }
    } else {
      positional.push(arg)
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
      // [HarmonyPatch("TypeName", "MethodName", ...)]
      spec.targetType = str0
      spec.methodName = str1
      const mt2 = positional[2] ? extractMethodType(positional[2]) : null
      if (mt2) spec.methodType = mt2
    } else {
      // [HarmonyPatch("MethodName", ...)]
      spec.methodName = str0
      const mt1 = arg1 ? extractMethodType(arg1) : null
      if (mt1) spec.methodType = mt1
    }
    return spec
  }

  const mt0 = extractMethodType(arg0)
  if (mt0) {
    spec.methodType = mt0
  }

  return spec
}

function extractTypeof(tokens: Token[]): string | null {
  if (
    tokens[0]?.kind !== 'id' ||
    tokens[0].value !== 'typeof' ||
    tokens[1]?.value !== '('
  ) {
    return null
  }
  const closeIdx = findMatchingToken(tokens, 1, tokens.length, '(', ')')
  let k = 2
  if (
    tokens[k]?.kind === 'id' &&
    tokens[k]!.value === 'global' &&
    tokens[k + 1]?.value === '::'
  ) {
    k += 2
  }

  const parts: string[] = []
  let angleDepth = 0
  let bracketDepth = 0

  for (; k < closeIdx; k++) {
    const tok = tokens[k]!
    if (tok.value === '<') angleDepth++
    else if (tok.value === '>') angleDepth = Math.max(0, angleDepth - 1)
    else if (tok.value === '[') bracketDepth++
    else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    else if (angleDepth === 0 && bracketDepth === 0) {
      if (tok.kind === 'id' || tok.value === '.') {
        parts.push(tok.value)
      }
    }
  }

  const result = parts.join('')
  return result.length > 0 ? result : null
}

function extractStringOrNameof(tokens: Token[]): string | null {
  if (tokens.length === 0) return null

  if (tokens[0]!.kind === 'str') {
    let combined = tokens[0]!.value
    for (let i = 1; i < tokens.length; i += 2) {
      if (tokens[i]?.value !== '+' || tokens[i + 1]?.kind !== 'str') return null
      combined += tokens[i + 1]!.value
    }
    return combined
  }

  if (
    tokens[0]!.kind === 'id' &&
    tokens[0]!.value === 'nameof' &&
    tokens[1]?.value === '('
  ) {
    const closeIdx = findMatchingToken(tokens, 1, tokens.length, '(', ')')
    let lastId: string | null = null
    let angleDepth = 0
    for (let i = 2; i < closeIdx; i++) {
      const tok = tokens[i]!
      if (tok.value === '<') angleDepth++
      else if (tok.value === '>') angleDepth = Math.max(0, angleDepth - 1)
      else if (angleDepth === 0 && tok.kind === 'id') lastId = tok.value
    }
    return lastId
  }

  return null
}

function extractMethodType(tokens: Token[]): string | null {
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (
      tokens[i]!.kind === 'id' &&
      tokens[i]!.value === 'MethodType' &&
      tokens[i + 1]!.value === '.' &&
      tokens[i + 2]!.kind === 'id'
    ) {
      return tokens[i + 2]!.value
    }
  }
  return null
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
    if (!targetMethod.startsWith('get_')) targetMethod = `get_${targetMethod}`
  } else if (methodType === 'Setter' && targetMethod) {
    if (!targetMethod.startsWith('set_')) targetMethod = `set_${targetMethod}`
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

// #region Structural Declaration Walk

function findTypeHeader(
  tokens: Token[],
  start: number,
  end: number,
): { kind: string; name: string } | null {
  for (let i = start; i < end; i++) {
    const tok = tokens[i]!
    if (tok.kind === 'id' && tok.value === 'delegate') return null
    if (
      tok.kind === 'id' &&
      TYPE_KEYWORDS.has(tok.value) &&
      tokens[i - 1]?.value !== ':'
    ) {
      let kind = tok.value
      let nameIdx = i + 1
      if (
        kind === 'record' &&
        tokens[nameIdx]?.kind === 'id' &&
        (tokens[nameIdx]!.value === 'class' || tokens[nameIdx]!.value === 'struct')
      ) {
        nameIdx++
      }
      if (nameIdx < end && tokens[nameIdx]!.kind === 'id') {
        return { kind, name: tokens[nameIdx]!.value }
      }
    }
  }
  return null
}

function scanDeclarationStop(
  tokens: Token[],
  start: number,
  end: number,
): number {
  let paren = 0
  let bracket = 0
  for (let i = start; i < end; i++) {
    const val = tokens[i]!.value
    if (val === '(') paren++
    else if (val === ')') paren = Math.max(0, paren - 1)
    else if (val === '[') bracket++
    else if (val === ']') bracket = Math.max(0, bracket - 1)
    else if (
      paren === 0 &&
      bracket === 0 &&
      (val === '{' || val === ';' || val === '=>' || val === '=')
    ) {
      return i
    }
  }
  return end
}

function scanNamespaceOrFile(
  tokens: Token[],
  start: number,
  end: number,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  let idx = start

  while (idx < end) {
    if (tokens[idx]!.value === ';') {
      idx++
      continue
    }

    const { nextIdx, attrs } = collectAttributes(tokens, idx, end)
    idx = nextIdx
    if (idx >= end) break

    const stopIdx = scanDeclarationStop(tokens, idx, end)
    const stopVal = tokens[stopIdx]?.value

    // Namespace declaration (block or file-scoped)
    if (tokens[idx]!.kind === 'id' && tokens[idx]!.value === 'namespace') {
      if (stopVal === '{') {
        const closeBrace = findMatchingToken(tokens, stopIdx, end, '{', '}')
        scanNamespaceOrFile(tokens, stopIdx + 1, closeBrace, records, state)
        idx = closeBrace + 1
      } else {
        idx = stopIdx + 1
      }
      continue
    }

    const typeInfo = findTypeHeader(tokens, idx, stopIdx)
    if (typeInfo) {
      if (stopVal === '{') {
        const closeBrace = findMatchingToken(tokens, stopIdx, end, '{', '}')
        walkTypeDeclaration(
          tokens,
          stopIdx + 1,
          closeBrace,
          typeInfo.kind,
          typeInfo.name,
          attrs,
          records,
          state,
        )
        idx = closeBrace + 1
      } else {
        walkTypeDeclaration(
          tokens,
          stopIdx,
          stopIdx,
          typeInfo.kind,
          typeInfo.name,
          attrs,
          records,
          state,
        )
        idx = stopIdx + 1
      }
      continue
    }

    if (stopVal === '{') {
      const closeBrace = findMatchingToken(tokens, stopIdx, end, '{', '}')
      idx = closeBrace + 1
    } else if (stopVal === '=>' || stopVal === '=') {
      idx = scanToTopLevelSemicolon(tokens, stopIdx + 1, end) + 1
    } else {
      idx = stopIdx + 1
    }
  }
}

function walkTypeDeclaration(
  tokens: Token[],
  bodyStart: number,
  bodyEnd: number,
  typeKind: string,
  className: string,
  classAttrs: CollectedAttributes,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  if (typeKind === 'enum') return

  const classSpecs = classAttrs.harmonyPatches
  const classLevelFlags = blankFlags()
  const methodRecords: HarmonyPatchRecord[] = []
  const classVarTargets = new Map<string, ManualTarget[]>()

  let idx = bodyStart

  while (idx < bodyEnd) {
    if (tokens[idx]!.value === ';') {
      idx++
      continue
    }

    const { nextIdx, attrs: memberAttrs } = collectAttributes(tokens, idx, bodyEnd)
    idx = nextIdx
    if (idx >= bodyEnd) break

    const headerStart = idx
    const stopIdx = scanDeclarationStop(tokens, headerStart, bodyEnd)
    const stopVal = tokens[stopIdx]?.value

    // 1. Nested type declaration
    const nestedType = findTypeHeader(tokens, headerStart, stopIdx)
    if (nestedType) {
      if (stopVal === '{') {
        const closeBrace = findMatchingToken(tokens, stopIdx, bodyEnd, '{', '}')
        walkTypeDeclaration(
          tokens,
          stopIdx + 1,
          closeBrace,
          nestedType.kind,
          nestedType.name,
          memberAttrs,
          records,
          state,
        )
        idx = closeBrace + 1
      } else {
        walkTypeDeclaration(
          tokens,
          stopIdx,
          stopIdx,
          nestedType.kind,
          nestedType.name,
          memberAttrs,
          records,
          state,
        )
        idx = stopIdx + 1
      }
      continue
    }

    // 2. Method / constructor declaration (has parameter list '(' in header)
    const methodName = extractMethodHeaderName(tokens, headerStart, stopIdx)
    if (methodName !== null) {
      const flags: PatchFlags = {
        prefix: memberAttrs.flags.prefix || methodName === 'Prefix',
        postfix: memberAttrs.flags.postfix || methodName === 'Postfix',
        transpiler: memberAttrs.flags.transpiler || methodName === 'Transpiler',
        finalizer: memberAttrs.flags.finalizer || methodName === 'Finalizer',
      }

      if (memberAttrs.harmonyPatches.length > 0) {
        const resolved = mergePatchSpecs(classSpecs, memberAttrs.harmonyPatches)
        upsertMethodPatchRecord(
          methodRecords,
          className,
          resolved.targetType,
          resolved.targetMethod,
          flags,
        )
      } else {
        if (flags.prefix) classLevelFlags.prefix = true
        if (flags.postfix) classLevelFlags.postfix = true
        if (flags.transpiler) classLevelFlags.transpiler = true
        if (flags.finalizer) classLevelFlags.finalizer = true
      }

      if (stopVal === '{') {
        const closeBrace = findMatchingToken(tokens, stopIdx, bodyEnd, '{', '}')
        if (!flags.transpiler) {
          for (const target of extractManualTargets(tokens, stopIdx + 1, closeBrace)) {
            state.nonTranspilerTargets.push({ patchClass: className, target })
          }
        }
        scanExecutableBody(
          tokens,
          stopIdx + 1,
          closeBrace,
          className,
          classVarTargets,
          records,
          state,
        )
        idx = closeBrace + 1
      } else if (stopVal === '=>') {
        const semiIdx = scanToTopLevelSemicolon(tokens, stopIdx + 1, bodyEnd)
        if (!flags.transpiler) {
          for (const target of extractManualTargets(tokens, stopIdx + 1, semiIdx)) {
            state.nonTranspilerTargets.push({ patchClass: className, target })
          }
        }
        scanExecutableBody(
          tokens,
          stopIdx + 1,
          semiIdx,
          className,
          classVarTargets,
          records,
          state,
        )
        idx = semiIdx + 1
      } else {
        idx = stopIdx + 1
      }
      continue
    }

    // 3. Property / indexer / event / field
    if (stopVal === '{') {
      const closeBrace = findMatchingToken(tokens, stopIdx, bodyEnd, '{', '}')
      scanExecutableBody(
        tokens,
        stopIdx + 1,
        closeBrace,
        className,
        classVarTargets,
        records,
        state,
      )
      if (tokens[closeBrace + 1]?.value === '=') {
        const semiIdx = scanToTopLevelSemicolon(tokens, closeBrace + 2, bodyEnd)
        recordFieldTargetInitializers(
          tokens,
          headerStart,
          closeBrace + 1,
          closeBrace + 2,
          semiIdx,
          classVarTargets,
        )
        idx = semiIdx + 1
      } else {
        idx = closeBrace + 1
      }
    } else if (stopVal === '=>') {
      const semiIdx = scanToTopLevelSemicolon(tokens, stopIdx + 1, bodyEnd)
      recordFieldTargetInitializers(
        tokens,
        headerStart,
        stopIdx,
        stopIdx + 1,
        semiIdx,
        classVarTargets,
      )
      scanExecutableBody(
        tokens,
        stopIdx + 1,
        semiIdx,
        className,
        classVarTargets,
        records,
        state,
      )
      idx = semiIdx + 1
    } else if (stopVal === '=') {
      const semiIdx = scanToTopLevelSemicolon(tokens, headerStart, bodyEnd)
      recordMultiFieldInitializers(tokens, headerStart, semiIdx, classVarTargets)
      idx = semiIdx + 1
    } else {
      idx = stopIdx + 1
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

const HEADER_MODIFIERS = new Set([
  'public', 'private', 'protected', 'internal', 'static', 'extern', 'unsafe',
  'virtual', 'override', 'abstract', 'sealed', 'async', 'new', 'partial', 'readonly', 'ref',
])

function extractMethodHeaderName(
  tokens: Token[],
  start: number,
  end: number,
): string | null {
  let paramParen = -1
  let parenDepth = 0
  let angleDepth = 0
  for (let i = start; i < end; i++) {
    const tok = tokens[i]!
    if (parenDepth === 0 && angleDepth === 0) {
      if (tok.kind === 'id' && (tok.value === 'delegate' || tok.value === 'operator')) {
        return null
      }
      if (tok.value === '<') {
        angleDepth++
        continue
      }
      if (tok.value === '(') {
        if (i > start) {
          const prev = tokens[i - 1]!
          if (!(prev.kind === 'id' && HEADER_MODIFIERS.has(prev.value))) {
            paramParen = i
          }
        }
        parenDepth++
        continue
      }
    } else {
      if (tok.value === '(') parenDepth++
      else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1)
      else if (parenDepth === 0 && tok.value === '<') angleDepth++
      else if (parenDepth === 0 && tok.value === '>') angleDepth = Math.max(0, angleDepth - 1)
    }
  }
  if (paramParen <= start) return null

  let nameIdx = paramParen - 1
  if (tokens[nameIdx]?.value === '>') {
    let angle = 0
    for (let j = nameIdx; j >= start; j--) {
      if (tokens[j]!.value === '>') angle++
      else if (tokens[j]!.value === '<') {
        angle--
        if (angle === 0) {
          nameIdx = j - 1
          break
        }
      }
    }
  }

  return nameIdx >= start && tokens[nameIdx]!.kind === 'id' && !HEADER_MODIFIERS.has(tokens[nameIdx]!.value)
    ? tokens[nameIdx]!.value
    : null
}

function upsertMethodPatchRecord(
  records: HarmonyPatchRecord[],
  patchClass: string,
  targetType: string,
  targetMethod: string | null,
  flags: PatchFlags,
): void {
  const existing = records.find(
    r =>
      r.patchClass === patchClass &&
      r.targetType === targetType &&
      r.targetMethod === targetMethod,
  )
  if (existing) {
    if (flags.prefix) existing.prefix = true
    if (flags.postfix) existing.postfix = true
    if (flags.transpiler) existing.transpiler = true
    if (flags.finalizer) existing.finalizer = true
    return
  }
  records.push({
    patchClass,
    targetType,
    targetMethod,
    ...flags,
  })
}

function recordFieldTargetInitializers(
  tokens: Token[],
  headerStart: number,
  headerEnd: number,
  exprStart: number,
  exprEnd: number,
  out: Map<string, ManualTarget[]>,
): void {
  let varName: string | null = null
  for (let i = headerEnd - 1; i >= headerStart; i--) {
    if (tokens[i]!.kind === 'id') {
      varName = tokens[i]!.value
      break
    }
  }
  if (!varName) return
  const targets = extractManualTargets(tokens, exprStart, exprEnd)
  if (targets.length > 0) out.set(varName, targets)
}

function recordMultiFieldInitializers(
  tokens: Token[],
  start: number,
  end: number,
  out: Map<string, ManualTarget[]>,
): void {
  const declarators = splitTopLevelCommas(tokens, start, end)
  for (const decl of declarators) {
    const eqIdx = decl.findIndex(t => t.value === '=')
    if (eqIdx <= 0) continue
    const varTok = decl[eqIdx - 1]
    if (varTok?.kind !== 'id') continue
    const targets = extractManualTargets(decl, eqIdx + 1, decl.length)
    if (targets.length > 0) out.set(varTok.value, targets)
  }
}

// #endregion

// #region Manual .Patch & .PatchAll Extraction

function scanExecutableBody(
  tokens: Token[],
  start: number,
  end: number,
  currentClass: string | null,
  classVarTargets: Map<string, ManualTarget[]>,
  records: HarmonyPatchRecord[],
  state: FileScanState,
): void {
  const localTargets = new Map<string, ManualTarget[]>()
  const consumedVars = new Set<string>()

  for (let i = start; i < end; i++) {
    const tok = tokens[i]!

    // 1. foreach (var m in <collectionExpr>)
    if (tok.kind === 'id' && tok.value === 'foreach' && tokens[i + 1]?.value === '(') {
      const closeParen = findMatchingToken(tokens, i + 1, end, '(', ')')
      let inIdx = -1
      let paren = 0
      for (let j = i + 2; j < closeParen; j++) {
        if (tokens[j]!.value === '(') paren++
        else if (tokens[j]!.value === ')') paren = Math.max(0, paren - 1)
        else if (paren === 0 && tokens[j]!.kind === 'id' && tokens[j]!.value === 'in') {
          inIdx = j
          break
        }
      }
      if (inIdx > i + 2 && tokens[inIdx - 1]!.kind === 'id') {
        const varName = tokens[inIdx - 1]!.value
        const targets = extractManualTargets(tokens, inIdx + 1, closeParen)
        bindLocalTargets(localTargets, consumedVars, varName, targets)
      }
      continue
    }

    // 2. Local variable assignment: varName = <rhsExpr>
    if (tok.kind === 'id' && tokens[i + 1]?.value === '=') {
      // Skip named property initializers inside Patch(original = ...) or new Foo { x = ... }?
      // Recording varName -> targets is still safe because targets are ONLY emitted
      // if varName is later passed as the `original` argument to `.Patch(varName, ...)`.
      const rhsEnd = scanAssignmentRhsEnd(tokens, i + 2, end)
      const targets = extractManualTargets(tokens, i + 2, rhsEnd)
      bindLocalTargets(localTargets, consumedVars, tok.value, targets)
      continue
    }

    // 3. .PatchAll(...) and .Patch(original, ...)
    if (tok.value === '.' && tokens[i + 1]?.kind === 'id' && tokens[i + 2]?.value === '(') {
      const callName = tokens[i + 1]!.value

      if (callName === 'PatchAll' && !state.patchAllSeen) {
        const rec = blankRecord()
        rec.patchClass = currentClass
        rec.targetType = '*Assembly*'
        records.push(rec)
        state.patchAllSeen = true
        continue
      }

      if (callName === 'Patch') {
        const closeParen = findMatchingToken(tokens, i + 2, end, '(', ')')
        const patchArgs = splitTopLevelCommas(tokens, i + 3, closeParen)
        const originalArg = selectOriginalPatchArg(patchArgs)
        if (!originalArg) continue

        const directTargets = extractManualTargets(originalArg, 0, originalArg.length)
        if (directTargets.length > 0) {
          for (const target of directTargets) {
            pushUniqueManualRecord(records, currentClass, target)
          }
        } else {
          const refVar = extractReferencedVarName(originalArg)
          if (refVar) {
            const bound = localTargets.get(refVar) ?? classVarTargets.get(refVar)
            if (bound) {
              if (localTargets.has(refVar)) consumedVars.add(refVar)
              for (const target of bound) {
                pushUniqueManualRecord(records, currentClass, target)
              }
            } else {
              state.hasUnresolvedManualPatch = true
            }
          }
        }
      }
    }
  }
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

function scanAssignmentRhsEnd(tokens: Token[], start: number, end: number): number {
  let paren = 0
  let bracket = 0
  let brace = 0
  for (let i = start; i < end; i++) {
    const val = tokens[i]!.value
    if (val === '(') paren++
    else if (val === ')') {
      if (paren === 0) return i
      paren--
    } else if (val === '[') bracket++
    else if (val === ']') {
      if (bracket === 0) return i
      bracket--
    } else if (val === '{') brace++
    else if (val === '}') {
      if (brace === 0) return i
      brace--
    } else if (
      (val === ';' || val === ',') &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0
    ) {
      return i
    }
  }
  return end
}

function selectOriginalPatchArg(args: Token[][]): Token[] | null {
  for (const arg of args) {
    if (arg[0]?.kind === 'id' && arg[0].value === 'original' && arg[1]?.value === ':') {
      return arg.slice(2)
    }
  }
  const first = args[0]
  if (!first) return null
  if (first[0]?.kind === 'id' && first[1]?.value === ':') return null
  return first
}

function extractReferencedVarName(arg: Token[]): string | null {
  if (arg.length === 1 && arg[0]!.kind === 'id') {
    return arg[0]!.value
  }
  if (arg.length === 3 && arg[1]!.value === '.' && arg[2]!.kind === 'id') {
    return arg[2]!.value
  }
  if (arg[0]?.value === '(') {
    const closeCast = findMatchingToken(arg, 0, arg.length, '(', ')')
    if (closeCast === arg.length - 2 && arg[closeCast + 1]?.kind === 'id') {
      return arg[closeCast + 1]!.value
    }
  }
  return null
}

function extractManualTargets(
  tokens: Token[],
  start: number,
  end: number,
): ManualTarget[] {
  const results: ManualTarget[] = []

  for (let i = start; i < end; i++) {
    // Pattern A: AccessTools.<Helper>(...)
    if (
      tokens[i]!.kind === 'id' &&
      tokens[i]!.value === 'AccessTools' &&
      tokens[i + 1]?.value === '.' &&
      tokens[i + 2]?.kind === 'id' &&
      tokens[i + 3]?.value === '('
    ) {
      const helper = tokens[i + 2]!.value
      const closeParen = findMatchingToken(tokens, i + 3, end, '(', ')')
      const args = splitTopLevelCommas(tokens, i + 4, closeParen)
      const target = parseAccessToolsCall(helper, args, tokens, closeParen + 1, end)
      if (target) results.push(target)
      i = closeParen
      continue
    }

    // Pattern B: typeof(T).GetMethod("M", ...) / typeof(T).GetConstructor(...)
    if (
      tokens[i]!.kind === 'id' &&
      tokens[i]!.value === 'typeof' &&
      tokens[i + 1]?.value === '('
    ) {
      const closeTypeof = findMatchingToken(tokens, i + 1, end, '(', ')')
      const typeName = extractTypeof(tokens.slice(i, closeTypeof + 1))
      if (
        typeName &&
        tokens[closeTypeof + 1]?.value === '.' &&
        tokens[closeTypeof + 2]?.kind === 'id' &&
        tokens[closeTypeof + 3]?.value === '('
      ) {
        const reflMethod = tokens[closeTypeof + 2]!.value
        const closeCall = findMatchingToken(tokens, closeTypeof + 3, end, '(', ')')
        const reflArgs = splitTopLevelCommas(tokens, closeTypeof + 4, closeCall)

        if (reflMethod === 'GetMethod' && reflArgs[0]) {
          const m = extractStringOrNameof(reflArgs[0])
          if (m) results.push({ targetType: typeName, targetMethod: m })
        } else if (reflMethod === 'GetConstructor') {
          results.push({ targetType: typeName, targetMethod: '.ctor' })
        }
        i = closeCall
      }
    }
  }

  return results
}

function parseAccessToolsCall(
  helper: string,
  args: Token[][],
  allTokens: Token[],
  afterParenIdx: number,
  end: number,
): ManualTarget | null {
  const arg0 = args[0]
  if (!arg0) return null

  const parseColonPair = (raw: string): ManualTarget | null => {
    const colon = raw.lastIndexOf(':')
    if (colon <= 0 || colon >= raw.length - 1) return null
    return {
      targetType: raw.slice(0, colon).trim(),
      targetMethod: raw.slice(colon + 1).trim(),
    }
  }

  if (helper === 'Method' || helper === 'DeclaredMethod') {
    const typeName = extractTypeof(arg0)
    if (typeName && args[1]) {
      const method = extractStringOrNameof(args[1])
      if (method) return { targetType: typeName, targetMethod: method }
    }
    const str0 = extractStringOrNameof(arg0)
    return str0 ? parseColonPair(str0) : null
  }

  if (helper === 'PropertyGetter' || helper === 'DeclaredPropertyGetter') {
    const typeName = extractTypeof(arg0)
    if (typeName && args[1]) {
      const prop = extractStringOrNameof(args[1])
      if (prop) {
        return {
          targetType: typeName,
          targetMethod: prop.startsWith('get_') ? prop : `get_${prop}`,
        }
      }
    }
    const str0 = extractStringOrNameof(arg0)
    const pair = str0 ? parseColonPair(str0) : null
    if (pair && pair.targetMethod) {
      pair.targetMethod = pair.targetMethod.startsWith('get_')
        ? pair.targetMethod
        : `get_${pair.targetMethod}`
    }
    return pair
  }

  if (helper === 'PropertySetter' || helper === 'DeclaredPropertySetter') {
    const typeName = extractTypeof(arg0)
    if (typeName && args[1]) {
      const prop = extractStringOrNameof(args[1])
      if (prop) {
        return {
          targetType: typeName,
          targetMethod: prop.startsWith('set_') ? prop : `set_${prop}`,
        }
      }
    }
    const str0 = extractStringOrNameof(arg0)
    const pair = str0 ? parseColonPair(str0) : null
    if (pair && pair.targetMethod) {
      pair.targetMethod = pair.targetMethod.startsWith('set_')
        ? pair.targetMethod
        : `set_${pair.targetMethod}`
    }
    return pair
  }

  if (helper === 'Property' || helper === 'DeclaredProperty') {
    const typeName = extractTypeof(arg0)
    if (typeName && args[1]) {
      const prop = extractStringOrNameof(args[1])
      if (prop) {
        const nextDot =
          afterParenIdx + 1 < end && allTokens[afterParenIdx]?.value === '.'
            ? allTokens[afterParenIdx + 1]?.value
            : undefined
        if (nextDot === 'GetGetMethod' || nextDot === 'GetMethod') {
          return {
            targetType: typeName,
            targetMethod: prop.startsWith('get_') ? prop : `get_${prop}`,
          }
        }
        if (nextDot === 'GetSetMethod' || nextDot === 'SetMethod') {
          return {
            targetType: typeName,
            targetMethod: prop.startsWith('set_') ? prop : `set_${prop}`,
          }
        }
        return { targetType: typeName, targetMethod: prop }
      }
    }
    return null
  }

  if (helper === 'Constructor' || helper === 'DeclaredConstructor') {
    const typeName = extractTypeof(arg0)
    return typeName ? { targetType: typeName, targetMethod: '.ctor' } : null
  }

  if (helper === 'StaticConstructor' || helper === 'DeclaredStaticConstructor') {
    const typeName = extractTypeof(arg0)
    return typeName ? { targetType: typeName, targetMethod: '.cctor' } : null
  }

  return null
}

function pushUniqueManualRecord(
  records: HarmonyPatchRecord[],
  patchClass: string | null,
  target: ManualTarget,
): void {
  if (
    records.some(
      r =>
        r.patchClass === patchClass &&
        r.targetType === target.targetType &&
        r.targetMethod === target.targetMethod,
    )
  ) {
    return
  }
  const rec = blankRecord()
  rec.patchClass = patchClass
  rec.targetType = target.targetType
  rec.targetMethod = target.targetMethod
  records.push(rec)
}

// #endregion
