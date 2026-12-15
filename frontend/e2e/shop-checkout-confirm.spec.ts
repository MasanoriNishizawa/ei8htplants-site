// 購入画面（Checkout）の確認の枠で、入力欄の Enter（暗黙の送信）が確認を承認しないことを実ブラウザで確かめる E2E。
//
// 背景: 確認の枠（「もう一度注文する」「内容を確認して注文する」）のボタンは type="button" で、押すと確認済みにして
//   フォームの検証と送信へ進む。以前は type="submit" だったため、名前などの入力欄で Enter を押すと既定の送信ボタンとして
//   この確認ボタンが押され、確認なしで二重に注文が送られていた。jsdom ではこの暗黙の送信の挙動を再現できないため、実ブラウザで確かめる。
//
// 仕組み:
//   1. Square の SDK は本物を読み込まない（外部へ接続しない）。script 要素の src に squarecdn の URL が入れられたとき、
//      ダミーの SDK（カード入力欄が常にトークンを返す）を中身にした data: URL に差し替える。
//      page.route は使えない（MSW のサービスワーカーが取りに行く要求は page.route から見えず、本物の SDK を取りに行ってしまうため）
//   2. 購入画面は localhost（ホスト名そのもの）では Square を読み込まないので、ホスト名が shop.localhost（localhost の別名。
//      Chrome は 127.0.0.1 に解決し、安全なオリジンとして MSW のサービスワーカーも動く）の同じ開発サーバーを開く
//   3. 注文の送信（POST /api/orders）は MSW が成功を返す。page.on('request') でページからの送信の回数を数える
//   4. ダミーの Square の ID は playwright.config.ts の webServer.env で開発サーバーに渡している
import { test, expect, type Page } from './fixtures'

/** 開発サーバーのオリジン（playwright.config.ts のポートに合わせる。ホスト名は Square を読み込ませるための別名） */
const ORIGIN = 'http://shop.localhost:4174'

/** ダミーの Square SDK（window.Square。カード入力欄は取り付けも何もせず、トークン化は常に成功する） */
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

/**
 * Square の SDK をダミーに差し替え、ページからの POST /api/orders の回数を数える準備をする（ページを開く前に呼ぶ）
 * @param page - 対象のページ
 * @returns 注文の送信の回数を返す関数
 */
async function prepare(page: Page): Promise<() => number> {
  // 1. script 要素の src に squarecdn の URL が入れられたら、ダミーの SDK を中身にした data: URL に差し替える（ページの JS より先に動かす）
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
  // 2. 注文の送信（POST /api/orders）の回数を数える
  let count = 0
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/orders') count += 1
  })
  return () => count
}

/**
 * 商品（p-1）を 1 個カートに入れて購入画面を開き、必須項目を入れて東京都を選ぶ（送料が出るまで待つ）
 * @param page - 対象のページ
 * @returns 戻り値なし
 */
async function openCheckoutFilled(page: Page): Promise<void> {
  // 1. カートに入れて購入画面へ（画面の中のリンクで移る。ページを開き直すとカートは localStorage から戻る）
  await page.goto(`${ORIGIN}/official/shop/p-1`)
  await page.getByRole('button', { name: /カートに入れる/ }).click()
  await expect(page.getByRole('link', { name: /カート \(1\)/ })).toBeVisible()
  await page.goto(`${ORIGIN}/official/checkout`)
  // 2. 必須項目を入れる
  await fillForm(page)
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
  // 送料が決まる（注文ボタンに合計が出る）まで待つ
  await expect(page.getByRole('button', { name: /注文を確定する/ })).toBeEnabled()
  await expect(page.getByTestId('shipping-total')).toHaveText(/¥/)
}

test.describe('購入画面の確認の枠と Enter（暗黙の送信）', () => {
  test('「もう一度注文する」の枠が出ているとき、入力欄で Enter を押しても注文は送られず、ボタンを押すと送られる', async ({ page }) => {
    const orderCount = await prepare(page)
    // 1. 1 回目の注文を成功させる（完了の記録が localStorage に残る）
    await openCheckoutFilled(page)
    await page.getByRole('button', { name: /注文を確定する/ }).click()
    await expect(page).toHaveURL(/order\/complete/)
    expect(orderCount()).toBe(1)
    // 2. 同じ内容でもう一度購入画面を開いて送信すると、確認の枠が出て注文は送られない
    await openCheckoutFilled(page)
    await page.getByRole('button', { name: /注文を確定する/ }).click()
    const repeat = page.getByRole('button', { name: 'もう一度注文する' })
    await expect(repeat).toBeVisible()
    await expect(repeat).toHaveAttribute('type', 'button')
    expect(orderCount()).toBe(1)
    // 3. 名前の欄で Enter を押しても、確認の枠は出たままで注文は送られない
    await page.getByLabel('お名前 *').press('Enter')
    await page.waitForTimeout(500)
    await expect(repeat).toBeVisible()
    expect(orderCount()).toBe(1)
    // 4. 確認のボタンを押すと注文が送られる
    await repeat.click()
    await expect.poll(orderCount).toBe(2)
  })

  test('前回の手続きが残るときは Enter を押しても送られず購入 ID を保持する', async ({ page }) => {
    const orderCount = await prepare(page)
    // 1. 今と内容の違う前回の購入 ID が端末に保存されている状態にして、購入画面を開く（ページを開く前に仕込む）
    await page.addInitScript(() => {
      if (!localStorage.getItem('ei8ht-checkout-id')) {
        localStorage.setItem('ei8ht-checkout-id', JSON.stringify({ signature: '[["p-9:2"],"東京都"]', id: '11111111-1111-4111-8111-111111111111' }))
      }
    })
    await openCheckoutFilled(page)
    // 2. 送信すると、内容変更の確認の枠が出て注文は送られない
    await page.getByRole('button', { name: /注文を確定する/ }).click()
    const confirm = page.getByRole('button', { name: '前回の注文の状況を確認する' })
    await expect(confirm).toBeVisible()
    await expect(confirm).toHaveAttribute('type', 'button')
    await expect(page.getByRole('button', { name: '内容を確認して注文する' })).toHaveCount(0)
    expect(orderCount()).toBe(0)
    // 3. 名前の欄で Enter を押しても、確認の枠は出たままで注文は送られない
    await page.getByLabel('お名前 *').press('Enter')
    await page.waitForTimeout(500)
    await expect(confirm).toBeVisible()
    expect(orderCount()).toBe(0)
    // 4. 前回の購入 ID を保持し、新しい注文を送っていない
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('ei8ht-checkout-id')!).id)).toBe('11111111-1111-4111-8111-111111111111')
    expect(orderCount()).toBe(0)
  })
})
