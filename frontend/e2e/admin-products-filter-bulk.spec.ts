import { test, expect } from './fixtures'

// 管理画面の商品管理: 在庫・カテゴリーの絞り込みと、公開・非公開の一括設定（E2E-AK）
// MSW のモック（モックの商品は 在庫 5・3 の公開中 2 点と、在庫 0 の 1 点。カテゴリーはすべて未設定）。
// 状態はページを読み込み直すと初期に戻るので、テスト同士は影響しない。

test.describe('商品管理の絞り込みと一括公開', () => {
  test('/admin/products — 在庫なしで絞ると売り切れの商品だけが出て、件数が出る。「すべて」に戻すと全件に戻る', /**
     * 在庫の選択欄を「在庫なし（売り切れ）」にして表示と件数を確かめ、「すべて」に戻す。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品管理を開き、3 件とも出ていることを確認する。
    await page.goto('/admin/products')
    await expect(page.getByRole('checkbox', { name: '「Habitat Style Pot S」を選ぶ' })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: '「Habitat Style Pot M」を選ぶ' })).toBeVisible()
    // 2. 在庫なしで絞る。
    await page.getByLabel('在庫', { exact: true }).selectOption('out')
    await expect(page.getByRole('checkbox', { name: '「Habitat Style Pot L (Sold Out)」を選ぶ' })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: '「Habitat Style Pot S」を選ぶ' })).toHaveCount(0)
    await expect(page.getByText('1 件（全 3 件）')).toBeVisible()
    // 3. カテゴリーの「アガベ」を足すと、該当なしの案内になる（モックの商品はカテゴリー未設定）。
    await page.getByLabel('カテゴリー', { exact: true }).selectOption('アガベ')
    await expect(page.getByText('該当する商品がありません。')).toBeVisible()
    // 4. 両方「すべて」に戻すと全件に戻り、件数の表示が消える。
    await page.getByLabel('在庫', { exact: true }).selectOption('all')
    await page.getByLabel('カテゴリー', { exact: true }).selectOption('all')
    await expect(page.getByRole('checkbox', { name: '「Habitat Style Pot S」を選ぶ' })).toBeVisible()
    await expect(page.getByText(/件（全/)).toHaveCount(0)
  })

  test('/admin/products — 商品を選んで「非公開にする」を確認すると、一覧が非公開になり成功の文言が出て選択が解除される', /**
     * 1 件を選び、確認ダイアログを承認して一括で非公開にする。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 確認ダイアログ（window.confirm）の文言を控えて承認する。
    let confirmText = ''
    page.on('dialog', (d) => { confirmText = d.message(); void d.accept() })
    // 2. 商品を 1 件選ぶと帯が出る。
    await page.goto('/admin/products')
    await page.getByRole('checkbox', { name: '「Habitat Style Pot S」を選ぶ' }).check()
    await expect(page.getByText('1 件を選んでいます')).toBeVisible()
    // 3. 「非公開にする」を押す。
    await page.getByRole('button', { name: '非公開にする' }).click()
    // 4. 成功の文言・一覧の状態・選択の解除を確認する。
    await expect(page.getByRole('status')).toContainText('1 件を非公開にしました')
    expect(confirmText).toContain('1 件')
    await expect(page.getByRole('button', { name: /「Habitat Style Pot S」の公開状態を切り替える（いまは非公開）/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /「Habitat Style Pot M」の公開状態を切り替える（いまは公開中）/ })).toBeVisible()
    await expect(page.getByText(/件を選んでいます/)).toHaveCount(0)
  })

  test('/admin/products — 確認ダイアログで取り消すと、公開状態は変わらず選択も残る', /**
     * 確認を取り消し、一覧が変わらないことを確かめる。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 確認ダイアログを取り消す。
    page.on('dialog', (d) => { void d.dismiss() })
    await page.goto('/admin/products')
    await page.getByRole('checkbox', { name: '「Habitat Style Pot S」を選ぶ' }).check()
    await page.getByRole('button', { name: '非公開にする' }).click()
    // 2. 公開中のままで、選択も残る。
    await expect(page.getByRole('button', { name: /「Habitat Style Pot S」の公開状態を切り替える（いまは公開中）/ })).toBeVisible()
    await expect(page.getByText('1 件を選んでいます')).toBeVisible()
    await expect(page.getByRole('status')).toHaveCount(0)
  })
})
