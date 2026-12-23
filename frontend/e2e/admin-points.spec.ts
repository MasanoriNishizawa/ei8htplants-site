/**
 * 管理画面のポイント設定（会員ページ /admin/members の折りたたみの欄）の画面テスト。
 * MSW の GET・PUT /api/admin/points/settings を使い、本番データベースには接続しない。
 * 確かめること: 会員ページの「ポイントの設定と概要」を開ける・/admin/points は会員ページへ移る・初期は OFF で付与率 1%・付与率を % で保存できる・
 *   範囲外の入力は保存できない・スイッチを ON にできる。
 * 購入画面でポイントを使う流れと、注文のキャンセルは、画面テストでは確かめない
 *   （購入画面のポイントの欄は会員のログインが要り、E2E の開発サーバーは会員機能が OFF。注文のキャンセルは MSW に注文が無く、
 *    page.route は MSW のサービスワーカー経由の通信に効かないため。どちらも Vitest で確かめている）。
 */
import { test, expect } from './fixtures'

test.describe('管理画面のポイント設定', () => {
  test('会員ページの「ポイントの設定と概要」を開くと、スイッチは OFF・付与率は 1% で表示される。左メニューに「ポイント」は無い', async ({ page }) => {
    // 1. 左メニューから会員ページを開く（独立した「ポイント」は無い）
    await page.goto('/admin')
    await expect(page.getByRole('link', { name: 'ポイント', exact: true })).toHaveCount(0)
    await page.getByRole('link', { name: '会員', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/members$/)

    // 2. 既定は閉じている。見出しを押すと開く
    await expect(page.getByLabel('付与率（%）')).toHaveCount(0)
    await page.getByRole('button', { name: /ポイントの設定と概要/ }).click()

    // 3. スイッチの状態・付与率を確かめる
    await expect(page.getByText('いまの状態:')).toContainText('OFF')
    await expect(page.getByLabel('付与率（%）')).toHaveValue('1')
    await expect(page.getByRole('button', { name: 'ON にする' })).toBeVisible()
  })

  test('昔の /admin/points は会員ページへ移り、ポイントの欄が開いた状態で出る', async ({ page }) => {
    await page.goto('/admin/points')
    await expect(page).toHaveURL(/\/admin\/members\?points=open$/)
    await expect(page.getByLabel('付与率（%）')).toHaveValue('1')
  })

  test('付与率を 2.5 にして保存すると、保存の結果と現在の付与率が更新される', async ({ page }) => {
    page.on('dialog', (d) => { void d.accept() })
    await page.goto('/admin/members?points=open')
    await page.getByLabel('付与率（%）').fill('2.5')
    await page.getByRole('button', { name: '保存' }).click()
    await expect(page.getByText('付与率を保存しました。')).toBeVisible()
    await expect(page.getByText(/現在: 2\.5%/)).toBeVisible()
    await expect(page.getByLabel('付与率（%）')).toHaveValue('2.5')
  })

  test('範囲外（11）を入れると保存ボタンが無効になり、案内が出る', async ({ page }) => {
    await page.goto('/admin/members?points=open')
    await page.getByLabel('付与率（%）').fill('11')
    await expect(page.getByRole('button', { name: '保存' })).toBeDisabled()
    await expect(page.getByRole('alert')).toContainText('0〜10 の数')
  })

  test('「ON にする」を押すとスイッチが ON になり、ボタンが「OFF にする」に変わる', async ({ page }) => {
    page.on('dialog', (d) => { void d.accept() })
    await page.goto('/admin/members?points=open')
    await page.getByRole('button', { name: 'ON にする' }).click()
    await expect(page.getByText(/ポイント機能を ON にしました。/)).toBeVisible()
    await expect(page.getByText('いまの状態:')).toContainText('ON')
    await expect(page.getByRole('button', { name: 'OFF にする' })).toBeVisible()
  })
})
