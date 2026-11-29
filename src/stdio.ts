import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createServer } from './server'

serveStdio(createServer)

console.error('Subcore MCP running...')
