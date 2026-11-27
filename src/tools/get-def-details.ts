import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { buildXml } from '../utils/xml-utils'
import { textResponse } from '../utils/mcp-response'
import {
  getDefDetailsRows,
  getDefLineage,
  searchDefRows,
  type DefDetailOptions,
} from '../repositories/defs-repo'
import { getPackageIdMap } from '../repositories/mods-repo'

/** Registered as outputSchema for get_def_details in server.ts. */
export const defDetailsOutputSchema = z.object({
  lineage: z.array(
    z.object({ defType: z.string(), packageId: z.string(), loadOrder: z.number() }),
  ).describe('Authored definitions in load order for each returned Def type.'),
  defs: z.array(
    z.object({
      defType: z.string(),
      packageId: z.string(),
      loadOrder: z.number(),
      filePath: z.string().nullable(),
      xml: z.string(),
      patchedBy: z.array(z.string()).optional(),
    }),
  ),
})

export type DefDetailsStructured = z.infer<typeof defDetailsOutputSchema>

type GetDefDetailsResponse = ReturnType<typeof textResponse> & {
  isError?: boolean
  structuredContent?: DefDetailsStructured
}

export function getDefDetails(
  db: Database,
  defName: string,
  defType?: string,
  options: DefDetailOptions = {},
): GetDefDetailsResponse {
  const rows = getDefDetailsRows(db, defName, defType, options)

  if (rows.length === 0) {
    let errorText = `Def \`${defName}\`${
      defType ? ` (type: ${defType})` : ''
    } not found. Try using 'search_source' to verify the exact name.`

    // Suggest similar names even if the requested type was wrong.
    const candidates = searchDefRows(db, defName, undefined, undefined, 5, options.view === 'raw' ? 'all' : 'effective')
    if (candidates.length > 0) {
      const suggestions = candidates
        .map(c => `${c.defName} (${c.defType}, ${c.packageId})`)
        .join(', ')
      errorText += `\nDid you mean: ${suggestions}`
    }

    return {
      isError: true,
      ...textResponse(errorText),
    }
  }

  const sections: string[] = []
  const lineage = [...new Set(rows.map(row => row.defType))].flatMap(type => {
    const chain = getDefLineage(db, defName, type)
    if (chain.length) {
      sections.push('Authored [' + type + ']: ' + chain.map(row => row.packageId).join(' → '))
    }
    return chain
  })
  const packageIds = options.view === 'raw' ? null : getPackageIdMap(db)
  const defs = rows.map(({ defType, packageId, loadOrder, filePath, payload, changedBy }) => {
    const xml = buildXml({ [defType]: JSON.parse(payload) })
    const heading = '[' + packageId + '] (loadOrder ' + loadOrder + ')'
    const source = { defType, packageId, loadOrder, filePath, xml }
    if (!packageIds) {
      sections.push(heading + '\n' + xml)
      return source
    }
    const patchedBy = (JSON.parse(changedBy!) as number[]).map(id => packageIds.get(id)!)
    sections.push('Effective ' + heading + '\nPatched by: ' + (patchedBy.join(', ') || '(none)') + '\n' + xml)
    return { ...source, patchedBy }
  })
  return { ...textResponse(sections.join('\n\n')), structuredContent: { lineage, defs } }
}
