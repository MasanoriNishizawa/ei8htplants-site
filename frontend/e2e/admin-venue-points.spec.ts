/**
 * 管理画面の会場ポイント（/admin/venue-points）の画面テスト。
 * カメラの読み取りは、ヘッドレスブラウザに本物のカメラも会員証の QR も無いため、E2E では確かめない
 * （読み取り・付与・取り消しの流れは Vitest で、読み取りの部品を差し替えて確かめている）。
 * ここでは、左メニューの「会場ポイント」から画面が開き、「QR を読み取る」ボタンと付与の一覧が出ることだけを確かめる。
 */
import { test, expect } from './fixtures'

test.describe('管理画面の会場ポイント', () => {
  test('左メニューの「会場ポイント」から開くと、「QR を読み取る」ボタンと付与の一覧が出る', async ({ page }) => {
    await page.goto('/admin')
    await page.getByRole('link', { name: '会場ポイント', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/venue-points$/)
    await expect(page.getByRole('heading', { name: '会場ポイント' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'QR を読み取る' })).toBeVisible()
    await expect(page.getByText('まだ付与はありません。')).toBeVisible()
  })
})
