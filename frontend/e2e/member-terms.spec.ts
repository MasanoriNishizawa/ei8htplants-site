/** 会員規約のポイント条項を日英で確認する。 */
import { test, expect } from './fixtures'

test('会員規約の第9条（ポイント）は付与・利用・有効期限の内容を日英で表示する', async ({ page }) => {
  await page.goto('/official/member-terms')
  const section = page.locator('section').filter({ has: page.getByRole('heading', { name: '第9条（ポイントについて）' }) })
  await expect(section).toContainText('ポイントは3ブランド（ei8ht plants・Habitat Oides・HUE）共通で、会員だけが貯めて使えます')
  await expect(section).toContainText('最後にご購入された日から1年です')
  await page.getByRole('button', { name: 'Switch to English' }).first().click()
  const english = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Article 9 (Points)' }) })
  await expect(english).toContainText('Points are shared across the three brands')
  await expect(english).toContainText('Points expire one year after the date of your most recent purchase')
})
