import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { textResponse } from '../utils/mcp-response'
import { patchWarning } from './search-patches'
import { unresolvedPatchCount } from '../repositories/patches-repo'
import { searchDefRows } from '../repositories/defs-repo'

/** Registered as outputSchema for search_defs in server.ts. */
export const searchDefsOutputSchema = z.object({
  total: z.number(),
  unresolvedPatchCount: z.number().optional(),
  results: z.array(
    z.object({
      defName: z.string(),
      defType: z.string(),
      label: z.string().nullable(),
      packageId: z.string(),
      versions: z.number().describe('This source plus other authored versions of the same Def type and name.'),
    }),
  ),
})

export type SearchDefsStructured = z.infer<typeof searchDefsOutputSchema>

export function searchDefs(
  db: Database,
  query: string = '',
  defType?: string,
  mod?: string,
  limit: number = 20,
  dup: 'effective' | 'all' = 'effective',
): ReturnType<typeof textResponse> & { structuredContent: SearchDefsStructured } {
  const results = searchDefRows(db, query, defType, mod, limit, dup)
  const total = results[0]?.total ?? 0
  const count = dup === 'effective' ? unresolvedPatchCount(db) : 0

  // every success result must carry structuredContent once an outputSchema is
  // registered — the SDK validates it before the result leaves the server
  const structuredContent: SearchDefsStructured = {
    total,
    ...(dup === 'effective' && { unresolvedPatchCount: count }),
    results: results.map(({ defName, defType, label, packageId, versions }) => ({
      defName,
      defType,
      label,
      packageId,
      versions,
    })),
  }

  if (total === 0) {
    const filters = [defType ? `defType '${defType}'` : '', mod ? `mod '${mod}'` : '']
      .filter(Boolean)
      .join(', ')
    return {
      ...textResponse(
        patchWarning(count) + `No defs matched "${query}"${filters ? ` (${filters})` : ''}\n` +
          `defType is the literal XML tag (e.g. 'AlienRace.ThingDef_AlienRace'); for an exact name try find_refs.`,
      ),
      structuredContent,
    }
  }

  let finalOutput = results
    .map(r => {
      const labelStr = r.label ? ` (label: "${r.label}")` : ''
      const versions = dup === 'effective' && r.versions > 1 ? ` (${r.versions} source versions)` : ''
      return `[${r.packageId}] [${r.defType}] ${r.defName}${labelStr}${versions}`
    })
    .join('\n')

  if (results.length < total) {
    finalOutput += `\n\n[TRUNCATED] Showing ${results.length}/${total} results.`
    finalOutput += '\n(Tip: Increase `limit` or refine query.)'
  }

  return { ...textResponse(patchWarning(count) + finalOutput), structuredContent }
}
