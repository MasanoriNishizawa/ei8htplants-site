/**
 * 購入手続きの識別子（checkoutId.ts）のテスト
 * 同じ中身で同じ値・カートや都道府県が変わると別の値・捨てる・作り直す条件・UUID の代替生成
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { ApiError } from '../../../api/api'
import { getCheckoutId, resetCheckoutId, shouldResetCheckoutId, generateUuid } from '../checkoutId'

/** UUID 形式の正規表現 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

beforeEach(() => {
  localStorage.clear()
  resetCheckoutId()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('getCheckoutId', () => {
  const lines = [{ product_id: 'a', quantity: 1 }, { product_id: 'b', quantity: 2 }]

  it('同じカートと都道府県の間は同じ値（並び順が違っても同じ）', () => {
    const first = getCheckoutId(lines, '東京都')
    expect(first).toMatch(UUID_RE)
    expect(getCheckoutId([...lines].reverse(), '東京都')).toBe(first)
  })

  it('数量・商品・都道府県が変わると別の値', () => {
    const first = getCheckoutId(lines, '東京都')
    const qty = getCheckoutId([{ product_id: 'a', quantity: 2 }, lines[1]], '東京都')
    expect(qty).not.toBe(first)
    const pref = getCheckoutId([{ product_id: 'a', quantity: 2 }, lines[1]], '大阪府')
    expect(pref).not.toBe(qty)
  })

  it('捨てると次は新しい値', () => {
    const first = getCheckoutId(lines, '東京都')
    resetCheckoutId()
    expect(getCheckoutId(lines, '東京都')).not.toBe(first)
  })

  it('保存内容が壊れていても新しい値を作る', () => {
    localStorage.setItem('ei8ht-checkout-id', '{broken')
    expect(getCheckoutId(lines, '東京都')).toMatch(UUID_RE)
  })
})

describe('保存先', () => {
  const lines = [{ product_id: 'a', quantity: 1 }]

  it('別タブ相当（記憶が無く localStorage だけある）でも同じ値', () => {
    const first = getCheckoutId(lines, '東京都')
    // 別タブはモジュールの記憶を持たない。記憶を捨てても localStorage の値を使う
    const saved = localStorage.getItem('ei8ht-checkout-id')
    resetCheckoutId()
    localStorage.setItem('ei8ht-checkout-id', saved as string)
    expect(getCheckoutId(lines, '東京都')).toBe(first)
  })

  it('保存に失敗しても、同じ画面の間は同じ値', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const first = getCheckoutId(lines, '東京都')
    expect(getCheckoutId(lines, '東京都')).toBe(first)
    expect(getCheckoutId(lines, '大阪府')).not.toBe(first)
  })

  it('読み書きとも例外でも同じ値', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('x') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('x') })
    const first = getCheckoutId(lines, '東京都')
    expect(getCheckoutId(lines, '東京都')).toBe(first)
  })
})

describe('shouldResetCheckoutId', () => {
  it('408・425・429 以外の 4xx は作り直す', () => {
    for (const s of [400, 402, 409, 422]) expect(shouldResetCheckoutId(new ApiError(s, String(s), null))).toBe(true)
  })
  it('408・425・429 は保つ', () => {
    for (const s of [408, 425, 429]) expect(shouldResetCheckoutId(new ApiError(s, String(s), null))).toBe(false)
  })
  it('502・500・通信失敗は保つ', () => {
    expect(shouldResetCheckoutId(new ApiError(502, '502', null))).toBe(false)
    expect(shouldResetCheckoutId(new ApiError(500, '500', null))).toBe(false)
    expect(shouldResetCheckoutId(new TypeError('Failed to fetch'))).toBe(false)
  })
})

describe('shouldResetCheckoutId の送料変更の 409', () => {
  it('送料変更の 409（辞書の detail）は識別子を捨てない', () => {
    const detail = { code: 'shipping_fee_changed', message: '変更', shipping_fee: 1500 }
    expect(shouldResetCheckoutId(new ApiError(409, '409', detail))).toBe(false)
  })
  it('文字列の 409・ほかのコードの 409・ほかの 4xx は従来どおり作り直す', () => {
    expect(shouldResetCheckoutId(new ApiError(409, '409', '在庫が不足しています'))).toBe(true)
    expect(shouldResetCheckoutId(new ApiError(409, '409', { code: 'other', shipping_fee: 1 }))).toBe(true)
    expect(shouldResetCheckoutId(new ApiError(400, '400', { code: 'shipping_fee_changed', shipping_fee: 1 }))).toBe(true)
  })
})

describe('generateUuid', () => {
  it('randomUUID が無くても v4 形式の UUID を作る', () => {
    vi.stubGlobal('crypto', {})
    expect(generateUuid()).toMatch(UUID_RE)
  })
})
