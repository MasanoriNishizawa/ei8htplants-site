import { test, expect } from './fixtures'

test.describe('Shop', () => {
  test('商品一覧が表示される', /**
     * 「/official/shop」を開く、「Habitat Style Pot S」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ショップを開き、商品一覧のカードが表示されることを確認する。
    await page.goto('/official/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
  })

  test('商品価格が表示される', /**
     * 「/official/shop」を開く、「3,800」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品一覧で商品価格が表示されることを確認する。
    await page.goto('/official/shop')
    await expect(page.getByText(/3,800/)).toBeVisible()
  })

  test('商品をクリックすると詳細ページに遷移する', /**
     * 「/official/shop」を開く、「Habitat Style Pot S」をクリックする、URLが「\/official\/shop\/」になること、「Habitat Style Pot S」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品一覧から商品詳細へ移動する
    await page.goto('/official/shop')
    // 2. 詳細 URL と商品見出しが表示されることを確かめる
    await page.getByText('Habitat Style Pot S').first().click()
    await expect(page).toHaveURL(/\/official\/shop\//)
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
  })

  // 商品詳細ページに「カートに入れる」ボタンが表示されることを確認
  // MOCK_PRODUCTS の p-1（Habitat Style Pot S、stock=5）を使用
  test('商品詳細ページに「カートに入れる」ボタンが表示される', /**
     * 「/official/shop/p-1」を開く、「カートに入れる」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 在庫のある商品の詳細ページを開き、カート追加ボタンが表示されることを確認する。
    await page.goto('/official/shop/p-1')
    // ShopProduct コンポーネントの「カートに入れる」ボタンが表示されること
    await expect(page.getByRole('button', { name: /カートに入れる/ })).toBeVisible()
  })

  // 品切れ商品（stock=0）の詳細ページに「現在売り切れです」が表示されることを確認
  // data.ts に追加した p-sold-out（Habitat Style Pot L, stock=0）を使用
  test('品切れ商品の詳細ページに「現在売り切れです」が表示される', /**
     * 「/official/shop/p-sold-out」を開く、「現在売り切れです」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 品切れ商品の詳細ページを開き、売り切れ案内が表示されることを確認する。
    await page.goto('/official/shop/p-sold-out')
    // ShopProduct コンポーネントは stock===0 のとき「現在売り切れです」を表示する
    await expect(page.getByText('現在売り切れです')).toBeVisible()
  })

  // 品切れ商品では「カートに入れる」ボタンが表示されないことを確認
  // ShopProduct は soldOut===true のとき購入ボタンブロック全体を非表示にする
  test('品切れ商品では「カートに入れる」ボタンが表示されない', /**
     * 「/official/shop/p-sold-out」を開く、「現在売り切れです」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 品切れ商品の詳細を開き、売り切れ案内とカート追加ボタンが存在しないことを確認する。
    await page.goto('/official/shop/p-sold-out')
    // 「現在売り切れです」テキストが表示されること
    await expect(page.getByText('現在売り切れです')).toBeVisible()
    // stock===0 のときカートボタンは DOM に存在しない（非表示ではなく未描画）
    await expect(page.getByRole('button', { name: /カートに入れる/ })).not.toBeAttached()
  })
  // 売り切れ商品の再入荷通知フォーム。モックの POST /api/restock-subscriptions は形式が正しければ成功を返す
  test('売り切れ商品で再入荷通知を登録すると完了表示になる', async ({ page }) => {
    // 1. 売り切れ商品を開き、形式の違うメールを送るとエラーが出る
    await page.goto('/official/shop/p-sold-out')
    await page.getByLabel('メールアドレス').fill('bad')
    await page.getByRole('button', { name: '再入荷を知らせる' }).click()
    await expect(page.getByRole('alert')).toContainText('メールアドレスの形式')
    // 2. 正しいメールを送ると完了表示に変わる
    await page.getByLabel('メールアドレス').fill('me@example.com')
    await page.getByRole('button', { name: '再入荷を知らせる' }).click()
    await expect(page.getByRole('status')).toContainText('確認メールを送りました')
  })

  // 並び替え・在庫ありのみ・お気に入りだけ（URL クエリに反映される）
  test('並び替え・在庫ありのみ・お気に入りだけが URL に反映され一覧が変わる', async ({ page }) => {
    await page.goto('/official/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    // 1. 価格の高い順にすると、最初の商品が最も高い売り切れ商品（9,800 円）になる
    await page.getByRole('combobox').selectOption('priceDesc')
    await expect(page).toHaveURL(/sort=priceDesc/)
    await expect(page.locator('a[href^="/official/shop/p-"]').first()).toHaveAttribute('href', '/official/shop/p-sold-out')
    // 2. 在庫ありのみにすると売り切れ商品が消える
    await page.getByRole('checkbox', { name: '在庫ありのみ表示' }).click()
    await expect(page).toHaveURL(/instock=1/)
    await expect(page.locator('a[href="/official/shop/p-sold-out"]')).toHaveCount(0)
    // 3. お気に入りが無い状態でお気に入りだけにすると 0 件の案内が出る
    await page.getByRole('checkbox', { name: 'お気に入りだけ表示' }).click()
    await expect(page).toHaveURL(/fav=1/)
    await expect(page.getByText('条件に合う商品はありません。')).toBeVisible()
    // 4. お気に入りを外してハートを押し、お気に入りだけで 1 件だけ出る
    await page.getByRole('checkbox', { name: 'お気に入りだけ表示' }).click()
    await page.getByRole('button', { name: 'Habitat Style Pot S をお気に入りに追加' }).click()
    await page.getByRole('checkbox', { name: 'お気に入りだけ表示' }).click()
    await expect(page.locator('a[href^="/official/shop/p-"]')).toHaveCount(1)
    await expect(page).toHaveURL(/\/official\/shop\?/)
  })

  // 再入荷通知の確認ページ（確認メールのリンクの行き先）。開いただけでは確定せず、ボタンを押したときだけ送る。
  // モックは token=valid だけ成功、それ以外は 404
  test('確認ページを token=valid で開き、ボタンを押すと登録完了の表示になる', async ({ page }) => {
    await page.goto('/official/restock-confirm?token=valid')
    await expect(page.getByText('この内容で再入荷通知を登録しますか')).toBeVisible()
    await page.getByRole('button', { name: '再入荷通知を登録する' }).click()
    await expect(page.getByRole('status')).toContainText('モックの鉢の再入荷通知を登録しました')
    await expect(page.getByRole('link', { name: /Shop 一覧に戻る/ })).toBeVisible()
  })

  test('確認ページを不正な token で開いてボタンを押すと、無効の文言になる', async ({ page }) => {
    await page.goto('/official/restock-confirm?token=invalid')
    await page.getByRole('button', { name: '再入荷通知を登録する' }).click()
    await expect(page.getByRole('alert')).toContainText('リンクが無効です。確認メールをもう一度ご請求ください。')
  })

  test('確認ページを token なしで開くと、ボタンはなく無効の文言になる', async ({ page }) => {
    await page.goto('/official/restock-confirm')
    await expect(page.getByRole('alert')).toContainText('リンクが無効です')
    await expect(page.getByRole('button', { name: '再入荷通知を登録する' })).toHaveCount(0)
  })
})
