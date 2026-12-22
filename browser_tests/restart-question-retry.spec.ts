import { test, expect } from './fixtures/panelTest'
import { routeWorktreeSource } from './fixtures/worktreeSource'

test('a restart retry withdraws only its own old card and sends the new answer once', async ({
  context, panel, mockBridge
}) => {
  await routeWorktreeSource(context)
  await panel.goto()
  await panel.setBridgeUrl(mockBridge.url)
  await panel.openSidebar()
  await panel.connect()
  const userMessage = mockBridge.waitForUserMessage()
  await panel.sendMessage('Restart this server')
  await userMessage
  mockBridge.emitWorking()

  const question = {
    header: 'Restart ComfyUI',
    question: 'Restart ComfyUI now?',
    options: [{ label: 'Yes, go ahead' }, { label: 'No, cancel' }]
  }
  const card = panel.root.locator('.cmcp-question')
  const old = mockBridge.command('ask_user', { ...question, ask_id: 'first' })
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(question.question)
  const next = mockBridge.command('ask_user', {
    ...question,
    question: 'Restart even if jobs are running?',
    ask_id: 'second',
    supersedes_ask_id: 'first'
  })
  await expect(card).toContainText('even if jobs are running')
  await expect(card).toHaveCount(1)
  expect((await old).ok).toBe(false)
  await card.locator('input').fill('지금 재시작')
  await card.locator('input').press('Enter')
  expect(await next).toMatchObject({ ok: true, result: '지금 재시작' })
  await expect(card).toHaveCount(0)
  mockBridge.turnDone()
})
