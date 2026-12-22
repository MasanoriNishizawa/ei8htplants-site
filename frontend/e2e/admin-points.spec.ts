/**
 * 管理画面のポイント設定（/admin/points）の画面テスト。
 * MSW の GET・PUT /api/admin/points/settings を使い、本番データベースには接続しない。
 * 確かめること: 左メニューの「ポイント」から開ける・初期は OFF で付与率 1%・付与率を % で保存できる・
 *   範囲外の入力は保存できない・スイッチを ON にできる。
 * 購入画面でポイントを使う流れと、注文のキャンセルは、画面テストでは確かめない
 *   （購入画面のポイントの欄は会員のログインが要り、E2E の開発サーバーは会員機能が OFF。注文のキャンセルは MSW に注文が無く、
 *    page.route は MSW のサービスワーカー経由の通信に効かないため。どちらも Vitest で確かめている）。
 */
import { test, expect } from './fixtures'

test.describe('管理画面のポイント設定', () => {
  test('左メニューの「ポイント」から開くと、スイッチは OFF・付与率は 1% で表示される', async ({ page }) => {
    // 1. 管理画面のトップを開き、左メニューの「ポイント」を押す
    await page.goto('/admin')
    await page.getByRole('link', { name: 'ポイント', exact: true }).click()

    // 2. 見出し・スイッチの状態・付与率を確かめる
    await expect(page).toHaveURL(/\/admin\/points$/)
    await expect(page.getByRole('heading', { name: 'ポイント設定' })).toBeVisible()
    await expect(page.getByText('いまの状態:')).toContainText('OFF')
    await expect(page.getByLabel('付与率（%）')).toHaveValue('1')
    await expect(page.getByRole('button', { name: 'ON にする' })).toBeVisible()
  })

  test('付与率を 2.5 にして保存すると、保存の結果と現在の付与率が更新される', async ({ page }) => {
    page.on('dialog', (d) => { void d.accept() })
    await page.goto('/admin/points')
    await page.getByLabel('付与率（%）').fill('2.5')
    await page.getByRole('button', { name: '保存' }).click()
    await expect(page.getByText('付与率を保存しました。')).toBeVisible()
    await expect(page.getByText(/現在: 2\.5%/)).toBeVisible()
    await expect(page.getByLabel('付与率（%）')).toHaveValue('2.5')
  })

  test('範囲外（11）を入れると保存ボタンが無効になり、案内が出る', async ({ page }) => {
    await page.goto('/admin/points')
    await page.getByLabel('付与率（%）').fill('11')
    await expect(page.getByRole('button', { name: '保存' })).toBeDisabled()
    await expect(page.getByRole('alert')).toContainText('0〜10 の数')
  })

  test('「ON にする」を押すとスイッチが ON になり、ボタンが「OFF にする」に変わる', async ({ page }) => {
    page.on('dialog', (d) => { void d.accept() })
    await page.goto('/admin/points')
    await page.getByRole('button', { name: 'ON にする' }).click()
    await expect(page.getByText(/ポイント機能を ON にしました。/)).toBeVisible()
    await expect(page.getByText('いまの状態:')).toContainText('ON')
    await expect(page.getByRole('button', { name: 'OFF にする' })).toBeVisible()
  })
})
