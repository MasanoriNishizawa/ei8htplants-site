import { test, expect, type Page } from './fixtures'

// 公開ページを画面ごとに分けて読み込む（React.lazy）ようにしたあとも、
// ヘッダーのリンクで順にページを移ったときに各ページがきちんと表示されることを確かめる画面テスト。
// VITE_MSW=true VITE_SKIP_ADMIN_AUTH=true（npm run mock:e2e）で実行する。本番には接続しない

/**
 * ページで起きた JavaScript のエラーを集める
 * @param page - 対象ページ
 * @returns エラーの文を入れていく配列
 */

function collectPageErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  return errors
}

/**
 * ページの読み込み中の表示（PageLoading）が残っていないことを確かめる
 * @param page - 対象ページ
 * @returns なし。読み込み中表示が消え、ページが表示されたことを検証する。
 */

async function expectLoaded(page: Page) {
  await expect(page.getByRole('status').filter({ hasText: /読み込み中\.\.\.|Loading\.\.\./ })).toHaveCount(0)
}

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
 * リンク名・移った先のパス・ページのタイトル（PageMeta）・リンクのある場所
 * （2026-12 変更: ヘッダーのナビは Brands・Events・Shop・Stockists・Concept・Contact の 6 項目。Gallery・Collaborations・Media はフッターの More 列、Home はロゴ）
 */
const HEADER_STEPS: { link: string; path: RegExp; title: string; where?: 'footer' | 'logo' }[] = [
  { link: 'Events', path: /\/official\/events$/, title: 'Events | ei8ht plants' },
  { link: 'Gallery', path: /\/official\/gallery$/, title: 'Gallery | ei8ht plants', where: 'footer' },
  { link: 'Concept', path: /\/official\/concept$/, title: 'Concept | ei8ht plants' },
  { link: 'Stockists', path: /\/official\/stockists$/, title: 'Stockists | ei8ht plants' },
  { link: 'Collaborations', path: /\/official\/collaborations$/, title: 'Collaborations | ei8ht plants', where: 'footer' },
  { link: 'Media', path: /\/official\/media$/, title: 'Media | ei8ht plants', where: 'footer' },
  { link: 'Contact', path: /\/official\/contact$/, title: 'Contact | ei8ht plants' },
  { link: 'ei8ht plants', path: /\/$/, title: 'ei8ht plants', where: 'logo' },
]

test.describe('画面ごとの読み込みにしたあとの公開ページの移動', () => {
  test('トップからヘッダーのリンクで主要ページを順に開くと、それぞれのページが表示される', /**
     * 公式トップからヘッダーの各リンクを順に選び、遷移先のURL・ページタイトル・ナビゲーションが一致し、エラーが記録されないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 公開 HOME から各ヘッダーリンクを順にたどる
    const errors = collectPageErrors(page)
    await page.goto('/')
    await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 20000 })
    // 2. 各リンクの URL・タイトル・読み込み完了・共通ナビを順に確かめる
    for (const step of HEADER_STEPS) {
      // リンクのある場所: ヘッダーのナビ（既定）・フッター（More 列）・ヘッダーのロゴ（Home へ）
      const area = step.where === 'footer' ? page.getByRole('contentinfo') : step.where === 'logo' ? page.getByRole('banner') : page.getByRole('navigation').first()
      await area.getByRole('link', { name: step.link, exact: true }).first().click()
      await expect(page).toHaveURL(step.path)
      await expect(page).toHaveTitle(step.title, { timeout: 15000 })
      await expectLoaded(page)
      // ヘッダー・フッターは表示されたまま
      await expect(page.getByRole('navigation').first()).toBeVisible()
    }
    expect(errors).toEqual([])
  })

  test('ヘッダーの Shop から Journal・Shop へ移っても表示される（StoreLayout）', /**
     * 「/official」を開く、「Shop」をクリックする、「Journal」をクリックする、URLが「\/official\/shop$」になること、URLが「\/official\/journal$」になることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. Shop を開いた後、Journal へ移動する
    const errors = collectPageErrors(page)
    await page.goto('/')
    await page.getByRole('link', { name: 'Shop', exact: true }).first().click()
    await expect(page).toHaveURL(/\/official\/shop$/)
    await expect(page).toHaveTitle('Shop | ei8ht plants', { timeout: 15000 })
    await page.getByRole('link', { name: 'Journal', exact: true }).first().click()
    await expect(page).toHaveURL(/\/official\/journal$/)
    // 2. 両ページで URL・タイトル・読み込み完了を確認する
    await expect(page).toHaveTitle('Journal | ei8ht plants', { timeout: 15000 })
    await expectLoaded(page)
    expect(errors).toEqual([])
  })

  test('右下のチャットボタンから AI コンシェルジュを開くとタイトルが二重にならない', /**
     * 公式トップの右下にあるチャットボタンからAIコンシェルジュを開き、チャットURLとサイト名を含むページタイトルが一度だけ表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 公式トップのチャットボタンから遷移し、チャットURLとサイト名入りタイトルが表示されることを確認する。
    await page.goto('/')
    await page.locator('a.chat-fab').click()
    await expect(page).toHaveURL(/\/official\/chat$/)
    await expect(page).toHaveTitle('AI コンシェルジュ | ei8ht plants', { timeout: 15000 })
  })

  test('ブラウザの戻る・進むでも前のページが表示される', /**
     * 「/official/gallery」を開く、「Concept」をクリックする、URLが「\/official\/gallery$」になること、URLが「\/official\/concept$」になることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ギャラリーを開いて履歴の起点を作る
    await page.goto('/official/gallery')
    await expect(page).toHaveTitle('Gallery | ei8ht plants', { timeout: 20000 })
    // 2. 戻る・進むの各操作で URL とページタイトルが対応することを確認する
    await page.getByRole('navigation').first().getByRole('link', { name: 'Concept', exact: true }).click()
    await expect(page).toHaveTitle('Concept | ei8ht plants', { timeout: 15000 })
    await page.goBack()
    await expect(page).toHaveURL(/\/official\/gallery$/)
    await expect(page).toHaveTitle('Gallery | ei8ht plants')
    await page.goForward()
    await expect(page).toHaveURL(/\/official\/concept$/)
    await expect(page).toHaveTitle('Concept | ei8ht plants')
  })

  test('トップを開いただけでは管理画面と Supabase のプログラムを読み込まない', /**
     * 公式トップを開き、ナビゲーションが表示される一方で管理画面とSupabaseのモジュールが読み込まれないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 公式トップを開き、画面が表示された後に管理画面・Supabase のモジュール要求がないことを確認する。
    const requested: string[] = []
    page.on('request', (req) => requested.push(new URL(req.url()).pathname))
    await page.goto('/')
    await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 20000 })
    await page.waitForLoadState('networkidle')
    // 開発サーバーではファイルごとに読み込まれるので、パスで確かめる
    // adminPages.ts はページを読み込む関数の一覧だけ（App.tsx が直接読む）なので除く。
    // historyGuard.ts は「戻る」「進む」の確認のリスナー（React に依存しない小さなファイル）で、React Router より先に
    // popstate を受けるため main.tsx が描画の前に読み込む（2026-11-06 変更。未保存の画面が無いあいだは何もしない）ので除く
    // allowedAdminFiles: 公開ページでも読み込んでよい pages/admin/ のファイル
    const allowedAdminFiles = ['/src/pages/admin/pageEditor/adminPages.ts', '/src/pages/admin/layout/historyGuard.ts']
    expect(requested.filter((p) => p.startsWith('/src/pages/admin/') && !allowedAdminFiles.includes(p))).toEqual([])
    expect(requested.filter((p) => p === '/src/lib/supabase.ts')).toEqual([])
  })

  test('URL を直接開いても管理画面のページが表示される', /**
     * 「/admin/events」を開く、「イベント」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 管理画面のURLを直接開き、対象ページのコンテンツと管理ナビゲーションが表示されることを確認する。
    await page.goto('/admin/events')
    await expect(page.getByRole('complementary').getByRole('link', { name: 'イベント' })).toBeVisible({ timeout: 20000 })
    await expectLoaded(page)
  })

  // スマートフォン幅の表示確認を行う公開ページの URL。
  for (const path of ['/', '/official', '/official/events', '/official/gallery', '/official/shop', '/official/journal', '/official/chat']) {
    test(`375px 幅で ${path} を開いても横スクロールが出ない`, /**
       * 375×812px幅で表示する、ページ幅が表示領域を超えないことを確認する。
       * @param page 操作・検証対象の Playwright ページ。
       * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
       */
      async ({ page }) => {
      // 1. 375px 幅で対象ページを開き、ページ表示後に横スクロールがないことを確認する。
      await page.setViewportSize({ width: 375, height: 812 })
      await page.goto(path)
      // 375px 幅では PC 用のメニューは非表示、スマホ用のメニュー（nav）は閉じているあいだ inert・非表示なので、
      // ナビゲーションではなくヘッダー（banner）が出るのを待つ
      await expect(page.getByRole('banner').first()).toBeVisible({ timeout: 20000 })
      await expectLoaded(page)
      await expectNoHorizontalScroll(page)
    })
  }
})
