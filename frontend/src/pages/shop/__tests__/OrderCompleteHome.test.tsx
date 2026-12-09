/**
 * 注文完了（pages/shop/OrderComplete.tsx）の「トップへ」リンクのテスト
 * - Habitat Oides・HUE のスコープ: ブランド専用ドメインの正規 URL へ <a href> で直接移動する（homeExternal: true）
 * - 公式・ei8ht plants のスコープ: サイト内リンク（/ や /ei8htplants）
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import OrderComplete from '../OrderComplete'
import { LangProvider } from '../../../lib/lang/lang'
import { BRAND_SITE_URLS } from '../../../lib/brand/siteHost'
import {
  ShopScopeRoute, OFFICIAL_SHOP_SCOPE, EI8HTPLANTS_SHOP_SCOPE, HABITAT_OIDES_SHOP_SCOPE, HUE_SHOP_SCOPE, type ShopScope,
} from '../../../lib/shop/shopScope'

beforeEach(() => {
  localStorage.setItem('site-lang', 'ja')
})

/**
 * 指定スコープで注文完了画面を描画し、「トップへ」リンクの href を返す
 * @param scope - ショップのスコープ
 * @returns 「トップへ」リンクの href 属性
 */
function homeHref(scope: ShopScope): string | null {
  render(
    <LangProvider>
      <MemoryRouter initialEntries={[scope.completePath]}>
        <Routes><Route element={<ShopScopeRoute scope={scope} />}><Route path={scope.completePath} element={<OrderComplete />} /></Route></Routes>
      </MemoryRouter>
    </LangProvider>,
  )
  return screen.getByRole('link', { name: 'トップへ' }).getAttribute('href')
}

describe('OrderComplete の「トップへ」', () => {
  it('Habitat Oides のショップでは habitatoides.com の正規 URL へ向く', () => {
    expect(HABITAT_OIDES_SHOP_SCOPE.homeExternal).toBe(true)
    expect(homeHref(HABITAT_OIDES_SHOP_SCOPE)).toBe(BRAND_SITE_URLS['habitat-oides'])
  })

  it('HUE のショップでは huebyei8htplants.com の正規 URL へ向く', () => {
    expect(HUE_SHOP_SCOPE.homeExternal).toBe(true)
    expect(homeHref(HUE_SHOP_SCOPE)).toBe(BRAND_SITE_URLS.hue)
  })

  it('ei8ht plants のショップはサイト内の /ei8htplants へ向く', () => {
    expect(EI8HTPLANTS_SHOP_SCOPE.homeExternal).toBe(false)
    expect(homeHref(EI8HTPLANTS_SHOP_SCOPE)).toBe('/ei8htplants')
  })

  it('公式ショップはサイト内の / へ向く', () => {
    expect(OFFICIAL_SHOP_SCOPE.homeExternal).toBe(false)
    expect(homeHref(OFFICIAL_SHOP_SCOPE)).toBe('/')
  })
})
