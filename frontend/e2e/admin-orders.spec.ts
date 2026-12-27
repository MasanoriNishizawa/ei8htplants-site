/**
 * 管理画面の注文一覧が、注文0件の状態でも正常に表示されることを確認する。
 * MSW の GET /api/orders は空配列を返し、本番データベースには接続しない。
 */
import { test, expect } from './fixtures'

test.describe('管理画面の注文管理', () => {
  test('/admin/orders — 注文0件でも見出し・一覧表・空状態を表示する', /**
     * 「/admin/orders」を開く、「注文管理」が画面に表示されること、「日時」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. MSW の空の注文一覧を使う管理画面を開く。
    await page.goto('/admin/orders')

    // 2. ページ見出し・一覧表・表の項目名を表示する。
    await expect(page.getByRole('heading', { name: '注文管理' })).toBeVisible()
    const table = page.getByRole('table')
    await expect(table).toBeVisible()
    await expect(table.getByRole('columnheader', { name: '日時' })).toBeVisible()
    await expect(table.getByRole('columnheader', { name: 'お名前' })).toBeVisible()
    await expect(table.getByRole('columnheader', { name: '状態' })).toBeVisible()

    // 3. 注文行がなく、0 件の案内が表示されることを確認する。
    await expect(table.locator('tbody tr')).toHaveCount(0)
    await expect(page.getByText('注文がありません。')).toBeVisible()
  })
  test('/admin/orders — 引換番号で探すと該当の注文だけが残り、該当なしの案内も出る', async ({ page }) => {
    // 1. 注文一覧の API を、イベント受け取り 2 件と通常発送 1 件に差し替える（MSW の既定は 0 件）
    const base = { customer_email: 'a@example.com', customer_phone: '', postal_code: '', prefecture: '', city: '', address_line1: '', address_line2: null, note: null, subtotal: 1000, shipping_fee: 0, total: 1000, status: 'paid', square_payment_id: null, carrier: null, tracking_number: null, created_at: '2026-10-28T03:00:00Z' }
    // MSW（Service Worker）が先に応答するので、page.route ではなく、ページ内の fetch を包んで差し替える
    const orders = [
      { ...base, id: 'o1', customer_name: '鈴木 一郎', delivery_method: 'event', pickup_code: 'K7M2QX' },
      { ...base, id: 'o2', customer_name: '佐藤 次郎', delivery_method: 'event', pickup_code: 'ABCD1234EFGH5678' },
      { ...base, id: 'o3', customer_name: '山田 花子', delivery_method: 'shipping', pickup_code: null },
    ]
    await page.addInitScript((data) => {
      const original = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
        if (method === 'GET' && new URL(url, location.origin).pathname === '/api/orders') {
          return Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } }))
        }
        return original(input, init)
      }
    }, orders)
    await page.goto('/admin/orders')
    const table = page.getByRole('table')
    await expect(table.locator('tbody tr')).toHaveCount(3)

    // 2. 小文字で入力すると該当の 1 件だけになり、件数が出る
    const search = page.getByLabel('引換番号で探す')
    await search.fill('k7m2')
    await expect(table.locator('tbody tr')).toHaveCount(1)
    await expect(table.getByText('鈴木 一郎')).toBeVisible()
    await expect(page.getByText('1 件')).toBeVisible()

    // 3. 該当なしの案内が出て、消すと全件に戻る
    await search.fill('ZZZZZZ')
    await expect(page.getByText('該当する注文がありません。')).toBeVisible()
    await search.fill('')
    await expect(table.locator('tbody tr')).toHaveCount(3)
  })
})
