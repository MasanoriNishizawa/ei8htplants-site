/**
 * lib/shop/shopListQuery.ts（公式ショップの一覧の条件を覚えて「ショップに戻る」で復元する）のテスト
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { saveShopListQuery, shopListPath, SHOP_LIST_QUERY_KEY } from '../shopListQuery'
import { OFFICIAL_SHOP_SCOPE, HUE_SHOP_SCOPE } from '../shopScope'

beforeEach(() => sessionStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('saveShopListQuery と shopListPath', () => {
  it('保存した brand・sort・instock・fav を、公式ショップの戻り先に付ける', () => {
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=hue&brand=habitat-oides&sort=newest&instock=1&fav=1')
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop?brand=hue&brand=habitat-oides&sort=newest&instock=1&fav=1')
  })

  it('utm_〜 など一覧の条件ではないクエリは保存しない', () => {
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?utm_source=x&brand=hue&foo=bar')
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop?brand=hue')
  })

  it('何も保存していなければ条件なしのパス', () => {
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop')
  })

  it('条件が無くなったときは空で上書きし、前の条件に戻らない', () => {
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=hue')
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '')
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop')
  })

  it('保存に失敗したときは、前に保存した条件を消し、古い条件に戻らない', () => {
    // 1. 先に ?brand=hue を保存する
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=hue')
    // 2. 書き込みだけが失敗する状態にして、別の条件を保存しようとする（読み取りと削除はできる）
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=habitat-oides')
    // 3. 古い ?brand=hue は復元されない
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop')
  })

  it('ブランド別ショップでは保存も復元もしない', () => {
    saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=hue')
    expect(shopListPath(HUE_SHOP_SCOPE)).toBe('/hue/shop')
    saveShopListQuery(HUE_SHOP_SCOPE, '?sort=newest')
    expect(sessionStorage.getItem(SHOP_LIST_QUERY_KEY)).toBe('?brand=hue')
  })

  it('壊れた値が入っていても例外を出さず、条件なしか読める部分だけになる', () => {
    sessionStorage.setItem(SHOP_LIST_QUERY_KEY, '%E0%A4%A&&=&brand')
    expect(() => shopListPath(OFFICIAL_SHOP_SCOPE)).not.toThrow()
    expect(shopListPath(OFFICIAL_SHOP_SCOPE).startsWith('/official/shop')).toBe(true)
  })

  it('sessionStorage が使えない環境でも例外を出さず、条件なしのパスになる', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    expect(() => saveShopListQuery(OFFICIAL_SHOP_SCOPE, '?brand=hue')).not.toThrow()
    expect(shopListPath(OFFICIAL_SHOP_SCOPE)).toBe('/official/shop')
  })
})
