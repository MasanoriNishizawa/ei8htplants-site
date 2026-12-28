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

  // 売り切れ（在庫 0）の商品は金額を出さない。一覧・商品ページ・在庫がある商品との違いを確認する
  test('売り切れ商品は一覧にも商品ページにも金額が出ず、在庫がある商品には出る', async ({ page }) => {
    // 1. 一覧: 在庫がある商品（3,800 円）には金額が出て、売り切れ商品（9,800 円）には出ない
    await page.goto('/official/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(page.getByText('¥3,800')).toBeVisible()
    await expect(page.getByText('¥9,800')).toHaveCount(0)
    // 2. 売り切れ商品のページ: 金額と税の注記が出ず、「現在売り切れです」は出る
    await page.goto('/official/shop/p-sold-out')
    await expect(page.getByText('現在売り切れです')).toBeVisible()
    await expect(page.getByText('¥9,800')).toHaveCount(0)
    await expect(page.getByText('税込・送料別')).toHaveCount(0)
    // 3. 在庫がある商品のページ: 金額と税の注記が出る
    await page.goto('/official/shop/p-1')
    await expect(page.getByText('¥3,800').first()).toBeVisible()
    await expect(page.getByText('税込・送料別').first()).toBeVisible()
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

// ブランド別ショップ（ei8ht plants）。モックの商品のうち brands に ei8htplants を含むものだけが並ぶ
test.describe('ブランド別ショップ（/ei8htplants/shop）', () => {
  test('/ei8htplants/shop が開き、ei8ht plants の商品が表示され、詳細へのリンクもブランドのパスになる', /**
     * 「/ei8htplants/shop」を開き、ei8htplants の商品が並び、商品の詳細リンクが /ei8htplants/shop/ 配下であることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドのショップを開き、ei8htplants の商品が表示されることを確認する。
    await page.goto('/ei8htplants/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    // 2. 商品を押すと、公式ではなくブランドのパスの詳細へ移ることを確認する。
    await page.getByText('Habitat Style Pot S').first().click()
    await expect(page).toHaveURL(/\/ei8htplants\/shop\//)
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
  })

  test('ei8ht plants ブランドページの「オンラインストアへ」と Header の Shop が /ei8htplants/shop を指す', /**
     * 「/ei8htplants」を開き、「オンラインストアへ」と Header の「Shop」のリンク先が /ei8htplants/shop であることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドホームを開く
    await page.goto('/ei8htplants')
    // 2. 本文の案内リンクとヘッダーのナビのリンク先を確認する（公式の /official/shop ではない）
    await expect(page.getByRole('link', { name: /オンラインストアへ|Visit the online store/ }).first()).toHaveAttribute('href', '/ei8htplants/shop')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' }).getByRole('link', { name: 'Shop' })).toHaveAttribute('href', '/ei8htplants/shop')
  })

  test('ei8ht plants のショップから購入手続きへ進むと /ei8htplants/shop/checkout が開く', /**
     * 「/ei8htplants/shop/checkout」を直接開いても画面が表示される（ルートが存在する）ことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 購入手続きを開く（カートが空でも 404 にならず、URL がそのまま残る）
    await page.goto('/ei8htplants/shop/checkout')
    await expect(page).toHaveURL(/\/ei8htplants\/shop\/checkout/)
    await expect(page.getByText('404')).toHaveCount(0)
  })
})

test.describe('ブランド別ショップのカートとチャットボタン', () => {
  test('/ei8htplants/shop で商品を追加し、カートボタンを実際に押すと /ei8htplants/shop/checkout へ進める', /**
     * 商品詳細で「カートに入れる」を押し、右下のカートボタンをクリックして購入手続きへ進めることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドのショップの商品詳細を開き、カートに入れる
    await page.goto('/ei8htplants/shop/p-1')
    await page.getByRole('button', { name: /カートに入れる/ }).click()
    // 2. 右下のカートボタンが出て、チャットボタンに隠れず実際にクリックできる（クリックが別要素に遮られると失敗する）
    const cart = page.getByRole('link', { name: /カート \(1\)/ })
    await expect(cart).toBeVisible()
    await cart.click()
    // 3. ブランド配下のカートページへ進み、購入手続きへ進むボタンでチェックアウトへ移る
    await expect(page).toHaveURL(/\/ei8htplants\/shop\/cart$/)
    await page.getByRole('link', { name: /購入手続きへ進む|Proceed to Checkout/ }).click()
    await expect(page).toHaveURL(/\/ei8htplants\/shop\/checkout/)
  })

  test('/ei8htplants/shop 配下ではチャットボタンが出ず、ブランドホームでは出る', /**
     * ショップ一覧・詳細ではチャットボタン（/official/chat へのリンク）が無く、/ei8htplants では有ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    /** チャットボタン（チャットページへのリンク） */
    const chat = page.locator('a[href="/official/chat"].chat-fab')
    // 1. ショップ一覧
    await page.goto('/ei8htplants/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(chat).toHaveCount(0)
    // 2. 商品詳細
    await page.goto('/ei8htplants/shop/p-1')
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
    await expect(chat).toHaveCount(0)
    // 3. 比較用: ブランドホームには出る
    await page.goto('/ei8htplants')
    await expect(chat).toHaveCount(1)
  })
})

// Habitat Oides・HUE のショップは ei8htplants.com 上の /habitatoides/shop・/hue/shop に一本化した（カートを全ブランドで共有するため）
// モックの商品: p-1（Habitat Style Pot S）は ei8htplants と habitat-oides、p-2（Habitat Style Pot M）は ei8htplants と hue
test.describe('ブランド別ショップ（ei8htplants.com 上の /habitatoides/shop・/hue/shop）', () => {
  test('/habitatoides/shop が開き、Habitat Oides の商品だけが表示され、詳細リンクも /habitatoides/shop 配下になる', /**
     * 「/habitatoides/shop」を開き、p-1 だけが並び（HUE の p-2 は出ない）、商品を押すと /habitatoides/shop/p-1 へ進めることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドのショップを開き、habitat-oides の商品だけが表示されることを確認する。
    await page.goto('/habitatoides/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot M')).toHaveCount(0)
    // 2. 商品を押すと、ブランドのパスの詳細へ移る。
    await page.getByText('Habitat Style Pot S').first().click()
    await expect(page).toHaveURL(/\/habitatoides\/shop\/p-1$/)
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
  })

  test('/hue/shop が開き、HUE の商品だけが表示され、詳細リンクも /hue/shop 配下になる', /**
     * 「/hue/shop」を開き、p-2 だけが並び（Habitat Oides の p-1 は出ない）、商品を押すと /hue/shop/p-2 へ進めることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドのショップを開き、hue の商品だけが表示されることを確認する。
    await page.goto('/hue/shop')
    await expect(page.getByText('Habitat Style Pot M')).toBeVisible()
    await expect(page.getByText('Habitat Style Pot S')).toHaveCount(0)
    // 2. 商品を押すと、ブランドのパスの詳細へ移る。
    await page.getByText('Habitat Style Pot M').first().click()
    await expect(page).toHaveURL(/\/hue\/shop\/p-2$/)
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot M' })).toBeVisible()
  })

  test('別ブランドの商品の詳細（/habitatoides/shop/p-2）は「見つかりません」になる', /**
     * HUE の商品 p-2 を Habitat Oides のショップの URL で開くと、商品が見つからない表示になりカート追加ボタンが出ないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/habitatoides/shop/p-2')
    await expect(page.getByText('商品が見つかりません。')).toBeVisible()
    await expect(page.getByRole('button', { name: /カートに入れる/ })).toHaveCount(0)
  })

  for (const [base, id, name] of [['/habitatoides/shop', 'p-1', 'Habitat Style Pot S'], ['/hue/shop', 'p-2', 'Habitat Style Pot M']] as const) {
    test(`${base} で商品を追加し、カートボタンを実際に押すと ${base}/checkout へ進める`, /**
       * 商品詳細で「カートに入れる」を押し、右下のカートボタンをクリックして、そのブランドの購入手続きへ進めることを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      // 1. 商品詳細を開き、カートに入れる
      await page.goto(`${base}/${id}`)
      await expect(page.getByRole('heading', { name })).toBeVisible()
      await page.getByRole('button', { name: /カートに入れる/ }).click()
      // 2. 右下のカートボタンを実際に押せる（別の要素に遮られると失敗する）
      const cart = page.getByRole('link', { name: /カート \(1\)/ })
      await expect(cart).toBeVisible()
      await cart.click()
      // 3. ブランド配下のカートページへ進み、購入手続きへ進むボタンでチェックアウトへ移る
      await expect(page).toHaveURL(new RegExp(`${base}/cart$`))
      await page.getByRole('link', { name: /購入手続きへ進む|Proceed to Checkout/ }).click()
      await expect(page).toHaveURL(new RegExp(`${base}/checkout$`))
      await expect(page.getByText('404')).toHaveCount(0)
    })
  }

  test('/habitatoides/shop・/hue/shop の購入手続きと注文完了のルートが存在する（404 にならない）', /**
     * 4 本のルート（checkout・order/complete をブランドごと）を直接開き、URL が残り 404 の表示が出ないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    for (const path of ['/habitatoides/shop/cart', '/habitatoides/shop/checkout', '/habitatoides/shop/order/complete', '/hue/shop/cart', '/hue/shop/checkout', '/hue/shop/order/complete']) {
      await page.goto(path)
      await expect(page).toHaveURL(new RegExp(`${path}$`))
      await expect(page.getByRole('heading', { name: 'お探しのページは見つかりませんでした。' })).toHaveCount(0)
    }
  })

  test('/hue/shop で入れたカートは、/habitatoides/shop に移っても残る（カートは全ブランドで共有）', /**
     * HUE のショップで p-2 をカートに入れ、Habitat Oides のショップを開き直しても、カートボタンの数が 1 のまま残ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. HUE のショップで商品をカートに入れる
    await page.goto('/hue/shop/p-2')
    await page.getByRole('button', { name: /カートに入れる/ }).click()
    await expect(page.getByRole('link', { name: /カート \(1\)/ })).toBeVisible()
    // 2. Habitat Oides のショップへ移る（ページを開き直す）。カートの数が残っている
    await page.goto('/habitatoides/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    // 一覧ページのカートボタンは英語表記（Cart 1）で出るため、日本語表記（カート (1)）との両方を許す
    const cart = page.getByRole('link', { name: /カート \(1\)|Cart 1/ })
    await expect(cart).toBeVisible()
    // 3. そのカートボタンは Habitat Oides のカートページへ進む
    await cart.click()
    await expect(page).toHaveURL(/\/habitatoides\/shop\/cart$/)
  })

  test('ブランド別ショップ（/habitatoides/shop・/hue/shop）の配下ではチャットボタンが出ない', /**
     * 4 つの画面（各ブランドの一覧・詳細）でチャットボタン（/official/chat へのリンク）が無いことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    /** チャットボタン（チャットページへのリンク） */
    const chat = page.locator('a[href="/official/chat"].chat-fab')
    for (const [path, name] of [
      ['/habitatoides/shop', 'Habitat Style Pot S'], ['/habitatoides/shop/p-1', 'Habitat Style Pot S'],
      ['/hue/shop', 'Habitat Style Pot M'], ['/hue/shop/p-2', 'Habitat Style Pot M'],
    ] as const) {
      await page.goto(path)
      await expect(page.getByText(name).first()).toBeVisible()
      await expect(chat).toHaveCount(0)
    }
    // 比較用: ブランドのホーム（/ei8htplants）には出る（/hue は専用ドメインへ転送するようになったため使わない）
    await page.goto('/ei8htplants')
    await expect(chat).toHaveCount(1)
  })
})

// モックの API（MSW）が本番と同じく、ブランド指定を検証すること
test.describe('モックの GET /api/products の brand', () => {
  /**
   * 指定の brand で GET /api/products を呼び、ステータスと件数を返す。
   * @param page ページ（同じオリジンの MSW が応答する）
   * @param brand brand クエリの値
   * @returns ステータスコードと、200 のときの商品 id の一覧
   */
  async function fetchByBrand(page: import('@playwright/test').Page, brand: string) {
    return page.evaluate(async (b) => {
      const res = await fetch(`/api/products?brand=${encodeURIComponent(b)}`)
      const body = res.ok ? ((await res.json()) as { id: string }[]) : []
      return { status: res.status, ids: body.map((p) => p.id) }
    }, brand)
  }

  test('3 つのブランド以外の値は 422、hue は hue の商品だけを返す', /**
     * brand=hue は 200 で p-2 だけ、brand=unknown は 422 になることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべてのアサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. MSW が動いているページを開く
    await page.goto('/official/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    // 2. 不正なブランドは 422
    expect((await fetchByBrand(page, 'unknown')).status).toBe(422)
    // 3. 正しいブランドはそのブランドの商品だけ
    const hue = await fetchByBrand(page, 'hue')
    expect(hue.status).toBe(200)
    expect(hue.ids).toEqual(['p-2'])
  })

  test('brand= が空文字なら 422、brand を省くと全件を返す', /**
     * ?brand=（空文字）は 422、クエリ省略は全商品（3 件）が返ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべてのアサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. MSW が動いているページを開く
    await page.goto('/official/shop')
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
    // 2. 空文字は 422
    expect((await fetchByBrand(page, '')).status).toBe(422)
    // 3. クエリ省略は全件（brands を持たない商品も含めた全部）
    const all = await page.evaluate(async () => {
      const res = await fetch('/api/products')
      return { status: res.status, ids: ((await res.json()) as { id: string }[]).map((p) => p.id) }
    })
    expect(all.status).toBe(200)
    expect(all.ids).toEqual(expect.arrayContaining(['p-1', 'p-2', 'p-sold-out']))
  })
})
