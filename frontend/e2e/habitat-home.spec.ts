import { test, expect, type Page } from './fixtures'

// 公式ドメイン（ei8htplants.com）上の /habitatoides・/habitatoides/workshop は、専用ドメイン habitatoides.com へ転送する。
// Habitat Oides のトップページの演出（スプラッシュ・スライダー・サイン・動きを減らす設定）は、
// 専用ドメイン側のページなので Vitest（pages/brands/habitat-oides/__tests__/HabitatOides.test.tsx）で確かめる。
// E2E は開発サーバーのホスト名が 127.0.0.1 で専用ドメインを再現できないため、転送先へ向かうことだけを確かめる。
// 外部へは実通信せず、habitatoides.com への遷移は route でスタブ HTML を返して止める。

/**
 * habitatoides.com へのリクエストを実通信させず、スタブの HTML を返しながら URL を記録する。
 * @param page 操作対象の Playwright ページ
 * @returns {Promise<string[]>} 記録した URL の配列（ハッシュは通信に載らないので含まない）
 */
async function captureBrandSite(page: Page) {
  /** 専用ドメインへ向かったリクエストの URL */
  const visited: string[] = []
  await page.context().route('https://habitatoides.com/**', (route) => {
    visited.push(route.request().url())
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>stub</body></html>' })
  })
  return visited
}

/**
 * huebyei8htplants.com へのリクエストを実通信させず、スタブの HTML を返しながら URL を記録する。
 * @param page 操作対象の Playwright ページ
 * @returns {Promise<string[]>} 記録した URL の配列
 */
async function captureHueSite(page: Page) {
  /** HUE の専用ドメインへ向かったリクエストの URL */
  const visited: string[] = []
  await page.context().route('https://huebyei8htplants.com/**', (route) => {
    visited.push(route.request().url())
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>stub</body></html>' })
  })
  return visited
}

/**
 * 公式ドメインのアプリを開いたあと、画面の中の移動（pushState + popstate）で指定の URL へ移る。
 * page.goto は転送で文書が置き換わると「アプリの準備」の待ちが終わらず失敗するので、転送するページへは画面の中から移る。
 * @param page 操作対象の Playwright ページ
 * @param url 移る先のパス（クエリ・ハッシュを含む）
 * @returns {Promise<void>} 移動を起こしたら解決する
 */
async function openInApp(page: Page, url: string) {
  await page.goto('/official')
  await page.evaluate((target) => {
    window.history.pushState({}, '', target)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, url)
}

test.describe('公式ドメインの Habitat Oides ページは専用ドメインへ転送される', () => {
  test('E2E-AE-01: /habitatoides を開くと、クエリを保ったまま https://habitatoides.com/ へ転送される（ハッシュは Vitest で確認）', /**
     * habitatoides.com への遷移をスタブで受け、/habitatoides?x=1#sec を開くと転送先へのリクエストが https://habitatoides.com/?x=1 になることを確かめる。
     * @param page 操作・検証対象の Playwright ページ
     * @returns {Promise<void>} すべての確認が終わったら解決する
     */
    async ({ page }) => {
    const visited = await captureBrandSite(page)
    await openInApp(page, '/habitatoides?x=1#sec')
    // 転送先へ向かったことを確かめる（ハッシュはリクエストに載らないので、転送の URL 全体は location の呼び出しで見る代わりに、クエリまでで比べる）
    await expect.poll(() => visited[0]).toBe('https://habitatoides.com/?x=1')
  })

  test('E2E-AE-02: /habitatoides/workshop を開くと、クエリを保ったまま https://habitatoides.com/workshop へ転送される', /**
     * habitatoides.com への遷移をスタブで受け、/habitatoides/workshop?event=e1 を開くと https://habitatoides.com/workshop?event=e1 へ移ることを確かめる。
     * @param page 操作・検証対象の Playwright ページ
     * @returns {Promise<void>} すべての確認が終わったら解決する
     */
    async ({ page }) => {
    const visited = await captureBrandSite(page)
    await openInApp(page, '/habitatoides/workshop?event=e1')
    await expect.poll(() => visited[0]).toBe('https://habitatoides.com/workshop?event=e1')
  })

  test('E2E-AE-03: /habitatoides/shop は専用ドメインへは転送されず、公式ショップ（?brand=habitat-oides）に着く', /**
     * /habitatoides/shop を開き、URL が公式ドメインの /official/shop?brand=habitat-oides になり、Habitat Oides の商品が表示されることを確かめる。
     * @param page 操作・検証対象の Playwright ページ
     * @returns {Promise<void>} すべての確認が終わったら解決する
     */
    async ({ page }) => {
    await page.goto('/habitatoides/shop')
    await expect(page.getByText('Habitat Style Pot S').first()).toBeVisible()
    await expect(page).toHaveURL(/\/official\/shop\?brand=habitat-oides$/)
  })

  test('E2E-AE-04: /hue を開くと、クエリを保ったまま https://huebyei8htplants.com/ へ転送される', /**
     * huebyei8htplants.com への遷移をスタブで受け、/hue?ref=mail を開くと https://huebyei8htplants.com/?ref=mail へ向かうことを確かめる。
     * @param page 操作・検証対象の Playwright ページ
     * @returns {Promise<void>} すべての確認が終わったら解決する
     */
    async ({ page }) => {
    const visited = await captureHueSite(page)
    await openInApp(page, '/hue?ref=mail')
    await expect.poll(() => visited[0]).toBe('https://huebyei8htplants.com/?ref=mail')
  })
})
