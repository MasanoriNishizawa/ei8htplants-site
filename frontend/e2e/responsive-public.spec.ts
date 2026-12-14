import { test, expect, type Page } from './fixtures'

// 公開サイトの画面幅ごとの見た目の確認（MSW モックで実行。本番には接続しない）
// 1. ヘッダーの言語切り替えボタン
//    - PC（1280px）では PC のナビの 1 つだけが読み上げ対象になる（閉じたスマホのメニューの中のボタンは inert・非表示で数えない）
//    - スマホ（375px）ではメニューを開くと中に言語切り替えボタンがあり、押すと英語に変わる（メニューは閉じない）
// 2. 注文手続き（/official/checkout）は狭い画面では 1 列（フォームの下に注文サマリー）、768px 以上で 2 列
//    カートは商品詳細（MOCK_PRODUCTS の p-1）から「カートに入れる」で入れる

/**
 * 横スクロールが出ていないかを確かめる
 * @param page - 対象ページ
 * @returns なし。横スクロールがないことを検証する。
 */

async function expectNoHorizontalScroll(page: Page) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }))
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth)
}

/**
 * 注文手続きの 2 つの列（フォームと注文サマリー）の位置を返す
 * @param page - 対象ページ
 * @returns 1 列目（フォーム）と 2 列目（サマリー）の位置と大きさ
 */

async function checkoutColumns(page: Page) {
  const layout = page.locator('.checkout-layout')
  await expect(layout).toBeVisible()
  // 注文手続きレイアウト内のフォーム列のロケーター。
  const form = layout.locator(':scope > *').nth(0)
  // 注文手続きレイアウト内の注文サマリー列のロケーター。
  const summary = layout.locator(':scope > *').nth(1)
  return { form: (await form.boundingBox())!, summary: (await summary.boundingBox())! }
}

/**
 * 商品詳細から 1 つカートに入れて、注文手続きを開く
 * @param page - 対象ページ
 * @returns なし。商品をカートに入れて注文手続き画面を表示する。
 */

async function openCheckoutWithItem(page: Page) {
  await page.goto('/official/shop/p-1')
  await page.getByRole('button', { name: /カートに入れる/ }).click()
  await page.goto('/official/checkout')
}

test.describe('ヘッダーの言語切り替えボタン', () => {
  test('PC 幅（1280px）では言語切り替えボタンが読み上げ対象として 1 つだけ出る', /**
     * 「/official」を開く、1280×800px幅で表示する、1280px幅の公式トップでヘッダーを表示し、言語切替ボタンが1つだけ存在して操作可能なことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 1280px幅の公式トップで、言語切替ボタンが1つだけ表示されることを確認する。
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/')
    await expect(page.getByRole('banner')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Switch to English' })).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Switch to English' })).toBeVisible()
  })

  test('スマホ幅（375px）ではメニューを開くと言語切り替えボタンがあり、押すと英語になってメニューは開いたまま', /**
     * 公式トップを375×812pxで開き、メニュー内の言語切替を押すと英語表示に切り替わり、メニューが開いたまま「Menu」と表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('/')
    // 1. 閉じているあいだは読み上げ対象の言語ボタンは無い（PC のナビは隠れている）
    await expect(page.getByRole('button', { name: 'Switch to English' })).toHaveCount(0)
    // 2. メニューを開くと中に 1 つ出る
    await page.getByRole('button', { name: 'メニューを開く' }).click()
    const menu = page.getByRole('navigation', { name: 'メニュー' })
    const langBtn = menu.getByRole('button', { name: 'Switch to English' })
    await expect(langBtn).toBeVisible()
    await expect(page.getByRole('button', { name: 'Switch to English' })).toHaveCount(1)
    // 3. 押すと英語になる（ボタンは「日本語に切り替える」に変わり、メニューは閉じない）
    await langBtn.click()
    await expect(page.getByRole('navigation', { name: 'Menu' }).getByRole('button', { name: '日本語に切り替える' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Close menu' })).toHaveAttribute('aria-expanded', 'true')
  })
})

test.describe('ブランドホームの見出し（スマホ幅）', () => {
  test('3ブランドのトップ見出しが画面内に収まり、過度な折り返しや横スクロールがない', /**
     * 390×844px幅で表示する、ページ幅が表示領域を超えないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })

    // 1. ブランドごとのトップを開き、見出しが描画されるまで待つ
    const pages = [
      { path: '/ei8htplants', heading: '.ep-home-copy h1' },
      { path: '/habitatoides', heading: '.habitat-hero h1' },
      { path: '/hue', heading: '.hue-hero-copy h1' },
    ]
    // 見出しを確認するブランドページの URL と見出しセレクター。
    for (const brandPage of pages) {
      await page.goto(brandPage.path)
      // 現在開いているブランドページのトップ見出しロケーター。
      const heading = page.locator(brandPage.heading)
      await expect(heading).toBeVisible()

      // 2. 見出しの表示範囲が画面からはみ出さず、改行が4行以内であることを確認する
      const headingLayout = await heading.evaluate((element) => {
        const range = document.createRange()
        range.selectNodeContents(element)
        // 見出し内の各描画行に対応する矩形領域の一覧。
        const rects = Array.from(range.getClientRects())
        // 矩形領域から求めた見出し各行の画面上端座標の集合。
        const linePositions = new Set(rects.map((rect) => Math.round(rect.top)))
        // 見出し要素全体の画面上の境界矩形。
        const bounds = element.getBoundingClientRect()
        return { lineCount: linePositions.size, left: bounds.left, right: bounds.right }
      })
      expect(headingLayout.lineCount).toBeLessThanOrEqual(4)
      expect(headingLayout.left).toBeGreaterThanOrEqual(0)
      expect(headingLayout.right).toBeLessThanOrEqual(390)
      await expectNoHorizontalScroll(page)
    }
  })
})

test.describe('注文手続き（/official/checkout）の列', () => {
  test.beforeEach(async ({ page }) => {
    // 前のテストのカートが残らないよう、最初に localStorage を空にする
    await page.goto('/')
    await page.evaluate(() => localStorage.clear())
  })

  test('スマホ幅（375px）ではフォームの下に注文サマリーが並ぶ 1 列になり、横スクロールが出ない', /**
     * 375×812px幅で表示する、ページ幅が表示領域を超えないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. スマホ幅で商品入りの注文画面を開き、フォーム下の1列配置と横スクロールがないことを確認する。
    await page.setViewportSize({ width: 375, height: 812 })
    await openCheckoutWithItem(page)
    const { form, summary } = await checkoutColumns(page)
    // 左端がそろい、サマリーはフォームより下にある
    expect(Math.abs(form.x - summary.x)).toBeLessThanOrEqual(1)
    expect(summary.y).toBeGreaterThanOrEqual(form.y + form.height)
    await expectNoHorizontalScroll(page)
  })

  test('注文サマリーに商品金額を表示し、都道府県選択後に送料込み合計を更新する', /**
     * 1280×900px幅で表示する、「都道府県 *」で選択肢を変更する、「ご注文内容」が画面に表示されること、「Habitat Style Pot S」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品をカートに入れた状態で注文画面を開き、小計を確認する
    await page.setViewportSize({ width: 1280, height: 900 })
    await openCheckoutWithItem(page)
    const summary = page.locator('.checkout-layout > :nth-child(2)')

    await expect(summary.getByText('ご注文内容')).toBeVisible()
    await expect(summary.getByText('Habitat Style Pot S')).toBeVisible()
    await expect(summary.getByText('× 1')).toBeVisible()
    await expect(summary.getByText('小計')).toBeVisible()
    await expect(summary.getByText('¥3,800')).toHaveCount(2)
    await expect(summary.getByText('都道府県選択後に確定')).toBeVisible()

    // 2. 配送先を選び、送料と合計金額が更新されることを確認する
    await page.getByLabel('都道府県 *').selectOption('東京都')
    // 商品ごとの送料の行（Habitat Style Pot S は 60 サイズ 1 個。東京都は 940 円）と、送料合計・全体の合計
    await expect(summary.getByTestId('shipping-line')).toHaveCount(1)
    await expect(summary.getByTestId('shipping-line')).toContainText('送料（60サイズ × 1個）')
    await expect(summary.getByTestId('shipping-line')).toContainText('¥940')
    await expect(summary.getByText('送料合計（東京都）')).toBeVisible()
    await expect(summary.getByTestId('shipping-total')).toHaveText('¥940')
    await expect(summary.getByText('¥4,740')).toBeVisible()
  })

  test('767px でも 1 列、768px では 2 列（サマリーがフォームの右）になる', /**
     予約ページを768px幅で表示し、フォームとサマリーが横並びでサマリーがフォーム右側に配置されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 767px 幅で注文画面を開き、1 列配置を確かめる
    await page.setViewportSize({ width: 767, height: 900 })
    await openCheckoutWithItem(page)
    let cols = await checkoutColumns(page)
    expect(cols.summary.y).toBeGreaterThanOrEqual(cols.form.y + cols.form.height)
    // 2. 768px に広げ、サマリーがフォーム右側へ移ることを確かめる
    await page.setViewportSize({ width: 768, height: 900 })
    cols = await checkoutColumns(page)
    expect(cols.summary.x).toBeGreaterThan(cols.form.x + cols.form.width - 1)
    expect(Math.abs(cols.summary.y - cols.form.y)).toBeLessThanOrEqual(1)
  })
})

test.describe('送料表（/official/shipping）', () => {
  test('スマホ幅（375px）でも開けて、ページは横にはみ出さず、表の枠だけが横スクロールになる', /**
     * 375×812px 幅で送料表を開き、47 都道府県 × 8 サイズの表が出ること、ページ全体に横スクロールがなく表の枠が横にスクロールできること、
     * 左端の都道府県の列が固定されて表の下にサイズの目安が出ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. スマホ幅で送料表を開き、見出しと表が出ることを確認する（モックの初期値は全国で東京都向けの値）。
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('/official/shipping')
    await expect(page.getByRole('heading', { name: '送料表' })).toBeVisible()
    const table = page.getByRole('table')
    await expect(table).toBeVisible({ timeout: 20000 })
    await expect(table.getByRole('columnheader')).toHaveCount(9)
    await expect(table.getByRole('rowheader')).toHaveCount(47)
    await expect(table.getByRole('row').filter({ hasText: '東京都' }).getByRole('cell').first()).toHaveText('¥940')
    // 2. ページ全体は横にはみ出さず、表の枠が横スクロールになっている。
    await expectNoHorizontalScroll(page)
    const overflow = await table.evaluate((el) => {
      const box = el.parentElement as HTMLElement
      return { scrollWidth: box.scrollWidth, clientWidth: box.clientWidth, overflowX: getComputedStyle(box).overflowX }
    })
    expect(overflow.overflowX).toBe('auto')
    expect(overflow.scrollWidth).toBeGreaterThan(overflow.clientWidth)
    // 3. 表の下にサイズの目安が出る。
    await expect(page.getByText('60 サイズ: 3 辺の合計 60cm 以内・2kg 以内')).toBeVisible()
  })

  test('PC 幅（1280px）でも開けて、フッターの「送料表」リンクからショップのページで移れる', /**
     * ショップ商品ページのフッターの「送料表」から /official/shipping へ移れ、1280px 幅でも横スクロールが出ないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/official/shop')
    await page.getByRole('link', { name: '送料表' }).click()
    await expect(page).toHaveURL(/\/official\/shipping$/)
    await expect(page.getByRole('table')).toBeVisible({ timeout: 20000 })
    await expectNoHorizontalScroll(page)
  })
})
