import { test, expect } from './fixtures'

// 古い「サイト画像」の URL（/admin/site-images）は「ページ画像の編集」の HUE に転送される。
// 転送先で HUE の写真を差し替えて保存し、同じタブで開いた HUE のトップページに反映されることを確かめる。
// API は MSW のモックで受ける（保存値はこのタブのメモリにだけ持つので、ページは再読み込みせずに移る）。

test('E2E-V-01: 古いサイト画像の URL はページ画像の編集（HUE）へ転送され、写真を入れて保存できる', /**
   * /admin/site-images を開くと /admin/page-editor/hue に転送されることを確かめ、hue-color-01 に画像を入れて保存する。
   * 保存の完了までを確かめる（/hue が専用ドメインへ転送されるため、HUE のトップ側の確認は外した）。
   * @param page 操作・検証対象の Playwright ページ。
   * @returns {Promise<void>} すべての画面アサーションが完了したときに解決する。
   */
  async ({ page }) => {
  // 1. 古い URL を開くと HUE の編集画面へ転送され、写真をアップロードして保存できる
  await page.goto('/admin/site-images')
  await expect(page).toHaveURL(/\/admin\/page-editor\/hue$/)
  await expect(page.getByRole('heading', { name: 'ページ画像の編集' })).toBeVisible()
  await page.getByTestId('page-editor-slot-hue-color-01').click()
  await page.getByLabel('画像を選ぶ').setInputFiles('public/img/habitatOides/habitat_oides_hero.jpg')
  await expect(page.getByTestId('page-editor-changed-count')).toHaveText('変更 1 件（未保存）')
  await page.getByTestId('page-editor-save').click()
  await expect(page.getByText('1 件を保存しました。公開ページに反映されます。')).toBeVisible()

  // 注: 公式ドメインの /hue は huebyei8htplants.com へ転送するようになり、E2E（127.0.0.1）では HUE のトップを開けない。
  // 保存した写真が HUE のトップの6つの色見本に出る確認（PC 6 列・スマホ 3 列）は、いまは自動では確認していない（HUE のトップの表示は Vitest で確認）。
})
