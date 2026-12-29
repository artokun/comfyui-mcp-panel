/** What the CivitAI tab asks from outside: its public servers and comfyui-mcp. */
import type { BrowserContext, Page, Request } from '@playwright/test'
import type { CivitaiFrame, MockBridge } from './MockBridge'

export const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

const PUBLIC = /^https:\/\/(civitai\.red|image\.civitai\.com)\//

/** An answer that CivitAI gave to a private call. */
export const said = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) })
/** The same in the envelope of its internal calls. */
export const trpc = (value: unknown) => said({ result: { data: { json: value } } })

/** Stands in for CivitAI's public servers: a picture for every address, an empty list
 *  for every read. Returns the addresses asked for. */
export async function stubPublicCivitai(target: BrowserContext | Page) {
  const asked: string[] = []
  await target.route(PUBLIC, (route) => {
    asked.push(route.request().url())
    const headers = { 'access-control-allow-origin': '*' }
    return route.request().url().startsWith('https://image.')
      ? route.fulfill({ headers, contentType: 'image/png', body: PIXEL })
      : route.fulfill({ headers, json: { items: [], metadata: {} } })
  })
  return asked
}

/** Every request to CivitAI that names the page it came from. Keep it empty. */
export function watchCivitaiHeaders(context: BrowserContext, page: () => string) {
  const naming: string[] = []
  context.on('request', (request: Request) => {
    if (!PUBLIC.test(request.url())) return
    const { origin, referer } = request.headers()
    if (referer || (origin && origin !== 'null') || JSON.stringify(request.headers()).includes(new URL(page()).host)) {
      naming.push(`${request.url()} origin=${origin} referer=${referer}`)
    }
  })
  return naming
}

/** Answers every private call with `api(frame)` and says whether an account is signed in. */
export function answerCivitai(bridge: MockBridge, signedIn: () => boolean, api: (frame: CivitaiFrame) => unknown) {
  bridge.onCivitai((frame) => {
    if (frame.op === 'status') return { signed_in: signedIn(), refreshable: false }
    if (frame.op === 'api') return api(frame) as Record<string, unknown>
    return {}
  })
}
