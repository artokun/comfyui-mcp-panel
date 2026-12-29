/** A small page of its own that serves the panel's modules, for specs that need no ComfyUI. */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'
import { test as base } from '@playwright/test'

export { expect } from '@playwright/test'

// ComfyUI's own page gives a panel its height; without this a list never stops loading.
const STYLE = '<style>.cmcp-modal { display: flex; flex-direction: column }</style>'

export const test = base.extend<{ host: string }>({
  host: async ({}, use) => {
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url!, 'http://x')
      if (pathname === '/') return res.setHeader('content-type', 'text/html').end(`<!doctype html><title>host</title>${STYLE}<body></body>`)
      try {
        // Only modules of the panel: the URL parser has removed every "..".
        const body = readFileSync(resolve('web/js', `.${pathname}`))
        res.setHeader('content-type', 'text/javascript').end(body)
      } catch { res.writeHead(404).end() }
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
    server.closeAllConnections()
    server.close()
  }
})
