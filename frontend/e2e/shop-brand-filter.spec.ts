import { test, expect } from './fixtures'

/**
 * 公式ショップのブランドのチェックボックス（絞り込み）の画面テスト。
 * モックの商品: Pot S = ei8ht plants + Habitat Oides、Pot M = ei8ht plants + HUE、Pot L (Sold Out) = ei8ht plants だけ
 */
test.describe('ショップのブランド絞り込み', () => {
  test('3 つのチェックボックスが出て、初期は全部オフで全商品が出る', /**
     * 「/official/shop」を開き、ブランドのチェックボックス 3 つがオフで、3 商品が出ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ショップを開く
    await page.goto('/official/shop')
    await expect(page.getByRole('heading', { name: '商品一覧' })).toBeVisible()
    // 2. チェックは全部オフ・商品は全部出る
    for (const n of ['ei8ht plants', 'Habitat Oides', 'HUE']) {
      await expect(page.getByRole('checkbox', { name: n, exact: true })).not.toBeChecked()
    }
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot L (Sold Out)')).toBeVisible()
  })

  test('HUE を選ぶと HUE の商品だけになり、URL に ?brand=hue が付く', /**
     * HUE のチェックを入れると Pot M だけが出て、URL に brand=hue が付くことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop')
    // 商品の取得が終わってから操作する（取得前に押すと、描画し直しで状態が戻ることがある）
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await page.getByRole('checkbox', { name: 'HUE', exact: true }).click()
    await expect(page).toHaveURL(/brand=hue/)
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot S')).toHaveCount(0)
    await expect(page.getByText('Habitat Style Pot L (Sold Out)')).toHaveCount(0)
  })

  test('複数選ぶとどれかに入っている商品が出て、「選択を解除」で全商品に戻る', /**
     * HUE と Habitat Oides を選ぶと Pot S・Pot M が出て、解除すると 3 商品に戻ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop')
    // 商品の取得が終わってから操作する（取得前に押すと、描画し直しで状態が戻ることがある）
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    // check() は押した直後の状態を見るので使わない（URL 更新が遅れて描画されるため、click のあとに toBeChecked で待つ）
    await page.getByRole('checkbox', { name: 'HUE', exact: true }).click()
    await expect(page.getByRole('checkbox', { name: 'HUE', exact: true })).toBeChecked()
    await page.getByRole('checkbox', { name: 'Habitat Oides', exact: true }).click()
    await expect(page.getByRole('checkbox', { name: 'Habitat Oides', exact: true })).toBeChecked()
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot L (Sold Out)')).toHaveCount(0)
    // 解除すると全商品に戻り、?brand= が消える
    await page.getByRole('button', { name: '選択を解除' }).click()
    await expect(page.getByText('Habitat Style Pot L (Sold Out)')).toBeVisible()
    await expect(page).not.toHaveURL(/brand=/)
  })

  test('URL に ?brand= を付けて開くと、チェックが入った状態で絞り込まれる（知らない値は無視）', /**
     * 「/official/shop?brand=habitat-oides&brand=zzz」を開き、Habitat Oides だけが選択済みで Pot S だけが出ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop?brand=habitat-oides&brand=zzz')
    await expect(page.getByRole('checkbox', { name: 'Habitat Oides', exact: true })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: 'HUE', exact: true })).not.toBeChecked()
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot M')).toHaveCount(0)
  })

  test('条件に合う商品が無いときは案内を出し、「選択を解除」で戻れる', /**
     * 「?brand=hue&fav=1」（お気に入りが 0 件）を開き、案内と「選択を解除」が 2 か所に出ること、下のボタンでブランドだけ外れることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. お気に入りだけ表示 + HUE を選ぶ（お気に入りが 0 件なので条件に合う商品は無い）
    await page.goto('/official/shop?brand=hue&fav=1')
    await expect(page.getByText('条件に合う商品はありません。')).toBeVisible()
    // 2. 0 件のときは「選択を解除」が 2 か所に出る。下の案内側を押すとブランドだけ外れる
    const clears = page.getByRole('button', { name: '選択を解除' })
    await expect(clears).toHaveCount(2)
    await clears.nth(1).click()
    await expect(page).not.toHaveURL(/brand=/)
    await expect(page).toHaveURL(/fav=1/)
  })

  test('商品ページのリンクから一覧に戻ると、選んだブランドが復元される', /**
     * HUE を選んで Pot M を開き、「Shop」のリンクから戻ると HUE が選択されたままになることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop')
    // 商品の取得が終わってから操作する（取得前に押すと、描画し直しで状態が戻ることがある）
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await page.getByRole('checkbox', { name: 'HUE', exact: true }).click()
    await page.getByText('Habitat Style Pot M').first().click()
    await expect(page).toHaveURL(/\/official\/shop\/p-2/)
    // 商品ページに、商品のブランド名が出る
    await expect(page.getByText('ei8ht plants・HUE')).toBeVisible()
    await page.getByRole('link', { name: '← Shop 一覧に戻る' }).click()
    await expect(page).toHaveURL(/brand=hue/)
    await expect(page.getByRole('checkbox', { name: 'HUE', exact: true })).toBeChecked()
  })

  test('旧ブランド別ショップ（/hue/shop）は公式ショップへ転送され、HUE のチェックが入った状態でブランドのチェックボックスが出る', /**
     * 「/hue/shop」を開き、/official/shop?brand=hue に着き、ブランドのチェックが 3 つ出て HUE だけが入り、見出しが「商品一覧」であることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/hue/shop')
    await expect(page).toHaveURL(/\/official\/shop\?brand=hue$/)
    await expect(page.getByRole('heading', { name: '商品一覧' })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: 'HUE', exact: true })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: 'ei8ht plants', exact: true })).not.toBeChecked()
    await expect(page.getByRole('checkbox', { name: 'Habitat Oides', exact: true })).not.toBeChecked()
  })
})
