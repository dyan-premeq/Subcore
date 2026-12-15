import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { textResponse, type StructuredToolResponse } from '../utils/mcp-response'
import { searchPatchOps, unresolvedPatchCount, type PatchOpSearchRow } from '../repositories/patches-repo'

export interface SearchPatchesOptions {
  defName?: string
  packageId?: string
  opClass?: string
  unresolvedOnly?: boolean
  limit?: number
}

export const patchResultSchema = z.object({
  packageId: z.string(),
  filePath: z.string(),
  seq: z.number(),
  opClass: z.string(),
  xpath: z.string().nullable(),
  targetDefs: z.array(z.string()),
  possibleDefs: z.array(z.string()).describe('Literal names in unevaluated XML. Possible effects only.'),
  status: z.string(),
})

export const searchPatchesOutputSchema = z.object({
  total: z.number(),
  unresolvedPatchCount: z.number(),
  results: z.array(patchResultSchema),
})

export function patchWarning(count: number): string {
  return count ? 'Static XML only. ' + count +
    ' unresolved patch operations in this profile. Targets may be unknown. Use search_patches(unresolvedOnly=true).\n' : ''
}

export function patchResult(row: PatchOpSearchRow) {
  const { packageId, filePath, seq, opClass, xpath, status } = row
  return {
    packageId, filePath, seq, opClass, xpath, status,
    targetDefs: JSON.parse(row.targetDefs) as string[],
    possibleDefs: JSON.parse(row.possibleDefs) as string[],
  }
}

export function patchLine(row: z.infer<typeof patchResultSchema>): string {
  const targets = row.targetDefs.length ? ' → ' + row.targetDefs.join(', ') : ''
  const possible = row.possibleDefs.length ? ' (possible only: ' + row.possibleDefs.join(', ') + ')' : ''
  return '[' + row.packageId + '] ' + row.filePath + ' #' + row.seq + ' ' + row.opClass +
    ' (' + row.status + ') ' + (row.xpath ?? '') + targets + possible
}

export type SearchPatchesStructured = z.infer<typeof searchPatchesOutputSchema>

export function searchPatches(
  db: Database,
  options: SearchPatchesOptions = {},
): StructuredToolResponse<SearchPatchesStructured> {
  if (!options.defName && !options.packageId && !options.opClass && !options.unresolvedOnly) {
    return textResponse('Filter by defName, packageId, opClass or unresolvedOnly=true.', true)
  }

  const rows = searchPatchOps(db, options, options.limit ?? 50)
  const total = rows[0]?.total ?? 0
  const results = rows.map(patchResult)
  const count = unresolvedPatchCount(db)
  const heading = total ? 'Patch operations (showing ' + results.length + '/' + total + '):' : 'No indexed patch matches.'
  return {
    ...textResponse(patchWarning(count) + [heading, ...results.map(patchLine)].join('\n')),
    structuredContent: { total, results, unresolvedPatchCount: count },
  }
}
