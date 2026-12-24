import type { Page } from '@playwright/test'

type Seen = { links: string[]; opened: string[] }

/** Stands in for the desktop: records the app's link and opened windows, follows neither. */
export async function fakeDesktop(page: Page, { app = false, popups = true } = {}) {
  await page.addInitScript(
    ({ app, popups }) => {
      const seen: Seen = { links: [], opened: [] }
      Object.assign(window, { __seen: seen })
      window.open = ((url: string) => {
        seen.opened.push(String(url))
        return popups ? ({} as Window) : null
      }) as typeof window.open
      const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src')!
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        ...src,
        set(url: string) {
          if (!String(url).startsWith('comfyui-mcp:')) return src.set!.call(this, url)
          seen.links.push(String(url))
          if (app) setTimeout(() => window.dispatchEvent(new Event('blur')), 50)
        }
      })
    },
    { app, popups }
  )
  // Never reach a real agent on the machine running this.
  await page.routeWebSocket(/:(919\d|9180)\b/, (ws) => ws.close())
}
export const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: Seen }).__seen)
