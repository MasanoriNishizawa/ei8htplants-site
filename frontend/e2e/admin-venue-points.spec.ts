/**
 * 管理画面の会場ポイント（/admin/venue-points）の画面テスト。
 * 1. 左メニューの「会場ポイント」から画面が開き、「QR を読み取る」ボタンと付与の一覧が出る
 * 2. ポイントの使用つきの QR（会員が 200 ポイント使用を選んだ QR）を読み取り、使用と付与を 1 回の操作で行い、
 *    一覧の「使用あり」と、取り消しで使用分も戻ることまでを確かめる
 *
 * カメラについて: ヘッドレスブラウザには本物のカメラも会員証の QR も無いため、2. ではページを開く前に
 * getUserMedia（canvas の映像を返す）と BarcodeDetector（決まったトークンを返す）を差し替える。
 * 画面の流れ（読み取り → 確認 → 金額 → 確認ダイアログ → 完了）は本物の部品のまま通す。
 * API は MSW のモック（src/mocks/memberHandlers.ts）で、先頭が 'u' のトークンは「200 ポイント使用」の QR として扱われる。
 * 本番のデータベースには接続しない。
 */
import { test, expect, type Page } from './fixtures'

/** 200 ポイント使用の QR として扱われるテスト用のトークン（43 文字の base64url。先頭 'u'） */
const USE_TOKEN = `u${'A'.repeat(42)}`

/**
 * ページを開く前に、カメラと QR の読み取りを差し替える
 * - getUserMedia: 中身が少しずつ変わる canvas の映像を返す（video が再生できる状態になるように）
 * - BarcodeDetector: どの映像からも、渡したトークンを読み取ったことにする
 * @param page - 対象のページ
 * @param token - 読み取ったことにするトークン
 * @returns 終わったら解決する Promise
 */
async function stubCamera(page: Page, token: string) {
  await page.addInitScript((value: string) => {
    // 1. 映像の元になる小さな canvas（50 ミリ秒ごとに色を変えて、映像のコマを作る）
    /** 映像の元の canvas */
    const canvas = document.createElement('canvas')
    canvas.width = 64
    canvas.height = 64
    /** 描画の道具 */
    const ctx = canvas.getContext('2d')
    /** 色の切り替えの数 */
    let n = 0
    window.setInterval(() => {
      n += 1
      if (ctx) { ctx.fillStyle = n % 2 === 0 ? '#ffffff' : '#eeeeee'; ctx.fillRect(0, 0, 64, 64) }
    }, 50)
    // 2. カメラの代わり
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: async () => canvas.captureStream(10) },
    })
    // 3. QR の読み取りの代わり
    Object.defineProperty(window, 'BarcodeDetector', {
      configurable: true,
      value: class {
        /**
         * どの映像からも、決まったトークンを読み取ったことにする
         * @returns 読み取った結果
         */
        async detect() { return [{ rawValue: value }] }
      },
    })
  }, token)
}

test.describe('管理画面の会場ポイント', () => {
  test('左メニューの「会場ポイント」から開くと、「QR を読み取る」ボタンと付与の一覧が出る', async ({ page }) => {
    await page.goto('/admin')
    await page.getByRole('link', { name: '会場ポイント', exact: true }).click()
    await expect(page).toHaveURL(/\/admin\/venue-points$/)
    await expect(page.getByRole('heading', { name: '会場ポイント' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'QR を読み取る' })).toBeVisible()
    await expect(page.getByText('まだ付与はありません。')).toBeVisible()
  })

  test('200 ポイント使用の QR を読み取ると、内訳を出して使用と付与を同時に行い、取り消しで使用分も戻る', async ({ page }) => {
    // 確認ダイアログは文を控えてから「はい」にする
    /** 出た確認ダイアログの文 */
    const dialogs: string[] = []
    page.on('dialog', (d) => { dialogs.push(d.message()); void d.accept() })
    await stubCamera(page, USE_TOKEN)

    // 1. ポイント機能を ON にする（MSW のモックはページの中にあるので、画面の中の移動で状態を引き継ぐ）
    await page.goto('/admin/members?points=open')
    await page.getByRole('button', { name: 'ON にする' }).click()
    await expect(page.getByText(/ポイント機能を ON にしました。/)).toBeVisible()

    // 2. 左メニューから会場ポイントへ移り、QR を読み取る
    await page.getByRole('link', { name: '会場ポイント', exact: true }).click()
    await page.getByRole('button', { name: 'QR を読み取る' }).click()

    // 3. QR に結びついた使用ポイントと、使えるかが出る
    await expect(page.getByTestId('venue-use-banner')).toHaveText('この QR は 200 ポイント使用')
    await expect(page.getByText('使用できます')).toBeVisible()

    // 4. 購入金額 3,000 円の内訳: 使用 200・お支払い 2,800 円・付与 28（付与率 1%）
    await page.getByLabel(/購入金額/).fill('3000')
    const breakdown = page.getByLabel('内訳')
    await expect(breakdown).toContainText('3,000 円')
    await expect(breakdown).toContainText('− 200 ポイント')
    await expect(breakdown).toContainText('2,800 円')
    await expect(breakdown).toContainText('28 ポイント')

    // 5. 確定すると、使用と付与の結果が出る（残高 1,200 − 200 + 28 = 1,028）
    await page.getByRole('button', { name: 'ポイントを使用・付与する' }).click()
    await expect(page.getByText('200 ポイントを使用し、28 ポイントを付与しました（残高 1,028）')).toBeVisible()
    expect(dialogs[dialogs.length - 1]).toContain('使用ポイント: 200 ポイント')

    // 6. 一覧に「使用あり」と使用ポイントが出る
    const row = page.getByRole('listitem').filter({ hasText: '使用あり' })
    await expect(row).toContainText('3,000 円（使用 200 ポイント） → 28 ポイント')

    // 7. 取り消すと、確認ダイアログで使用分も戻ることを知らせ、使用分を戻した結果が出る
    await row.getByRole('button', { name: '取り消す' }).click()
    await row.getByLabel(/取り消しの理由/).fill('金額の入力ミス')
    await row.getByRole('button', { name: '取り消しを確定する' }).click()
    await expect(page.getByText('28 ポイントを取り消し、使用 200 ポイントを戻しました（残高 1,200）。')).toBeVisible()
    expect(dialogs[dialogs.length - 1]).toContain('使用 200 ポイントも戻ります。')
  })
})
