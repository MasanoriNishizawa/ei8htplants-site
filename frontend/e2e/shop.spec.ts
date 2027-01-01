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
    // 1. 価格の高い順にしても、最も高い売り切れ商品（9,800 円）は先頭でなく最後に並ぶ
    await page.getByRole('combobox').selectOption('priceDesc')
    await expect(page).toHaveURL(/sort=priceDesc/)
    await expect(page.locator('a[href^="/official/shop/p-"]').last()).toHaveAttribute('href', '/official/shop/p-sold-out')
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

// ブランド別ショップは公式ショップ（/official/shop）に統合した（ショップ統合 段階 1・2）。
// モックの商品: p-1（Habitat Style Pot S）は ei8htplants と habitat-oides、p-2（Habitat Style Pot M）は ei8htplants と hue
test.describe('ei8ht plants のサイトから公式ショップへのリンク', () => {
  test('ei8ht plants ブランドページの「オンラインストアへ」と Header の Shop が、公式ショップの ei8ht plants のチェック付きを指す', /**
     * 「/ei8htplants」を開き、「オンラインストアへ」と Header の「Shop」のリンク先が /official/shop?brand=ei8htplants であることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ブランドホームを開く
    await page.goto('/ei8htplants')
    // 2. 本文の案内リンクとヘッダーのナビのリンク先を確認する（旧 /ei8htplants/shop ではない）
    await expect(page.getByRole('link', { name: /オンラインストアへ|Visit the online store/ }).first()).toHaveAttribute('href', '/official/shop?brand=ei8htplants')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' }).getByRole('link', { name: 'Shop' })).toHaveAttribute('href', '/official/shop?brand=ei8htplants')
  })

  test('Header の Shop を押すと公式ショップが開き、ei8ht plants のチェックが入った状態で商品が並ぶ', /**
     * 「/ei8htplants」の Header の Shop を押し、URL とチェックボックスの状態、表示される商品を確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/ei8htplants')
    await page.getByRole('navigation', { name: 'ei8ht plants' }).getByRole('link', { name: 'Shop' }).click()
    await expect(page).toHaveURL(/\/official\/shop\?brand=ei8htplants$/)
    await expect(page.getByRole('checkbox', { name: 'ei8ht plants', exact: true })).toBeChecked()
    await expect(page.getByText('Habitat Style Pot S')).toBeVisible()
  })
})

test.describe('旧ブランド別ショップの URL は公式ショップへ転送される', () => {
  /** 旧 URL の入り口。brand は公式ショップの絞り込みの値（habitatoides だけ habitat-oides） */
  const BRANDS = [['ei8htplants', 'ei8htplants'], ['habitatoides', 'habitat-oides'], ['hue', 'hue']] as const

  for (const [slug, brand] of BRANDS) {
    test(`E2E-LS-01: /${slug}/shop は /official/shop?brand=${brand} に着き、そのブランドのチェックが入る（元の brand は捨て、他のクエリは残る）`, /**
       * 旧一覧を開き、公式ショップの URL・チェックの状態・クエリの引き継ぎを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      // 1. 別ブランドの brand と utm_source を付けて開く
      await page.goto(`/${slug}/shop?brand=ei8htplants&brand=hue&utm_source=ig`)
      // 2. 公式ショップの URL（固定の brand が先頭・元の brand は無い・utm_source は残る）に着く
      await expect(page).toHaveURL(new RegExp(`/official/shop\\?brand=${brand}&utm_source=ig$`))
      // 3. そのブランドのチェックだけが入っている
      const labels = { 'ei8htplants': 'ei8ht plants', 'habitat-oides': 'Habitat Oides', 'hue': 'HUE' } as const
      await expect(page.getByRole('checkbox', { name: labels[brand], exact: true })).toBeChecked()
      for (const other of Object.values(labels).filter((l) => l !== labels[brand])) {
        await expect(page.getByRole('checkbox', { name: other, exact: true })).not.toBeChecked()
      }
    })

    test(`E2E-LS-02: /${slug}/shop/p-1 は /official/shop/p-1 の商品ページに着く（brand は足さない）`, /**
       * 旧商品ページを開き、公式の商品ページに着いて商品が表示されることを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      await page.goto(`/${slug}/shop/p-1?x=1`)
      await expect(page).toHaveURL(/\/official\/shop\/p-1\?x=1$/)
      await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
    })

    test(`E2E-LS-03: /${slug}/shop/cart と /${slug}/shop/checkout は公式のカート・購入手続きに着く`, /**
       * 旧カート・旧購入手続きを開き、公式の URL に着き、404 にならないことを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      await page.goto(`/${slug}/shop/cart?a=1`)
      await expect(page).toHaveURL(/\/official\/cart\?a=1$/)
      await expect(page.getByRole('heading', { name: 'お探しのページは見つかりませんでした。' })).toHaveCount(0)
      await page.goto(`/${slug}/shop/checkout`)
      await expect(page).toHaveURL(/\/official\/checkout$/)
      await expect(page.getByRole('heading', { name: 'お探しのページは見つかりませんでした。' })).toHaveCount(0)
    })

    test(`E2E-LS-04: /${slug}/shop/order/complete は /official/order/complete に着く（state が無いので個人情報・注文番号なし）`, /**
       * 旧注文完了を直接開き、公式の注文完了に着き、404 にならず注文番号が出ないことを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      await page.goto(`/${slug}/shop/order/complete`)
      await expect(page).toHaveURL(/\/official\/order\/complete$/)
      await expect(page.getByRole('heading', { name: 'ご注文ありがとうございます' })).toBeVisible()
      await expect(page.getByText('注文番号')).toHaveCount(0)
    })
  }

  test('E2E-LS-05: 旧注文完了へ state 付きで移ると、公式の注文完了で注文番号と氏名が表示される（URL には出ない）', /**
     * 画面の中の移動（pushState + popstate）で、注文番号などの state を持った旧注文完了へ移り、転送後の表示を確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. アプリを開いたあと、履歴の state（React Router の形）を持たせて旧注文完了の URL へ移る
    await page.goto('/official')
    await page.evaluate(() => {
      window.history.pushState({ usr: { orderId: 'abcd1234-0000-4000-8000-000000000000', customerName: '山田太郎' }, key: 'legacy1', idx: 99 }, '', '/hue/shop/order/complete')
      window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
    })
    // 2. 公式の注文完了に着き、注文番号・氏名が出る。URL には注文情報が出ない
    await expect(page).toHaveURL(/\/official\/order\/complete$/)
    await expect(page.getByText('ABCD1234')).toBeVisible()
    await expect(page.getByRole('heading', { level: 1 })).toContainText('山田太郎')
  })

  test('E2E-LS-06: 旧ブランド別ショップでは見つからなかった別ブランドの商品（/habitatoides/shop/p-2）も、転送後は公開中の商品として公式ショップで表示される', /**
     * HUE の商品 p-2 を旧 Habitat Oides の URL で開くと、公式の商品ページで表示される（統合による意図した仕様変更）ことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/habitatoides/shop/p-2')
    await expect(page).toHaveURL(/\/official\/shop\/p-2$/)
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot M' })).toBeVisible()
    await expect(page.getByRole('button', { name: /カートに入れる/ })).toBeVisible()
  })

  test('E2E-LS-07: 旧 URL から公式ショップへ着いたあと、戻る操作で旧 URL に戻らない（履歴を置き換えている）', /**
     * 公式の別ページ → 旧ショップ URL の順に移り、戻ると旧 URL ではなく元のページに戻ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop/p-1')
    await expect(page.getByRole('heading', { name: 'Habitat Style Pot S' })).toBeVisible()
    await page.evaluate(() => {
      window.history.pushState({}, '', '/hue/shop')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    await expect(page).toHaveURL(/\/official\/shop\?brand=hue$/)
    await page.goBack()
    await expect(page).toHaveURL(/\/official\/shop\/p-1$/)
  })

  test('E2E-LS-08: カートは旧 URL の転送後も共有される（公式ショップで入れた商品が、旧カートの転送先でも残る）', /**
     * 公式ショップで商品をカートに入れたあと、旧カートの URL を開いても、公式のカートに商品が残っていることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/shop/p-2')
    await page.getByRole('button', { name: /カートに入れる/ }).click()
    await expect(page.getByRole('link', { name: /カート \(1\)/ })).toBeVisible()
    await page.goto('/hue/shop/cart')
    await expect(page).toHaveURL(/\/official\/cart$/)
    await expect(page.getByText('Habitat Style Pot M').first()).toBeVisible()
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
