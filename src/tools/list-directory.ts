import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { z } from 'zod'
import { PathSandbox } from '../utils/path-sandbox'
import { textResponse } from '../utils/mcp-response'
import { compareStrings } from '../utils/compare'

/** Registered as outputSchema for list_directory in server.ts. */
export const listDirectoryOutputSchema = z.object({
  total: z.number(),
  results: z.array(
    z.object({ name: z.string(), type: z.enum(['directory', 'file']) }),
  ),
})

export async function listDirectory(
  sandbox: PathSandbox,
  path: string = '',
  limit: number = 100,
) {
  try {
    const fullPath = sandbox.validateAndResolve(path)
    const files = (await readdir(fullPath, { withFileTypes: true }))
      .filter(f => !f.name.startsWith('.'))
      .sort((a, b) =>
        a.isDirectory() !== b.isDirectory()
          ? (a.isDirectory() ? -1 : 1)
          : compareStrings(a.name, b.name),
      )

    const total = files.length
    const entries = files.slice(0, limit).map(entry => ({
      name: entry.name,
      type: (entry.isDirectory() ? 'directory' : 'file') as 'directory' | 'file',
    }))

    let finalOutput = entries
      .map(e => (e.type === 'directory' ? `${e.name}/` : e.name))
      .join('\n') || 'Directory is empty'

    if (entries.length < total) {
      finalOutput += `\n[TRUNCATED] Showing ${entries.length}/${total} items.`
      finalOutput += '\n(Tip: Increase `limit` or use `search_source`.)'
    }

    return {
      ...textResponse(finalOutput),
      structuredContent: { total, results: entries },
    }
  } catch (error: unknown) {
    const fsError = error as NodeJS.ErrnoException
    if (fsError.code === 'ENOENT') {
      if (!existsSync(sandbox.basePath)) {
        throw new Error(
          'Subcore assets not found (dist/assets is missing). Call the "sync_profile" tool or run "bun run sync" first.',
        )
      }
      throw new Error(`Directory not found: ${path || '/'}`)
    }
    if (fsError.code === 'ENOTDIR') {
      throw new Error(`Path is not a directory: ${path}. Use read_file tool instead.`)
    }
    throw error
  }
}
