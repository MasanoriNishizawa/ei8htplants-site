import { test, expect } from './fixtures'
import { MOCK_GALLERY, MOCK_PRODUCTS } from '../src/mocks/data'

// ei8ht plants のブランドサイトと公式サイトを別 URL・別ヘッダーで公開する導線を確認する
// 2026-12-06 変更: URL を入れ替えた。ei8htplants.com の / は会社の公式ホーム、ei8ht plants のブランドページは /ei8htplants 配下
// （/official は / へ、/about・/plants は /ei8htplants/about・/ei8htplants/plants へ転送する。/official/xxx はそのまま）

test.describe('ブランドサイトと公式サイトのルーティング', () => {
  test('/ei8htplants は ei8ht plants ブランドホームを表示する', /**
     /ei8htplants を開き、ei8ht plantsのブランドホームとブランド用ナビゲーションを表示し、公式サイトのトップヒーローを表示しないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. /ei8htplants を開き、ブランドホームとブランドナビを表示し、公式用ヒーローが出ないことを確認する。
    await page.goto('/ei8htplants')

    await expect(page.locator('.ep-home-page')).toBeVisible()
    const brandNav = page.getByRole('navigation', { name: 'ei8ht plants' })
    await expect(brandNav.getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('href', '/ei8htplants')
    await expect(brandNav.getByRole('link', { name: 'Our Story' })).toHaveAttribute('href', '/ei8htplants/about')
    await expect(brandNav.getByRole('link', { name: 'Plants', exact: true })).toHaveAttribute('href', '/ei8htplants/plants')
    // 「Official Site」は会社の公式ホーム（/）へ
    await expect(brandNav.getByRole('link', { name: 'Official Site' })).toHaveAttribute('href', '/')
    await expect(page.locator('.home-hero')).toHaveCount(0)
  })

  test('トップ URL（/）は会社の公式ホームを表示し、ブランドホームと異なるヘッダーを使う', /**
     * /を開き、公式ホームのヒーローとBrandsリンクを表示し、ei8ht plants用ナビが存在しないことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. /を開き、公式ヒーローとBrandsリンクがあり、ブランド用ナビが表示されないことを確認する。
    await page.goto('/')

    await expect(page.locator('.home-hero')).toBeVisible()
    await expect(page.getByRole('navigation').getByRole('link', { name: 'Brands', exact: true })).toHaveAttribute('href', '/official/brands')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' })).toHaveCount(0)
    // OUR APPROACH の表示・親から渡した紹介リンクも公式ホーム上で確認する。
    const approach = page.locator('.home-action')
    await expect(approach.getByRole('heading', { name: /植物を育て|Grow plants/ })).toBeVisible()
    await expect(approach.getByText(/ひとつの植物から|From one remarkable plant/)).toBeVisible()
    await expect(approach.getByRole('link', { name: /私たちについて|OUR POINT OF VIEW/ })).toHaveAttribute('href', '/official/concept')
    // Galleryの見出し・全件ページへのリンクと、3枚の写真が切れ目なく2周する状態を確認する。
    const galleryHeading = page.getByRole('heading', { name: 'Gallery' })
    const gallerySection = page.locator('section').filter({ has: galleryHeading })
    await expect(galleryHeading).toBeVisible()
    await expect(gallerySection.getByRole('link', { name: 'View All →' })).toHaveAttribute('href', '/official/gallery')
    const galleryImages = gallerySection.locator('img')
    await expect(galleryImages).toHaveCount(MOCK_GALLERY.length * 2)
    for (let index = 0; index < MOCK_GALLERY.length; index += 1) {
      await expect(galleryImages.nth(index)).toHaveAttribute('src', MOCK_GALLERY[index].url)
      await expect(galleryImages.nth(index + MOCK_GALLERY.length)).toHaveAttribute('src', MOCK_GALLERY[index].url)
    }
  })

  test('公式ホームのブランド紹介はPCでhover展開し、スマホで全カードの展開情報を表示する', /**
     * /上のブランドカード3枚とOUR BRANDSリンクを確認し、PCのhover幅切替と390px時の展開情報・縦並びを確かめる。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. PC幅で公式HOMEを開き、ブランド見出し・一覧リンク・3枚のカード順を確認する。
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/')
    const heading = page.getByRole('heading', { name: '私たちのブランド' })
    const section = page.locator('section').filter({ has: heading })
    const cards = section.locator('.brand-strip-item')
    await expect(heading).toBeVisible()
    await expect(section.getByRole('link', { name: /すべてのブランド/ })).toHaveAttribute('href', '/official/brands')
    await expect(cards).toHaveCount(3)
    await expect(cards.nth(0)).toHaveAttribute('href', /ei8htplants\.com/)
    await expect(cards.nth(1)).toHaveAttribute('href', /habitatoides\.com/)
    await expect(cards.nth(2)).toHaveAttribute('href', /huebyei8htplants\.com/)

    // 2. 2枚目へhoverすると幅が先頭カードより広がることを確認する。
    await cards.nth(1).hover()
    // 先頭カードの幅も毎回測り直して「2枚目 − 先頭」を比べる。
    // 先頭カードの幅を hover の直後に1回だけ測ると、負荷が高いときは幅の切り替え（CSS の transition）の途中の値になり、
    // 2枚目が広がり切っても「先頭と同じ幅」となって待ち時間切れになっていた
    await expect.poll(async () => {
      // widths: [先頭カードの幅, 2枚目のカードの幅]
      const widths = await Promise.all([0, 1].map((i) => cards.nth(i).evaluate((card) => card.getBoundingClientRect().width)))
      return widths[1] - widths[0]
    }).toBeGreaterThan(0)

    // 3. 390pxへ変更し、全カードのロゴと遷移表示が見え、説明文が非表示で縦に並ぶことを確認する。
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    for (const [index, description] of [
      'アガベや塊根植物など、個性的なフォルムを持つビザールプランツ。',
      '植物と石、砂、鉢を重ねて仕立てた作品と、自分で仕立てる楽しさを。',
      '植物を陶器の鉢に仕立てて、暮らしに植物を添える。',
    ].entries()) {
      await expect(cards.nth(index).getByText('View Brand')).toBeVisible()
      await expect(cards.nth(index).locator('img').last()).toBeVisible()
      await expect(cards.nth(index).getByText(description, { exact: true })).toHaveCount(0)
      expect(await cards.nth(index).evaluate((card) => card.style.flex)).toBe('')
    }
    const cardBounds = await Promise.all((await cards.all()).map((card) => card.boundingBox()))
    expect(cardBounds.every((bounds) => bounds !== null)).toBe(true)
    expect(cardBounds[0]!.y).toBeLessThan(cardBounds[1]!.y)
    expect(cardBounds[1]!.y).toBeLessThan(cardBounds[2]!.y)
    expect(cardBounds.every((bounds) => Math.abs(bounds!.width - 390) < 1)).toBe(true)
  })

  test('公式ホームのInstagramリンク順とX・Threads共有先を表示する', /**
     * /のInstagramリンク3件の順序・URL・安全属性と、X・Threadsの共有リンクに含まれるURL・本文を確認する。
     * @param page 操作・検証対象のPlaywrightページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 公式HOMEを開き、Instagram見出しを含む領域を特定する。
    await page.goto('/')
    const instagramHeading = page.getByText('Instagram', { exact: true })
    const socialSection = page.locator('section').filter({ has: instagramHeading })
    await expect(instagramHeading).toBeVisible()

    // 2. ロゴ画像を含むリンクを取得し、3ブランドの指定順・href・安全な別タブ属性を確かめる。
    const instagramLinks = socialSection.locator('a').filter({ has: page.locator('img') })
    const expectedInstagramUrls = [
      'https://www.instagram.com/habitatoides/',
      'https://www.instagram.com/ei8ht.plants/',
      'https://www.instagram.com/hue_by.ei8ht.plants/',
    ]
    await expect(instagramLinks).toHaveCount(expectedInstagramUrls.length)
    for (const [index, href] of expectedInstagramUrls.entries()) {
      await expect(instagramLinks.nth(index)).toHaveAttribute('href', href)
      await expect(instagramLinks.nth(index)).toHaveAttribute('target', '_blank')
      await expect(instagramLinks.nth(index)).toHaveAttribute('rel', 'noopener noreferrer')
    }

    // 3. XとThreadsの共有リンクに公式HOMEのURLと固定の共有文が含まれることを確認する。
    const expectedUrl = `${new URL(page.url()).origin}/`
    const expectedText = 'ei8ht plants — Collect the strange.'
    const xShareUrl = new URL(await socialSection.getByRole('link', { name: 'Post on X' }).getAttribute('href') ?? '')
    expect(xShareUrl.origin + xShareUrl.pathname).toBe('https://x.com/intent/tweet')
    expect(xShareUrl.searchParams.get('url')).toBe(expectedUrl)
    expect(xShareUrl.searchParams.get('text')).toBe(expectedText)

    const threadsShareUrl = new URL(await socialSection.getByRole('link', { name: 'Share on Threads' }).getAttribute('href') ?? '')
    expect(threadsShareUrl.origin + threadsShareUrl.pathname).toBe('https://www.threads.net/intent/post')
    expect(threadsShareUrl.searchParams.get('text')).toBe(`${expectedText}\n${expectedUrl}`)
  })

  test('公式サイトの Brands メニューを押すと OUR BRANDS ページへ遷移する', /**
     * 「/」を開く、「Brands」をクリックする、URLが「\/official\/brands$」になること、「Our Brands\.」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 公式サイトの HOME を開き、Brands メニューを選ぶ
    await page.goto('/')
    await page.getByRole('link', { name: 'Brands', exact: true }).click()
    // 2. OUR BRANDS の URL とページ見出しに遷移することを確認する
    await expect(page).toHaveURL(/\/official\/brands$/)
    await expect(page.getByRole('heading', { name: /Our Brands\./ })).toBeVisible()
  })

  test('旧 /official URL は / へ転送され、クエリ・ハッシュを保って公式ホームを表示する', /**
     * 「/official?ref=mail#brands」を開く、URLが「/?ref=mail#brands」になり公式ホームのヒーローが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 旧公式ホームのURLをクエリ・ハッシュつきで開く。
    await page.goto('/official?ref=mail#brands')

    // 2. / へ転送され、クエリとハッシュが残り、公式ホームが表示される（ブランド用ナビは出ない）。
    await expect(page).toHaveURL((url) => url.pathname === '/' && url.search === '?ref=mail' && url.hash === '#brands')
    await expect(page.locator('.home-hero')).toBeVisible()
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' })).toHaveCount(0)
  })

  test('旧 /about・/plants URL は /ei8htplants 配下へ転送され、クエリ・ハッシュを保ってブランドのページを表示する', /**
     * 「/about?x=1#top」「/plants?x=2」を開く、URLが /ei8htplants/about・/ei8htplants/plants になり、ブランド用ナビが表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. /about を開くと /ei8htplants/about へ転送される。
    await page.goto('/about?x=1#top')
    await expect(page).toHaveURL((url) => url.pathname === '/ei8htplants/about' && url.search === '?x=1' && url.hash === '#top')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' })).toBeVisible()
    await expect(page).toHaveTitle('Our Story | ei8ht plants')

    // 2. /plants を開くと /ei8htplants/plants へ転送される。
    await page.goto('/plants?x=2')
    await expect(page).toHaveURL((url) => url.pathname === '/ei8htplants/plants' && url.search === '?x=2')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' })).toBeVisible()
    await expect(page).toHaveTitle('Plants | ei8ht plants')
  })

  test('/official/cancel?id=… は転送されずにそのまま開き、メールの id が入力欄の初期値になる（予約メールのキャンセルのリンク）', /**
     * 「/official/cancel?id=Tok_en-1」を開く、URLが変わらず、予約キャンセルの画面が表示され、キャンセルIDの入力欄に id が入っていることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 予約メールのリンクと同じ形（/official/cancel?id=…）で開く。
    await page.goto('/official/cancel?id=Tok_en-1')
    // 2. 転送されない（パス・クエリがそのまま）。ブランド用ナビも出ない。
    await expect(page).toHaveURL((url) => url.pathname === '/official/cancel' && url.search === '?id=Tok_en-1')
    await expect(page.getByRole('navigation', { name: 'ei8ht plants' })).toHaveCount(0)
    // 3. 予約キャンセルの画面で、メールの id が入力欄の初期値になり、そのまま送れる状態になっている。
    await expect(page.getByRole('heading', { name: '予約キャンセル' })).toBeVisible()
    const idInput = page.getByLabel('キャンセルID')
    await expect(idInput).toHaveValue('Tok_en-1')
    await expect(page.locator('form').getByRole('button')).toBeEnabled()
  })

  test('/official/cancel に id が無いときは入力欄が空で、id を入れて送れる（転送されない）', /**
     * 「/official/cancel」を開く、入力欄が空であることと、IDを入れるとキャンセルが完了することを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/official/cancel')
    await expect(page).toHaveURL((url) => url.pathname === '/official/cancel')
    const idInput = page.getByLabel('キャンセルID')
    await expect(idInput).toHaveValue('')
    // IDを入れて送ると、モックの API が受け付けてキャンセル完了の案内になる
    await idInput.fill('abc123')
    await page.locator('form').getByRole('button').click()
    await expect(page.getByText('キャンセルが完了しました')).toBeVisible()
    await expect(page.getByRole('link', { name: 'イベント一覧へ戻る' })).toHaveAttribute('href', '/official/events')
  })

  test('/ei8htplants 配下にない存在しない URL（/ei8htplants/zzz）は 404 で、戻り先は /ei8htplants', /**
     * 「/ei8htplants/zzz」を開く、404 の案内が出て、「トップページへ」のリンクが /ei8htplants を指すことを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    await page.goto('/ei8htplants/zzz')
    await expect(page.getByRole('heading', { name: 'ページが見つかりません' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/ei8htplants')
    // /official 配下・ほかの存在しない URL の戻り先は公式ホーム（/）
    await page.goto('/zzz')
    await expect(page.getByRole('link', { name: 'トップページへ' })).toHaveAttribute('href', '/')
  })

  test('旧 /brands URL から公式 OUR BRANDS へ移動する', /**
     * 「/brands」を開く、URLが「\/official\/brands$」になること、「Our Brands\.」が画面に表示されることを確認する。
     * @param page 操作・検証対象の Playwright ページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. 旧Brands URLを開くと/official/brandsへ転送され、OUR BRANDSの見出しが表示されることを確認する。
    await page.goto('/brands')

    await expect(page).toHaveURL(/\/official\/brands$/)
    await expect(page.getByRole('heading', { name: /Our Brands\./ })).toBeVisible()
  })

  test('公式ホームのShopに商品3件と詳細リンク、View All、売切れを表示する', /**
     * /上でMOCK_PRODUCTSの商品順・詳細URL・Shop一覧URLと、stock=0の売切れ表示を確かめる。
     * @param page 操作・検証対象のPlaywrightページ。
     * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
     */
    async ({ page }) => {
    // 1. /を開き、Shop見出しと商品fixtureと同じ3カードを確認する。
    await page.goto('/')
    const heading = page.getByRole('heading', { name: 'Shop' })
    const section = page.locator('section').filter({ has: heading })
    const cards = section.locator('.home-shop-card')
    await expect(heading).toBeVisible()
    await expect(cards).toHaveCount(MOCK_PRODUCTS.length)

    // 2. カード順、詳細URL、価格、一覧リンクが商品データと一致することを確認する。
    for (const [index, product] of MOCK_PRODUCTS.entries()) {
      await expect(cards.nth(index)).toHaveAttribute('href', `/official/shop/${product.id}`)
      await expect(cards.nth(index)).toContainText(product.name)
      await expect(cards.nth(index)).toContainText(`¥${product.price.toLocaleString('ja-JP')}`)
    }
    await expect(section.getByRole('link', { name: 'View All →' })).toHaveAttribute('href', '/official/shop')

    // 3. fixture内の在庫切れ商品にはSOLD OUTを表示し、在庫あり商品には表示しない。
    await expect(cards.nth(2).getByText('SOLD OUT', { exact: true })).toBeVisible()
    await expect(cards.nth(0).getByText('SOLD OUT', { exact: true })).toHaveCount(0)
  })
})
