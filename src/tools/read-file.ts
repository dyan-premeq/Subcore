import { file } from 'bun'
import { existsSync } from 'node:fs'
import { PathSandbox } from '../utils/path-sandbox'
import { textResponse } from '../utils/mcp-response'

export async function readFile(
  sandbox: PathSandbox,
  path: string,
  startLine: number = 1,
  lineCount: number = 400,
) {
  try {
    const fullPath = sandbox.validateAndResolve(path)
    const lines = (await file(fullPath).text()).split(/\r?\n/)
    const totalLines = lines.length

    if (startLine > totalLines) {
      return textResponse(
        `Start line ${startLine} is out of bounds (File has ${totalLines} lines).`,
        true,
      )
    }

    const startIndex = startLine - 1
    const endLine = Math.min(startIndex + lineCount, totalLines)
    const outputLines = lines.slice(startIndex, endLine)

    if (endLine < totalLines) {
      outputLines.push(
        `\n[TRUNCATED] Showing ${outputLines.length}/${totalLines} lines.`,
        `(Tip: Continue reading using \`start_line\`: ${endLine + 1})`,
      )
    }

    return textResponse(outputLines.join('\n'))
  } catch (error: unknown) {
    const fsError = error as NodeJS.ErrnoException
    if (fsError.code === 'ENOENT') {
      if (!existsSync(sandbox.basePath)) {
        throw new Error(
          'Subcore assets not found (dist/assets is missing). Call the "sync_profile" tool or run "bun run sync" first.',
        )
      }
      throw new Error(`File not found: ${path}`)
    }
    if (fsError.code === 'EISDIR') {
      throw new Error(`Path is a directory: ${path}. Use \`list_directory\` instead.`)
    }
    throw error
  }
}
