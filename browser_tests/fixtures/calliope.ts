import type { Page } from '@playwright/test'

export const setCalliope = (page: Page, on: boolean) => page.evaluate(async (value) => {
  // @ts-expect-error - ComfyUI runtime module
  const { app } = await import('/scripts/app.js')
  await app.ui.settings.setSettingValue('comfyui-mcp.featureFlag.calliope', value)
}, on)

/** Calliope is off by default. */
export const turnOnCalliope = (page: Page) => setCalliope(page, true)
