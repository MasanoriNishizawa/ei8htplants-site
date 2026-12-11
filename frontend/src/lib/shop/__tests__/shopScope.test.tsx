/**
 * lib/shop/shopScope.tsx（ショップのスコープ）のテスト
 * - 公式・ei8ht plants・Habitat Oides・HUE の各スコープの値（ブランド・パス・外部リンクか）
 * - Provider の外では公式ショップの値になること、ShopScopeRoute で子の画面へ値が渡ること
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BRAND_SITE_URLS } from '../../brand/siteHost'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import {
  OFFICIAL_SHOP_SCOPE, EI8HTPLANTS_SHOP_SCOPE, HABITAT_OIDES_SHOP_SCOPE, HUE_SHOP_SCOPE,
  ShopScopeRoute, useShopScope, type ShopScope,
} from '../shopScope'

/** 現在のスコープのブランドとショップのパスを表示する確認用の部品 */
function Probe() {
  const scope = useShopScope()
  return <div data-testid="probe">{`${scope.brand ?? 'all'}|${scope.shopPath}`}</div>
}

describe('各ショップのスコープの値', () => {
  it('公式ショップはブランドで絞らず、/official 配下のパスとジャーナルを持つ', () => {
    expect(OFFICIAL_SHOP_SCOPE).toMatchObject({
      brand: null, shopPath: '/official/shop', cartPath: '/official/cart', checkoutPath: '/official/checkout', homeExternal: false,
      completePath: '/official/order/complete', showJournal: true, contactExternal: false,
    })
  })

  it('ei8ht plants のショップは ei8htplants で絞り、購入手続き・注文完了も /ei8htplants/shop 配下に置き、ジャーナルは出さない', () => {
    expect(EI8HTPLANTS_SHOP_SCOPE).toMatchObject({
      brand: 'ei8htplants', shopPath: '/ei8htplants/shop', showJournal: false, homePath: '/ei8htplants',
      cartPath: '/ei8htplants/shop/cart', checkoutPath: '/ei8htplants/shop/checkout', completePath: '/ei8htplants/shop/order/complete',
    })
  })

  it('Habitat Oides のショップは ei8htplants.com 上の /habitatoides/shop 配下で閉じ、お問い合わせも同じドメイン（公式のお問い合わせ）で開く', () => {
    // 1. ブランド・各遷移先パス・ホームの戻り先
    expect(HABITAT_OIDES_SHOP_SCOPE).toMatchObject({
      brand: 'habitat-oides', shopPath: '/habitatoides/shop', cartPath: '/habitatoides/shop/cart', checkoutPath: '/habitatoides/shop/checkout',
      completePath: '/habitatoides/shop/order/complete', showJournal: false,
      // トップへ戻るリンクはブランドの専用ドメインの正規 URL へ直接移動する（ei8htplants.com 上の /habitatoides 経由の転送を避ける）
      homePath: BRAND_SITE_URLS['habitat-oides'], homeExternal: true,
    })
    // 2. お問い合わせは別ドメインへ出ず、公式のお問い合わせページ（パス）を使う
    expect(HABITAT_OIDES_SHOP_SCOPE.contactExternal).toBe(false)
    expect(HABITAT_OIDES_SHOP_SCOPE.contactUrl).toBe('/official/contact')
  })

  it('HUE のショップは /hue/shop 配下で閉じ、ブランドと名前だけ Habitat Oides と異なる', () => {
    expect(HUE_SHOP_SCOPE).toMatchObject({
      brand: 'hue', shopPath: '/hue/shop', cartPath: '/hue/shop/cart', checkoutPath: '/hue/shop/checkout',
      completePath: '/hue/shop/order/complete', showJournal: false, homePath: BRAND_SITE_URLS.hue, homeExternal: true,
      contactExternal: false, contactUrl: '/official/contact',
    })
    expect(HUE_SHOP_SCOPE.shopName).not.toBe(HABITAT_OIDES_SHOP_SCOPE.shopName)
    expect(HUE_SHOP_SCOPE.shareLabel).not.toBe(HABITAT_OIDES_SHOP_SCOPE.shareLabel)
  })

  it('3 ブランドのショップのパスは互いに重ならず、すべてブランドのパス配下に収まる', () => {
    const scopes = [EI8HTPLANTS_SHOP_SCOPE, HABITAT_OIDES_SHOP_SCOPE, HUE_SHOP_SCOPE]
    // 一覧・カート・購入手続き・注文完了の 12 本がすべて別のパス
    const paths = scopes.flatMap((s) => [s.shopPath, s.cartPath, s.checkoutPath, s.completePath])
    expect(new Set(paths).size).toBe(12)
    // カート・購入手続き・注文完了は、それぞれの shopPath 配下にある
    for (const s of scopes) {
      expect(s.cartPath.startsWith(`${s.shopPath}/`)).toBe(true)
      expect(s.checkoutPath.startsWith(`${s.shopPath}/`)).toBe(true)
      expect(s.completePath.startsWith(`${s.shopPath}/`)).toBe(true)
    }
  })
})

describe('useShopScope / ShopScopeRoute', () => {
  it('Provider の外では公式ショップの値になる', () => {
    render(<Probe />)
    expect(screen.getByTestId('probe')).toHaveTextContent('all|/official/shop')
  })

  it('ShopScopeRoute の子の画面には、渡したスコープの値が届く', () => {
    const scope: ShopScope = HUE_SHOP_SCOPE
    render(
      <MemoryRouter initialEntries={['/hue/shop']}>
        <Routes>
          <Route element={<ShopScopeRoute scope={scope} />}>
            <Route path="/hue/shop" element={<Probe />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByTestId('probe')).toHaveTextContent('hue|/hue/shop')
  })
})
