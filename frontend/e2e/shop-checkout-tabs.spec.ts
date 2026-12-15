// 購入画面（Checkout）を同じブラウザの 2 つのタブで開いたときの、購入手続きの排他制御（Web Locks 'ei8ht-checkout'）を実ブラウザで確かめる E2E。
//
// 背景: 購入 ID・完了した購入の記録は localStorage でタブ間で共有している。タブ A が決済の応答待ちの間にタブ B が同じ内容で
//   注文を送ると、同じ購入の二重決済や別の購入 ID の上書きが起きうる。そこで「再確認 → 購入 ID の決定 → 注文 API → 応答の処理」を
//   Web Locks のロックの中で行い、別のタブが手続き中の間は待つ。jsdom の偽のロックでは実際のタブ間の動きを確かめられないので、
//   同じ context（localStorage と Web Locks を共有）の 2 ページで確かめる。
//
// 仕組み（shop-checkout-confirm.spec.ts と同じ。外部へは接続しない）:
//   1. Square の SDK は、script の src に squarecdn の URL が入れられたときにダミーの SDK（常にトークンを返す）の data: URL へ差し替える
//   2. 購入画面は localhost では Square を読み込まないので、ホスト名が shop.localhost の同じ開発サーバーを開く
//   3. 注文の応答を止めるために、ページの fetch を包んで POST /api/orders だけ合図が来るまで保留する
//      （MSW のサービスワーカーが取りに行く要求は page.route から見えないため、page.route は使わない）
//   4. 注文の送信（POST /api/orders）の回数は page.on('request') で数える
import { test, expect, waitForAppReady, type Page } from './fixtures'

/** 開発サーバーのオリジン（playwright.config.ts のポートに合わせる） */
const ORIGIN = 'http://shop.localhost:4174'

/** ダミーの Square SDK（カード入力欄は取り付けも何もせず、トークン化は常に成功する） */
const FAKE_SQUARE_SDK = `
  window.Square = {
    payments: () => ({
      card: async () => ({
        attach: async () => {},
        tokenize: async () => ({ status: 'OK', token: 'tok-e2e' }),
        destroy: () => {},
      }),
    }),
  };
`

/** 別のタブが手続き中のときの案内 */
const LOCK_NOTICE = '別のタブで注文の手続き中です。終わるまでお待ちください。'

/**
 * Square の SDK をダミーに差し替え、POST /api/orders の回数を数える準備をする（ページを開く前に呼ぶ）
 * @param page - 対象のページ
 * @returns 注文の送信の回数を返す関数
 */
async function prepare(page: Page): Promise<() => number> {
  // 1. script の src が squarecdn なら、ダミーの SDK の data: URL に差し替える
  await page.addInitScript((sdk) => {
    /** 元の src の設定処理 */
    const desc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src')!
    Object.defineProperty(HTMLScriptElement.prototype, 'src', {
      ...desc,
      set(value: string) {
        desc.set!.call(this, String(value).includes('squarecdn.com') ? `data:application/javascript,${encodeURIComponent(sdk)}` : value)
      },
    })
  }, FAKE_SQUARE_SDK)
  // 2. 注文の送信の回数を数える
  let count = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/orders') count += 1
  })
  return () => count
}

/**
 * このページの POST /api/orders を、window.__releaseOrder() が呼ばれるまで保留する（ページを開く前に呼ぶ）。
 * 保留に入ると window.__orderHeld が true になる（注文の応答待ちの状態を作るため）
 * @param page - 対象のページ
 * @returns 戻り値なし
 */
async function holdOrderResponse(page: Page): Promise<void> {
  await page.addInitScript(() => {
    /** 保留を解く関数の入れ物 */
    let release: () => void = () => {}
    /** 解かれたら解決する Promise */
    const released = new Promise<void>((r) => { release = r })
    const w = window as unknown as { __orderHeld: boolean; __releaseOrder: () => void }
    w.__orderHeld = false
    w.__releaseOrder = release
    /** 元の fetch */
    const origFetch = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      /** 要求の URL とメソッド */
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      if (method === 'POST' && new URL(url, location.href).pathname === '/api/orders') {
        w.__orderHeld = true
        await released
      }
      return origFetch(input, init)
    }
  })
}

/**
 * ページを開いて、アプリの準備ができるまで待つ
 * @param page - 対象のページ
 * @param path - 開くパス
 * @returns 戻り値なし
 */
async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${ORIGIN}${path}`)
  await waitForAppReady(page)
}

/**
 * 購入画面の必須項目を入れ、東京都を選んで送料が出るまで待つ
 * @param page - 対象のページ
 * @returns 戻り値なし
 */
async function fillForm(page: Page): Promise<void> {
  await page.getByLabel('お名前 *').fill('山田 花子')
  await page.getByLabel('メールアドレス *').fill('hanako@example.com')
  await page.getByLabel('郵便番号 *').fill('150-0001')
  await page.getByLabel('都道府県 *').selectOption('東京都')
  await page.getByLabel('市区町村 *').fill('渋谷区')
  await page.getByLabel('番地・建物名 *').fill('神宮前1-1-1')
  await expect(page.getByRole('button', { name: /注文を確定する/ })).toBeEnabled()
  await expect(page.getByTestId('shipping-total')).toHaveText(/¥/)
}

/**
 * 商品（p-1）を 1 個カートに入れる（カートは localStorage に残り、同じ context の別のタブでも使える）
 * @param page - 対象のページ
 * @returns 戻り値なし
 */
async function addToCart(page: Page): Promise<void> {
  await open(page, '/official/shop/p-1')
  await page.getByRole('button', { name: /カートに入れる/ }).click()
  await expect(page.getByRole('link', { name: /カート \(1\)/ })).toBeVisible()
}

test.describe('購入画面を 2 つのタブで開いたときの排他制御', () => {
  test('タブ A が決済の応答待ちの間、タブ B は案内を出して待ち、A の完了後は同じ内容の完了の確認が出て二重に送られない', async ({ page: pageA, context }) => {
    const countA = await prepare(pageA)
    await holdOrderResponse(pageA)
    // 1. タブ A: カートに入れて購入画面を開き、注文する（応答は保留される）
    await addToCart(pageA)
    await open(pageA, '/official/checkout')
    await fillForm(pageA)
    // 2. タブ B: 同じカートで購入画面を開く
    const pageB = await context.newPage()
    const countB = await prepare(pageB)
    await open(pageB, '/official/checkout')
    await fillForm(pageB)
    // 3. A が注文を送り、応答待ちになる
    await pageA.getByRole('button', { name: /注文を確定する/ }).click()
    await pageA.waitForFunction(() => (window as unknown as { __orderHeld: boolean }).__orderHeld === true)
    // 4. B でも注文すると、案内が出て、ボタンは押せず、注文は送られない
    await pageB.getByRole('button', { name: /注文を確定する/ }).click()
    await expect(pageB.getByText(LOCK_NOTICE)).toBeVisible()
    await expect(pageB.getByRole('status').filter({ hasText: LOCK_NOTICE })).toBeVisible()
    await expect(pageB.getByRole('button', { name: /注文を確定する|処理中/ })).toBeDisabled()
    await pageB.waitForTimeout(500)
    expect(countB()).toBe(0)
    expect(countA()).toBe(0)
    // 5. A の応答を返すと、A は完了ページへ移る
    await pageA.evaluate(() => (window as unknown as { __releaseOrder: () => void }).__releaseOrder())
    await expect(pageA).toHaveURL(/order\/complete/)
    expect(countA()).toBe(1)
    // 6. B は、同じ内容の注文が完了している確認の枠が出て、注文は送られない（案内は消える）
    await expect(pageB.getByText(/同じ内容のご注文が完了しています/)).toBeVisible()
    await expect(pageB.getByRole('button', { name: 'もう一度注文する' })).toBeEnabled()
    await expect(pageB.getByText(LOCK_NOTICE)).toHaveCount(0)
    expect(countB()).toBe(0)
  })

  test('別のタブがロックを持ったまま 60 秒たつと、時間切れの文言が出て、注文は送られず、保存済みの購入 ID も変わらない', async ({ page: pageA, context }) => {
    const countA = await prepare(pageA)
    // 1. タブ A: カートに入れて購入画面を開き、保存済みの購入 ID（今の内容と同じ署名）を用意する
    await addToCart(pageA)
    await open(pageA, '/official/checkout')
    await fillForm(pageA)
    /** 保存済みの購入 ID（今の内容と同じ署名） */
    const stored = { signature: JSON.stringify([['p-1:1'], '東京都']), id: '11111111-1111-4111-8111-111111111111' }
    await pageA.evaluate((v) => localStorage.setItem('ei8ht-checkout-id', JSON.stringify(v)), stored)
    // 2. タブ B: 購入手続きのロックを取ったまま手放さない（別のタブが手続き中の状態）
    const pageB = await context.newPage()
    await open(pageB, '/official/checkout')
    await pageB.evaluate(() => new Promise<void>((acquired) => {
      void navigator.locks.request('ei8ht-checkout', () => { acquired(); return new Promise<void>(() => {}) })
    }))
    // 3. A の時計を偽物にして（以後に仕掛けるタイマーが対象）注文する。案内が出る
    await pageA.clock.install()
    await pageA.getByRole('button', { name: /注文を確定する/ }).click()
    await expect(pageA.getByText(LOCK_NOTICE)).toBeVisible()
    // 4. 60 秒進めると、時間切れの文言が出て案内は消え、注文は送られず、購入 ID は変わらない
    await pageA.clock.runFor(60_000)
    await expect(pageA.getByText('別のタブでの注文の手続きが終わりませんでした。時間をおいてもう一度お試しください。')).toBeVisible()
    await expect(pageA.getByText(LOCK_NOTICE)).toHaveCount(0)
    expect(countA()).toBe(0)
    expect(JSON.parse((await pageA.evaluate(() => localStorage.getItem('ei8ht-checkout-id')))!)).toEqual(stored)
  })
})
