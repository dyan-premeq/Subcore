import { serve } from 'bun'
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server'
import { createServer } from './server'

const mcpHandler = createMcpHandler(createServer)

const httpServer = serve({
  hostname: '127.0.0.1',
  routes: {
    '/health': Response.json({ status: 'ok' }),
    '/mcp': (req, bunServer) => {
      // createMcpHandler doesn't validate Host/Origin; guard against DNS rebinding.
      const rejected =
        hostHeaderValidationResponse(req, localhostAllowedHostnames()) ??
        originValidationResponse(req, localhostAllowedOrigins())
      if (rejected) return rejected

      // streaming MCP responses can exceed the default request idle timeout.
      bunServer.timeout(req, 0)

      return mcpHandler.fetch(req)
    },
    '/*': new Response('Not Found', { status: 404 }),
  },
})

console.error(`Subcore MCP HTTP server listening on ${httpServer.url}`)
