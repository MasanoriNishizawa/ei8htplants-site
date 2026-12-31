/**
 * legacyShopTarget（ブランド別ショップの旧 URL → 公式ショップの URL）のテスト
 * - 一覧: 固定の brand= を先頭に付け、元の brand は符号化の違いも含めて全部捨て、残りは元の文字列のまま残す
 * - カート・購入手続き・注文完了・商品: クエリ・ハッシュはそのまま、brand は足さない
 */
import { describe, expect, it } from 'vitest'
import { legacyShopTarget, LEGACY_SHOP_BRANDS, LEGACY_SHOP_SLUGS, pathInShopOf } from '../legacyShopRedirect'

/**
 * 転送先を求める短縮の呼び出し
 * @param brand - 旧ショップのブランドの値
 * @param pathInShop - ショップの根元より後ろのパス
 * @param search - クエリ（先頭の ? 付き）
 * @param hash - ハッシュ（先頭の # 付き）
 * @returns 転送先と注文完了かどうか
 */
function target(brand: 'hue' | 'habitat-oides' | 'ei8htplants', pathInShop: string, search = '', hash = '') {
  return legacyShopTarget(brand, { pathInShop, search, hash })
}

describe('旧ショップのブランド名の対応', () => {
  it('FE-LR-01 habitatoides だけ brand の値が habitat-oides になり、3 ブランドが揃っている', () => {
    expect(LEGACY_SHOP_BRANDS).toEqual({ ei8htplants: 'ei8htplants', habitatoides: 'habitat-oides', hue: 'hue' })
    expect([...LEGACY_SHOP_SLUGS].sort()).toEqual(['ei8htplants', 'habitatoides', 'hue'])
  })
})

describe('一覧の転送', () => {
  it.each([
    ['ei8htplants', '/official/shop?brand=ei8htplants'],
    ['habitat-oides', '/official/shop?brand=habitat-oides'],
    ['hue', '/official/shop?brand=hue'],
  ] as const)('FE-LR-02 %s の一覧は %s へ（isOrderComplete は false）', (brand, to) => {
    expect(target(brand, '')).toEqual({ to, isOrderComplete: false })
  })

  it('FE-LR-03 末尾スラッシュ・大文字小文字は区別しない', () => {
    expect(target('hue', '/').to).toBe('/official/shop?brand=hue')
    expect(target('hue', '//').to).toBe('/official/shop?brand=hue')
  })

  it('FE-LR-04 元の brand は値が違っても全部捨て、固定の brand を先頭にする', () => {
    expect(target('hue', '', '?brand=ei8htplants&utm_source=x', '#top').to).toBe('/official/shop?brand=hue&utm_source=x#top')
    expect(target('hue', '', '?brand=hue&brand=habitat-oides').to).toBe('/official/shop?brand=hue')
  })

  it('FE-LR-05 符号化した brand（br%61nd・bran%64）や値なしの brand も捨てる', () => {
    expect(target('hue', '', '?br%61nd=x&sort=newest').to).toBe('/official/shop?brand=hue&sort=newest')
    expect(target('hue', '', '?bran%64=x').to).toBe('/official/shop?brand=hue')
    expect(target('hue', '', '?brand&sort=newest').to).toBe('/official/shop?brand=hue&sort=newest')
  })

  it('FE-LR-06 brand 以外の項目（_gl・utm_*・sort・instock・空の値）は順番も文字もそのまま残す', () => {
    expect(target('hue', '', '?utm_source=ig&fav=&sort=newest&instock=1&_gl=1*ab%2Bc*_ga*MTI.').to)
      .toBe('/official/shop?brand=hue&utm_source=ig&fav=&sort=newest&instock=1&_gl=1*ab%2Bc*_ga*MTI.')
    expect(target('hue', '', '?q=%E9%89%A2+a').to).toBe('/official/shop?brand=hue&q=%E9%89%A2+a')
  })

  it('FE-LR-07 一覧では「&&」や末尾の「&」を捨てる', () => {
    expect(target('hue', '', '?a=1&&b=2&').to).toBe('/official/shop?brand=hue&a=1&b=2')
  })

  it('FE-LR-08 クエリが brand だけでもハッシュは残る', () => {
    expect(target('hue', '', '?brand=x', '#list').to).toBe('/official/shop?brand=hue#list')
  })
})

describe('カート・購入手続き・注文完了の転送', () => {
  it('FE-LR-09 cart・checkout は公式の同じ画面へ。クエリ・ハッシュはそのまま、brand は足さない', () => {
    expect(target('hue', '/cart')).toEqual({ to: '/official/cart', isOrderComplete: false })
    expect(target('hue', '/cart/', '?a=1', '#x').to).toBe('/official/cart?a=1#x')
    expect(target('habitat-oides', '/checkout', '?_gl=1*x&brand=hue').to).toBe('/official/checkout?_gl=1*x&brand=hue')
  })

  it('FE-LR-10 order/complete は公式の注文完了へ。isOrderComplete が true になる', () => {
    expect(target('ei8htplants', '/order/complete')).toEqual({ to: '/official/order/complete', isOrderComplete: true })
    expect(target('ei8htplants', '/order/complete/', '?a=1', '#x').to).toBe('/official/order/complete?a=1#x')
  })

  it('FE-LR-11 パスの大文字小文字は区別しない（/Cart・/Order/Complete）', () => {
    expect(target('hue', '/Cart').to).toBe('/official/cart')
    expect(target('hue', '/Order/Complete').isOrderComplete).toBe(true)
  })
})

describe('商品の転送', () => {
  it('FE-LR-12 商品 ID は UUID に限らず公式の商品ページへ。クエリ・ハッシュはそのまま、brand は足さない', () => {
    expect(target('hue', '/p-1', '?a=b', '#top')).toEqual({ to: '/official/shop/p-1?a=b#top', isOrderComplete: false })
    expect(target('hue', '/p-1/', '?utm_source=x&brand=hue').to).toBe('/official/shop/p-1?utm_source=x&brand=hue')
  })

  it('FE-LR-13 商品 ID は一度戻してから encodeURIComponent する（二重に符号化しない）', () => {
    expect(target('hue', '/a%2Fb').to).toBe('/official/shop/a%2Fb')
    expect(target('hue', '/%E9%89%A2').to).toBe('/official/shop/%E9%89%A2')
    expect(target('hue', '/鉢').to).toBe(`/official/shop/${encodeURIComponent('鉢')}`)
  })

  it('FE-LR-14 形の崩れた符号（%zz）でも例外にならず、書かれた文字を符号化する', () => {
    expect(target('hue', '/%zz').to).toBe('/official/shop/%25zz')
  })

  it('FE-LR-15 order など決まった画面名の途中（order だけ）は商品 ID として扱う', () => {
    expect(target('hue', '/order')).toEqual({ to: '/official/shop/order', isOrderComplete: false })
  })
})

describe('符号化されたパスの判定（safeDecode・pathInShopOf）', () => {
  it('FE-LR-16 safeDecode は export されていないので、戻せない %zz を含む区切りが例外にならないことを legacyShopTarget 経由で確かめる', () => {
    expect(() => target('hue', '/%zz/%63art')).not.toThrow()
    expect(target('hue', '/%zz').isOrderComplete).toBe(false)
  })

  it('FE-LR-17 pathInShopOf は符号化された根元（/h%75e/shop）も区切りの数で切って、残りを書かれたまま返す', () => {
    expect(pathInShopOf('/hue/shop', 2)).toBe('')
    expect(pathInShopOf('/h%75e/shop/ord%65r/complete', 2)).toBe('/ord%65r/complete')
    expect(pathInShopOf('/shop/%63art', 1)).toBe('/%63art')
    expect(pathInShopOf('/shop/', 1)).toBe('')
  })

  it('FE-LR-18 符号化した cart・checkout・order/complete も固定ページとして扱う', () => {
    expect(target('hue', '/%63art').to).toBe('/official/cart')
    expect(target('hue', '/check%6Fut').to).toBe('/official/checkout')
    expect(target('hue', '/ord%65r/complete')).toEqual({ to: '/official/order/complete', isOrderComplete: true })
    expect(target('hue', '/order/compl%65te', '?a=1').to).toBe('/official/order/complete?a=1')
  })

  it('FE-LR-19 1 区切りに入った %2F（order%2Fcomplete）は order/complete と一致せず商品 ID 扱いになる', () => {
    expect(target('hue', '/order%2Fcomplete')).toEqual({ to: '/official/shop/order%2Fcomplete', isOrderComplete: false })
  })

  it('FE-LR-20 符号化された根元の一覧・形の崩れた区切りでも例外にならない', () => {
    expect(target('hue', pathInShopOf('/h%75e/shop', 2)).to).toBe('/official/shop?brand=hue')
    expect(target('hue', pathInShopOf('/hue/shop/%zz', 2)).to).toBe('/official/shop/%25zz')
  })

  it('FE-LR-21 ASCII 以外で小文字になる文字（ケルビン記号 %E2%84%AA）は固定ページと見ず、商品 ID 扱いになる', () => {
    // toLowerCase() だと K（%E2%84%AA）が k になり「checkout」と一致してしまう
    expect(target('hue', '/chec%E2%84%AAout')).toEqual({ to: '/official/shop/chec%E2%84%AAout', isOrderComplete: false })
    // ASCII の大文字は今までどおり区別しない
    expect(target('hue', '/CHECKOUT').to).toBe('/official/checkout')
  })
})
