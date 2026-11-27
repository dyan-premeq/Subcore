import type { Def } from '../types'
import type { XmlConditions } from './xml-conditions'
import { parser } from './xml-utils'

/** Parse top-level Def payloads and collect conditions even for dormant nodes. */
export function parseDefNodes(xml: string, conditions: XmlConditions) {
  const nodes: { def: Def; defType: string }[] = []
  const root = parser.parse(xml).Defs as Record<string, unknown> | undefined
  if (root) {
    collectRequirements(root, conditions)
    for (const [defType, values] of Object.entries(root)) {
      if (!Array.isArray(values)) continue
      for (const def of values as Def[]) {
        if (!def || typeof def !== 'object') continue
        nodes.push({ def, defType })
      }
    }
  }
  return nodes
}

function collectRequirements(node: object, conditions: XmlConditions) {
  const fields = node as Record<string, unknown>
  const all = fields['@_MayRequire']
  const any = fields['@_MayRequireAnyOf']
  if (typeof all === 'string' || typeof any === 'string') {
    conditions.require(typeof all === 'string' ? all : undefined, typeof any === 'string' ? any : undefined)
  }
  for (const value of Object.values(fields)) {
    if (value && typeof value === 'object') collectRequirements(value, conditions)
  }
}
