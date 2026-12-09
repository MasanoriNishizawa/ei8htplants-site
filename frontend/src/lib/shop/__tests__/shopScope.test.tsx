/**
 * lib/shop/shopScope.tsx（ショップのスコープ）のテスト
 * - 公式・ei8ht plants・Habitat Oides・HUE の各スコープの値（ブランド・パス・外部リンクか）
 * - Provider の外では公式ショップの値になること、ShopScopeRoute で子の画面へ値が渡ること
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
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
      brand: null, shopPath: '/official/shop', checkoutPath: '/official/checkout',
      completePath: '/official/order/complete', showJournal: true, contactExternal: false,
    })
  })

  it('ei8ht plants のショップは ei8htplants で絞り、購入手続き・注文完了も /ei8htplants/shop 配下に置き、ジャーナルは出さない', () => {
    expect(EI8HTPLANTS_SHOP_SCOPE).toMatchObject({
      brand: 'ei8htplants', shopPath: '/ei8htplants/shop', showJournal: false, homePath: '/ei8htplants',
      checkoutPath: '/ei8htplants/shop/checkout', completePath: '/ei8htplants/shop/order/complete',
    })
  })

  it('Habitat Oides のショップは自分のドメインの中で閉じ、お問い合わせだけ公式サイトへ出る', () => {
    expect(HABITAT_OIDES_SHOP_SCOPE).toMatchObject({
      brand: 'habitat-oides', shopPath: '/shop', checkoutPath: '/shop/checkout',
      completePath: '/shop/order/complete', contactExternal: true, showJournal: false, homePath: '/',
    })
    expect(HABITAT_OIDES_SHOP_SCOPE.contactUrl).toMatch(/^https:\/\//)
  })

  it('HUE のショップは Habitat Oides と同じパス構成で、ブランドと名前だけ HUE になる', () => {
    expect(HUE_SHOP_SCOPE).toMatchObject({
      brand: 'hue', shopPath: '/shop', checkoutPath: '/shop/checkout', completePath: '/shop/order/complete',
      contactExternal: true,
    })
    expect(HUE_SHOP_SCOPE.shopName).not.toBe(HABITAT_OIDES_SHOP_SCOPE.shopName)
    expect(HUE_SHOP_SCOPE.shareLabel).not.toBe(HABITAT_OIDES_SHOP_SCOPE.shareLabel)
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
      <MemoryRouter initialEntries={['/shop']}>
        <Routes>
          <Route element={<ShopScopeRoute scope={scope} />}>
            <Route path="/shop" element={<Probe />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByTestId('probe')).toHaveTextContent('hue|/shop')
  })
})
