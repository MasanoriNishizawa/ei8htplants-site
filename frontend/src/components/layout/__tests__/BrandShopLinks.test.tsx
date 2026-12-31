/**
 * 各ブランドのサイトから公式ショップへのリンクのテスト（ショップ統合 段階 2）
 * - ei8ht plants のヘッダー・ブランドページ・Plants ページの Shop 系リンクは /official/shop?brand=ei8htplants を指す
 * - 旧ブランド別ショップ（/ei8htplants/shop）を指すリンクは残っていない
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Ei8htPlantsHeader from '../Ei8htPlantsHeader'
import Ei8htPlants from '../../../pages/brands/ei8htplants/Ei8htPlants'
import Ei8htPlantsPlants from '../../../pages/brands/ei8htplants/Ei8htPlantsPlants'
import { LangProvider } from '../../../lib/lang/lang'
import { officialShopBrandPath } from '../../../lib/shop/shopBrands'

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
})

/**
 * 部品を描画し、ページ内のすべてのリンクの href を返す
 * @param ui - 描画する部品
 * @returns href の配列
 */
function hrefsOf(ui: React.ReactElement): string[] {
  render(<LangProvider><MemoryRouter>{ui}</MemoryRouter></LangProvider>)
  return screen.getAllByRole('link', { hidden: true }).map((a) => a.getAttribute('href') ?? '')
}

describe('officialShopBrandPath', () => {
  it.each([
    ['ei8htplants', '/official/shop?brand=ei8htplants'],
    ['habitat-oides', '/official/shop?brand=habitat-oides'],
    ['hue', '/official/shop?brand=hue'],
  ] as const)('FE-LK-01 %s のチェック付き公式ショップのパスは %s', (brand, path) => {
    expect(officialShopBrandPath(brand)).toBe(path)
  })
})

describe('ei8ht plants のサイトの Shop リンク', () => {
  it('FE-LK-02 ヘッダーの Shop（PC・スマホのメニュー両方）は公式ショップの ei8ht plants のチェック付きを指し、旧ショップへのリンクは無い', () => {
    const hrefs = hrefsOf(<Ei8htPlantsHeader />)
    expect(hrefs.filter((h) => h === '/official/shop?brand=ei8htplants').length).toBe(2)
    expect(hrefs.some((h) => h.startsWith('/ei8htplants/shop'))).toBe(false)
  })

  it('FE-LK-03 ブランドのホームの「オンラインストアへ」は公式ショップの ei8ht plants のチェック付きを指す', () => {
    const hrefs = hrefsOf(<Ei8htPlants />)
    expect(hrefs).toContain('/official/shop?brand=ei8htplants')
    expect(hrefs.some((h) => h.startsWith('/ei8htplants/shop'))).toBe(false)
  })

  it('FE-LK-04 Plants ページの「オンラインストアへ」は公式ショップの ei8ht plants のチェック付きを指す', () => {
    const hrefs = hrefsOf(<Ei8htPlantsPlants />)
    expect(hrefs).toContain('/official/shop?brand=ei8htplants')
    expect(hrefs.some((h) => h.startsWith('/ei8htplants/shop'))).toBe(false)
  })
})
