/** 会員規約のポイント条項を日英で確認する。 */
import { test, expect } from './fixtures'

test('会員規約はポイント制度が未開始であることを日英で表示する', async ({ page }) => {
  await page.goto('/official/member-terms')
  const section = page.locator('section').filter({ has: page.getByRole('heading', { name: '第9条（ポイントについて）' }) })
  await expect(section).toContainText('現在、ポイント制度は始まっていません')
  await expect(section).toContainText('完了日の翌日を1日目として数え')
  await page.getByRole('button', { name: 'Switch to English' }).first().click()
  const english = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Article 9 (Points)' }) })
  await expect(english).toContainText('The points program has not started yet')
  await expect(english).toContainText('Counting the day after delivery or handover as day one')
})
