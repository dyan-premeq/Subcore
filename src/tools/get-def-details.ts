import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { textResponse, type StructuredToolResponse } from '../utils/mcp-response'
import {
  getDefDetailsRows,
  getDefLineage,
  searchDefRows,
  type DefDetailOptions,
} from '../repositories/defs-repo'
import { patchWarning } from './search-patches'
import { searchPatchOps, unresolvedPatchCount } from '../repositories/patches-repo'
import { getPackageIdMap } from '../repositories/mods-repo'

/** Registered as outputSchema for get_def_details in server.ts. */
export const defDetailsOutputSchema = z.object({
  unresolvedPatchCount: z.number().optional(),
  possiblePatches: z.array(z.object({
    packageId: z.string(), filePath: z.string(), seq: z.number(), opClass: z.string(), status: z.string(),
  })).optional(),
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

export function getDefDetails(
  db: Database,
  defName: string,
  defType?: string,
  options: DefDetailOptions = {},
): StructuredToolResponse<DefDetailsStructured> {
  const rows = getDefDetailsRows(db, defName, defType, options)

  const patched = options.view !== 'raw'
  const count = patched ? unresolvedPatchCount(db) : 0
  const possiblePatches = count ? searchPatchOps(db, { defName, unresolvedOnly: true }, count)
    .map(({ packageId, filePath, seq, opClass, status }) => ({ packageId, filePath, seq, opClass, status })) : []
  const warning = patchWarning(count) + possiblePatches.map(p =>
    'Possible effect only: ' + p.opClass + ' (' + p.status + ') ' + p.filePath + ' #' + p.seq + '\n',
  ).join('')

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

    return textResponse(warning + errorText, true)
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
  const defs = rows.map(({ defType, packageId, loadOrder, filePath, xml, changedBy }) => {
    const heading = '[' + packageId + '] (loadOrder ' + loadOrder + ')'
    const source = { defType, packageId, loadOrder, filePath, xml }
    if (!packageIds) {
      sections.push(heading + '\n' + xml)
      return source
    }
    const patchedBy = (JSON.parse(changedBy!) as number[]).map(id => packageIds.get(id)!)
    sections.push('Static XML ' + heading + '\nPatched by: ' + (patchedBy.join(', ') || '(none)') + '\n' + xml)
    return { ...source, patchedBy }
  })
  return {
    ...textResponse(warning + sections.join('\n\n')),
    structuredContent: { lineage, defs, ...(patched && { unresolvedPatchCount: count, possiblePatches }) },
  }
}
