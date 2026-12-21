import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

for (const fresh of [false, true]) {
  test(fresh ? 'a late typewriter frame cannot file the previous reply in a new chat'
             : 'a startup history repaint retains an arriving streamed reply exactly once',
    async ({ page, panel, mockBridge, context }) => {
      await routeWorktreeSource(context)
      // Force the startup history restore into the gap between say and the
      // last animation frame without delaying any ComfyUI network request.
      await page.addInitScript(() => {
        const w = window as any
        const set = window.setTimeout.bind(window)
        w.setTimeout = (fn: any, delay: number, ...args: any[]) => {
          if (delay === 2500 && String(fn).includes('settingsArmed = true')) {
            w.releaseSettings = () => fn(...args)
            return 0
          }
          return set(fn, delay, ...args)
        }
        const raf = window.requestAnimationFrame.bind(window)
        window.requestAnimationFrame = (fn) => {
          if (fn.name === 'pumpStreams' && !w.released) {
            w.releasePump = () => { w.released = true; raf(fn) }
            return 0
          }
          return raf(fn)
        }
      })
      await panel.goto()
      await panel.setBridgeUrl(mockBridge.url)
      await panel.openSidebar()
      await panel.connect()
      const submit = async (text: string) => {
        const receipt = mockBridge.waitForUserMessage()
        await panel.sendMessage(text)
        expect((await receipt).text).toBe(text)
      }
      await submit('First question')
      const originalThread = await page.evaluate(() => sessionStorage.getItem('comfyui-mcp.panel.currentThreadId'))
      expect(originalThread).toBeTruthy()
      const releaseHistory = async () => {
        const user = await panel.userBubbles.first().elementHandle()
        await page.evaluate(() => (window as any).releaseSettings())
        await expect.poll(() => user!.evaluate(el => el.isConnected)).toBe(false)
      }
      if (fresh) await releaseHistory()
      mockBridge.replyStreamed('First answer')
      await expect(panel.streamingBubble).toHaveCount(1)
      if (fresh) {
        await panel.root.locator('button[title="New chat"]').click()
        await submit('Second question')
      } else {
        await releaseHistory()
      }
      await page.evaluate(() => (window as any).releasePump())
      if (fresh) mockBridge.replyStreamed('Second answer')
      await expect(panel.agentBubbles.last()).toContainText(fresh ? 'Second answer' : 'First answer')
      await expect(panel.streamingBubble).toHaveCount(0)
      await expect(panel.agentBubbles.filter({ hasText: 'First answer' })).toHaveCount(fresh ? 0 : 1)
      const messages = (threadId: string | null) => page.evaluate(async (wanted) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('comfyui-mcp-panel-history')
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          return await new Promise<string[]>((resolve, reject) => {
            const req = db.transaction('snapshots', 'readonly').objectStore('snapshots').get('state')
            req.onsuccess = () => {
              const id = wanted ?? sessionStorage.getItem('comfyui-mcp.panel.currentThreadId')
              const thread = req.result?.threads?.find((t: any) => t.id === id)
              resolve((thread?.msgs || []).map((m: any) => m.text).filter((s: string) => / answer$/.test(s)))
            }
            req.onerror = () => reject(req.error)
          })
        } finally {
          db.close()
        }
      }, threadId)
      await expect.poll(() => messages(null)).toEqual([fresh ? 'Second answer' : 'First answer'])
      await expect.poll(() => messages(originalThread)).toEqual(['First answer'])
    })
}
