import { test, expect } from './fixtures'

// 管理画面ページのスモークテスト
// VITE_SKIP_ADMIN_AUTH=true で認証スキップ済みの環境で実行（npm run mock:e2e）
// 各ページが 404 / エラーなくロードされることを確認する
// MSW ハンドラーで全 API コールをインターセプト（本番 DB には接続しない）

test.describe('管理画面スモークテスト', () => {
  // ダッシュボード: h2 見出し「ダッシュボード」と管理メニューリンクが表示されること
  test('/admin — ダッシュボードが表示される', /**
     * 「/admin」を開く、「ダッシュボード」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 管理画面のダッシュボードを開き、ページ見出しが表示されることを確認する。
    await page.goto('/admin')
    // ダッシュボードの見出しが表示されること
    await expect(page.getByRole('heading', { name: 'ダッシュボード' })).toBeVisible()
  })

  test('/admin — スマートフォン幅でも開けてメニューから移動できる', /**
     * 「/admin」を開く、390×844px幅で表示する、「メニューを開く」をクリックする、「ギャラリー」をクリックする、「ダッシュボード」が画面に表示されること、「メニューを開く」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. スマートフォン幅でダッシュボードを開き、メニューを展開する
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/admin')
    await expect(page.getByRole('heading', { name: 'ダッシュボード' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'メニューを開く' })).toBeVisible()

    // 2. ドロワーからギャラリーへ移動し、遷移先の表示を確かめる
    await page.getByRole('button', { name: 'メニューを開く' }).click()
    await expect(page.locator('.admin-sidebar')).toBeVisible()
    await page.locator('.admin-sidebar').getByRole('link', { name: 'ギャラリー', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/gallery$/)
    await expect(page.getByRole('heading').first()).toBeVisible()
  })

  // イベント一覧: ページに何らかのコンテンツが表示されること
  test('/admin/events — イベント一覧ページが表示される', /**
     * 「/admin/events」を開く、「新規作成|イベント追加|新規」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. イベント一覧を開き、一覧または新規作成への主要要素が表示されることを確認する。
    await page.goto('/admin/events')
    // 「イベント」を含む見出しまたは「新規作成」ボタンが存在すること
    await expect(page.getByRole('link', { name: /新規作成|イベント追加|新規/ }).or(
      page.getByRole('heading')
    ).first()).toBeVisible()
  })

  // イベント新規作成フォーム: フォームの見出しが表示されること
  test('/admin/events/new — 新規作成フォームが表示される', /**
     イベント新規作成ページを開き、フォームの見出しまたは最初の入力欄が表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. イベント新規作成画面を開き、フォームの見出しまたは入力欄が表示されることを確認する。
    await page.goto('/admin/events/new')
    // フォームが存在すること（見出しまたは input）
    await expect(page.getByRole('heading').or(page.getByRole('textbox').first()).first()).toBeVisible()
  })

  // ギャラリー管理: ページが表示されること
  test('/admin/gallery — ギャラリー管理ページが表示される', /**
     ギャラリー管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ギャラリー管理画面を開き、管理用の見出しまたは操作ボタンが表示されることを確認する。
    await page.goto('/admin/gallery')
    // ページ内に何らかの管理画面らしい要素が表示されること
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 商品管理: ページが表示されること
  test('/admin/products — 商品管理ページが表示される', /**
     商品管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品管理を開き、見出しまたは商品操作ボタンが表示されることを確認する。
    await page.goto('/admin/products')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 商品の発送サイズ: 一覧に表示され、商品フォームで 8 サイズから選べること
  test('/admin/products — 一覧に発送サイズが出て、商品フォームの発送サイズは 60 が選ばれた 8 サイズの選択になる', /**
     商品一覧の商品名の下に「発送 60 サイズ」が出ること、「+ 商品追加」の発送サイズが 60 サイズで 60〜200 の 8 つから選べ、200 サイズに変えられることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品管理を開き、一覧に発送サイズが出ることを確認する（モックの商品は 60 サイズ）。
    await page.goto('/admin/products')
    await expect(page.getByText('発送 60 サイズ').first()).toBeVisible({ timeout: 20000 })
    // 2. 商品追加のフォームで、発送サイズの既定が 60 で 8 サイズから選べ、変更できることを確認する。
    await page.getByRole('button', { name: '+ 商品追加' }).click()
    const size = page.getByLabel('発送サイズ *')
    await expect(size).toHaveValue('60')
    await expect(size.getByRole('option')).toHaveCount(8)
    await size.selectOption('200')
    await expect(size).toHaveValue('200')
  })

  // 商品登録モーダルがスマホ幅（390px）でも保存ボタンまで操作できること
  test('/admin/products — 390px 幅で商品登録モーダルの保存ボタンが見える位置に押せる状態で、モーダル内を下までスクロールできる', /**
     390px 幅で「+ 商品追加」を開き、保存ボタンが画面内に表示され押せる状態であること、背景（body）が固定されること、モーダル内が下までスクロールできることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. スマホ幅で商品管理を開き、商品登録モーダルを開く。
    await page.setViewportSize({ width: 390, height: 600 })
    await page.goto('/admin/products')
    await page.getByRole('button', { name: '+ 商品追加' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    /** 暗い背景（スクロールを担当する要素） */
    const overlay = dialog.locator('..')
    // 2. 開いている間は背景のページがスクロールしない。
    await expect(page.locator('body')).toHaveCSS('overflow', 'hidden')
    // body は position: fixed で固定される（iOS Safari でも背景が動かない）。
    await expect(page.locator('body')).toHaveCSS('position', 'fixed')
    // 3. 保存ボタンは（モーダルが縦に長くても）画面内に貼り付いて表示され、押せる状態。
    const save = dialog.getByRole('button', { name: '保存' })
    await expect(save).toBeVisible()
    await expect(save).toBeEnabled()
    await expect(save).toBeInViewport()
    // 4. 背景をいちばん下までスクロールでき、最後に枠の下端が見える（途中で切れない）。
    await overlay.evaluate((el) => { el.scrollTop = el.scrollHeight })
    const overlayBox = await overlay.boundingBox()
    const dialogBox = await dialog.boundingBox()
    expect(overlayBox).not.toBeNull()
    expect(dialogBox).not.toBeNull()
    expect(dialogBox!.y + dialogBox!.height).toBeLessThanOrEqual(overlayBox!.y + overlayBox!.height + 1)
    await expect(save).toBeInViewport()
    // 5. 閉じると背景のスクロール制限が戻る。
    await dialog.getByRole('button', { name: 'キャンセル' }).click()
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('body')).not.toHaveCSS('overflow', 'hidden')
    await expect(page.locator('body')).not.toHaveCSS('position', 'fixed')
  })

  // 注文管理: ページが表示されること（GET /api/orders → [] ハンドラー追加済み）
  test('/admin/orders — 注文管理ページが表示される', /**
     注文管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 注文管理を開き、見出しまたは注文操作ボタンが表示されることを確認する。
    await page.goto('/admin/orders')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 予約管理: ページが表示されること（GET /api/reserves → [] ハンドラー追加済み）
  test('/admin/reservations — 予約管理ページが表示される', /**
     予約管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 予約管理を開き、見出しまたは予約操作ボタンが表示されることを確認する。
    await page.goto('/admin/reservations')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // お問い合わせ一覧: ページが表示されること（GET /api/contacts → [] ハンドラー追加済み）
  test('/admin/contacts — お問い合わせ一覧ページが表示される', /**
     お問い合わせ一覧を開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. お問い合わせ一覧を開き、見出しまたは問い合わせ操作ボタンが表示されることを確認する。
    await page.goto('/admin/contacts')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 取扱店管理: ページが表示されること
  test('/admin/stockists — 取扱店管理ページが表示される', /**
     取扱店管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 取扱店管理を開き、見出しまたは取扱店操作ボタンが表示されることを確認する。
    await page.goto('/admin/stockists')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // コラボレーション管理: ページが表示されること
  test('/admin/collaborations — コラボレーション管理ページが表示される', /**
     コラボレーション管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. コラボレーション管理を開き、見出しまたは操作ボタンが表示されることを確認する。
    await page.goto('/admin/collaborations')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // コラボレーションの削除確認に応答し、対象の行だけが一覧から消えることを確かめる。
  test('E2E-E-19: /admin/collaborations — 確認後に対象のコラボレーションを削除できる', /**
     コラボレーションを追加し、削除確認を承認すると一覧からその項目が消えることを確かめる。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} 追加・削除と画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
      // 1. 管理画面でテスト用のコラボレーションを追加する。
      await page.goto('/admin/collaborations')
      await page.getByLabel('タイトル').fill('削除確認テスト')
      await page.getByRole('button', { name: '追加', exact: true }).click()
      await expect(page.getByText('削除確認テスト', { exact: true })).toBeVisible()

      // 2. 確認ダイアログを承認し、一覧から項目が取り除かれることを確かめる。
      page.once('dialog', (dialog) => dialog.accept())
      await page.getByRole('button', { name: '削除確認テストを削除' }).click()
      await expect(page.getByText('削除確認テスト', { exact: true })).toHaveCount(0)
    }
  )

  // 記事管理: ページが表示されること（GET /api/articles → [] ハンドラー済み）
  test('/admin/articles — 記事管理ページが表示される', /**
     記事管理ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 記事管理を開き、見出しまたは記事操作ボタンが表示されることを確認する。
    await page.goto('/admin/articles')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 収支一覧: ページが表示されること（GET /api/events/finances ハンドラー済み）
  test('/admin/finances — 収支一覧ページが表示される', /**
     収支一覧ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 収支一覧を開き、見出しまたは収支操作ボタンが表示されることを確認する。
    await page.goto('/admin/finances')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // ワークショップ集計: ページが表示されること
  test('/admin/ws-summary — ワークショップ集計ページが表示される', /**
     ワークショップ集計ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ワークショップ集計を開き、見出しまたは集計操作ボタンが表示されることを確認する。
    await page.goto('/admin/ws-summary')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // 価格計算: ページが表示されること（GET /api/price-calc-entries・/api/pot-artists ハンドラー追加済み）
  test('/admin/price-calc — 価格計算ページが表示される', /**
     価格計算ページを開き、ページの見出しまたは操作ボタンが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 価格計算を開き、見出しまたは計算操作ボタンが表示されることを確認する。
    await page.goto('/admin/price-calc')
    await expect(page.getByRole('heading').or(page.getByRole('button')).first()).toBeVisible()
  })

  // チャット履歴管理: 認証つき GET /api/chat-logs のモックデータが一覧に表示されること
  test('E2E-E-18: /admin/chat-logs — モックの質問を表示し、開くとAIの返答を確認できる', /**
     * チャット履歴を開き、モックの質問とAIの返答が表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
      // 1. チャット履歴画面を開き、MSW が返す質問を表示する。
      await page.goto('/admin/chat-logs')
      const logRow = page.getByRole('button', { name: /次のイベントはいつですか/ })
      await expect(logRow).toBeVisible()

      // 2. 履歴行を展開し、AI の返答が表示されることを確認する。
      await logRow.click()
      await expect(page.getByText('イベント一覧ページをご覧ください。（モックの返事）')).toBeVisible()
    })
})

// 認証つき API（authRequest）がダミートークンで MSW まで届き、モックのデータが画面に出ることの確認
// VITE_SKIP_ADMIN_AUTH=true の開発サーバーでは、Supabase のセッションが無くても lib/devAuth.ts のダミートークンを付けて送る。
// 以前は authRequest が fetch の前に 401 を投げていたため、イベント一覧が「予定なし」・ダッシュボードの数が「-」になっていた

test.describe('管理画面: 認証つき API がモックまで届く', () => {
  // イベント一覧は events.list と reserve.list（authRequest）を Promise.all でまとめて読むため、
  // reserve.list が 401 になると一覧全体が空になる。モックのイベント名が出ていれば MSW まで届いている
  test('/admin/events — モックの今後・過去のイベント名が一覧に表示される', /**
     * 「/admin/events」を開く、「Green Market 2027」が画面に表示されること、「HUE POP-UP at Spiral」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. イベント一覧を開き、MSW が返す開催予定・過去のイベントが表示されることを確認する。
    await page.goto('/admin/events')
    // 今後のイベント（src/mocks/data.ts の MOCK_EVENTS）
    await expect(page.getByText('Green Market 2027').first()).toBeVisible()
    await expect(page.getByText('HUE POP-UP at Spiral').first()).toBeVisible()
    // 過去のイベント（MOCK_PAST_EVENTS）
    await expect(page.getByText('Habitat Exhibition 2026').first()).toBeVisible()
    // 「予定なし」は出ていない
    await expect(page.getByText('予定なし')).toHaveCount(0)
  })

  // ダッシュボードの統計（api.stats）は contacts・orders（authRequest）を含むため、401 だと全項目が「-」のまま
  test('/admin — ダッシュボードの「公開中のイベント」にモックの件数（4）が表示される', /**
     * 「/admin」を開く、「未読お問い合わせ」に「0」が表示されること、「未発送の注文」に「0」が表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. ダッシュボードを開き、モックの各統計件数が表示されることを確認する。
    await page.goto('/admin')
    // 統計カード（リンク）の中に件数とラベルが並ぶ
    // 2026-11-13 変更: MOCK_EVENTS に mock-ws-dates（Plants Weekend 2027）を足したので、今後のイベントは 3 件から 4 件になった
    const card = page.getByRole('link', { name: /公開中のイベント/ })
    await expect(card).toContainText('4')
    // お問い合わせ・注文のモックは空配列なので 0 件になる（「-」ではない）
    await expect(page.getByRole('link', { name: /未読お問い合わせ/ })).toContainText('0')
    await expect(page.getByRole('link', { name: /未発送の注文/ })).toContainText('0')
  })
  // 商品モーダルのフォーカストラップ（Tab で背景の一覧へ出ない・Esc で閉じると開いたボタンへ戻る）
  test('/admin/products — 商品モーダルで Tab を押し続けてもフォーカスがモーダルの外に出ず、Esc で閉じると「+ 商品追加」へ戻る', /**
     * 商品追加モーダルを開き、Tab / Shift+Tab を繰り返してもフォーカスが dialog の中にとどまること、
     * Esc で閉じるとフォーカスが開いたボタンへ戻ることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 商品管理を開き、「+ 商品追加」でモーダルを開く。
    await page.goto('/admin/products')
    const opener = page.getByRole('button', { name: '+ 商品追加' })
    await opener.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    // 2. Tab を何回押しても、フォーカスは dialog の中にある。
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab')
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    }
    // 3. Shift+Tab でも外へ出ない。
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press('Shift+Tab')
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    }
    // 4. Esc で閉じると、フォーカスは開いたボタンへ戻る。
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()
  })

  // 応募一覧: サイドメニューから開け、モックの応募が出て、登録モーダルが開く
  test('/admin/event-applications — サイドメニューの「応募一覧」から開け、モックの応募と登録モーダルが出る', /**
     * 管理画面のサイドメニューから応募一覧を開き、モックの応募・状態バッジ・登録モーダルを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 管理画面を開き、サイドメニューの「応募一覧」を押す。
    await page.goto('/admin')
    await page.getByRole('link', { name: '応募一覧' }).click()
    await expect(page).toHaveURL(/\/admin\/event-applications$/)
    // 2. MSW が返す応募（src/mocks/data.ts の MOCK_EVENT_APPLICATIONS）が表示される。
    await expect(page.getByText('春のグリーンフェスタ')).toBeVisible()
    await expect(page.getByText('秋のマルシェ')).toBeVisible()
    // 3. 登録モーダルが開く。
    await page.getByRole('button', { name: '+ 応募を登録' }).click()
    await expect(page.getByRole('dialog', { name: '応募を登録' })).toBeVisible()
  })

  // 広報: サイドメニューから開け、モックの提案 3 件・注意書き・状態の帯が出て、採用で状態が変わる
  test('/admin/pr — サイドメニューの「広報」から開け、モックの提案・注意書き・状態の帯が出て、採用すると状態が変わる', /**
     * 管理画面のサイドメニューから広報を開き、モックの提案 3 件・注意書き・状態の帯を確認し、採用で「採用済み」に変わることを確かめる。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 管理画面を開き、サイドメニューの「広報」を押す。
    await page.goto('/admin')
    await page.getByRole('link', { name: '広報', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/pr$/)
    await expect(page.getByRole('heading', { name: '広報' })).toBeVisible()
    // 2. 注意書きと、MSW が返す提案 3 件（src/mocks/handlers.ts の initialMockPrProposals）が出る。
    await expect(page.getByText('AI が作った案です。価格・日付・事実を確認してから使ってください。')).toBeVisible()
    await expect(page.getByRole('heading', { name: '週末の鉢のご案内' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '今週のひとこと' })).toBeVisible()
    await expect(page.getByRole('heading', { name: '植物の置き場所の話' })).toBeVisible()
    // 3. 状態の帯と「もう一案つくる」が出る。
    await expect(page.getByText('今日の提案: 3 件')).toBeVisible()
    await expect(page.getByRole('button', { name: 'もう一案つくる' })).toBeEnabled()
    // 4. 1 件を採用すると、そのカードが「採用済み」になる。
    const card = page.getByRole('article').filter({ hasText: '週末の鉢のご案内' })
    await card.getByRole('button', { name: '採用（投稿した）' }).click()
    await expect(card.getByText('採用済み')).toBeVisible()
  })
})
