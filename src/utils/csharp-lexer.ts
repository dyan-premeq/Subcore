export interface Token {
  kind: 'id' | 'str' | 'atom' | 'punct'
  value: string
}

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

/** 掩码保留换行和列位置。 */
export function maskCsharp(source: string): string {
  let start = 0
  const chunks: string[] = []
  scanCsharp(source, undefined, (from, to) => {
    chunks.push(source.slice(start, from), source.slice(from, to).replace(/[^\r\n]/g, ' '))
    start = to
  })
  chunks.push(source.slice(start))
  return chunks.join('')
}

export function tokenizeCsharp(source: string): Token[] {
  const tokens: Token[] = []
  scanCsharp(source, tokens)
  return tokens
}

function scanCsharp(source: string, tokens?: Token[], mask?: (from: number, to: number) => void): void {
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
    const start = i
    if ((lineStart && ch === '#') || (ch === '/' && source[i + 1] === '/')) {
      while (i < n && source[i] !== '\n') i++
      mask?.(start, i)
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
      mask?.(start, i)
      continue
    }

    lineStart = false

    if (ch === "'") {
      i = skipCharLiteral(source, i)
      tokens?.push({ kind: 'atom', value: '' })
      mask?.(start, i)
      continue
    }

    if (ch === '"' || ch === '$' || ch === '@') {
      const str = scanStringLiteral(source, i)
      if (str) {
        tokens?.push(str.token)
        i = str.next
        mask?.(start, i)
        continue
      }
    }

    if (!tokens) {
      i++
      continue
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
}
