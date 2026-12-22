/**
 * 購入手続きの識別子（checkoutId.ts）のテスト
 * 同じ中身で同じ値・カートや都道府県が変わると別の値・捨てる・作り直す条件・UUID の代替生成
 * peekCheckoutId（作らずに読む）・価格変更の 409 で識別子を保つこと
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { ApiError } from '../../../api/api'
import {
  getCheckoutId, peekCheckoutId, peekCheckoutEntry, resetCheckoutId, resetCheckoutIdIf, shouldResetCheckoutId, generateUuid,
  makeSignature, cartLinesKey, signatureCartPart, recordCompletedCheckout, findCompletedCheckout, findCompletedCheckouts,
  COMPLETED_CHECKOUTS_STORAGE_KEY, COMPLETED_CHECKOUT_TTL_MS, COMPLETED_CHECKOUT_MAX, CHECKOUT_ID_STORAGE_KEY,
} from '../checkoutId'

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
  it('FE-MB-CID-01 認証の 401・403 は保つ（会員のトークンが無効でも識別子を捨てず、二重決済を防ぐ）', () => {
    expect(shouldResetCheckoutId(new ApiError(401, '401 Unauthorized', 'Unauthorized'))).toBe(false)
    expect(shouldResetCheckoutId(new ApiError(403, '403', { code: 'email_not_confirmed', message: 'x' }))).toBe(false)
  })
  it('FE-MB-CID-02 401・403 のあとも、保存済みの購入 ID は同じ値のまま使われる', () => {
    /** 注文する内容（p-1 を 1 個・東京都） */
    const lines = [{ product_id: 'p-1', quantity: 1 }]
    const first = getCheckoutId(lines, '東京都')
    for (const err of [new ApiError(401, '401', null), new ApiError(403, '403', { code: 'admin_account' })]) {
      // 注文の画面と同じく、作り直すべきときだけ捨てる
      if (shouldResetCheckoutId(err)) resetCheckoutIdIf(first)
      expect(peekCheckoutId()).toBe(first)
      expect(getCheckoutId(lines, '東京都')).toBe(first)
    }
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

describe('shouldResetCheckoutId の価格変更の 409', () => {
  it('価格変更の 409（detail.code が price_changed）は識別子を捨てない', () => {
    const detail = { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 4000, shipping_fee: 800 }
    expect(shouldResetCheckoutId(new ApiError(409, '409', detail))).toBe(false)
  })
  it('ステータスが 409 でない price_changed（400）は従来どおり作り直す', () => {
    expect(shouldResetCheckoutId(new ApiError(400, '400', { code: 'price_changed' }))).toBe(true)
  })
})

describe('peekCheckoutId', () => {
  const lines = [{ product_id: 'a', quantity: 1 }]

  it('保存済みの ID が無ければ null を返し、新しく作らない（localStorage に書かない）', () => {
    expect(peekCheckoutId()).toBeNull()
    expect(localStorage.getItem('ei8ht-checkout-id')).toBeNull()
  })

  it('保存済みの ID があれば、カートの中身・都道府県に関わらずそれを返す', () => {
    const id = getCheckoutId(lines, '東京都')
    expect(peekCheckoutId()).toBe(id)
    // 読んでも保存内容は変わらない
    const saved = localStorage.getItem('ei8ht-checkout-id')
    peekCheckoutId()
    expect(localStorage.getItem('ei8ht-checkout-id')).toBe(saved)
  })

  it('別タブ相当（記憶が無く localStorage だけある）でも保存済みの ID を返す', () => {
    localStorage.setItem('ei8ht-checkout-id', JSON.stringify({ signature: 'x', id: 'saved-id' }))
    expect(peekCheckoutId()).toBe('saved-id')
  })

  it('保存内容が壊れている・id が空のときは null', () => {
    localStorage.setItem('ei8ht-checkout-id', '{broken')
    expect(peekCheckoutId()).toBeNull()
    localStorage.setItem('ei8ht-checkout-id', JSON.stringify({ signature: 'x', id: '' }))
    expect(peekCheckoutId()).toBeNull()
  })

  it('捨てたあとは null', () => {
    getCheckoutId(lines, '東京都')
    resetCheckoutId()
    expect(peekCheckoutId()).toBeNull()
  })

  it('保存に失敗した環境では、この画面の記憶の ID を返す', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const id = getCheckoutId(lines, '東京都')
    expect(peekCheckoutId()).toBe(id)
  })

  it('読み込みが例外になる環境でも、記憶の ID があればそれを返す', () => {
    const id = getCheckoutId(lines, '東京都')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('x') })
    expect(peekCheckoutId()).toBe(id)
  })

  it('保存できている環境で localStorage が消えたら、記憶があっても null（別タブで捨てられた ID は使わない）', () => {
    getCheckoutId(lines, '東京都')
    localStorage.removeItem('ei8ht-checkout-id')
    expect(peekCheckoutId()).toBeNull()
  })
})

describe('resetCheckoutIdIf', () => {
  const lines = [{ product_id: 'a', quantity: 1 }]

  it('保存中の ID が指定した ID と一致すると、捨てて true を返す', () => {
    const id = getCheckoutId(lines, '東京都')
    expect(resetCheckoutIdIf(id)).toBe(true)
    expect(peekCheckoutId()).toBeNull()
    expect(localStorage.getItem('ei8ht-checkout-id')).toBeNull()
  })

  it('保存中の ID が別の値なら、消さずに false を返す（別タブ・新しい購入の ID を守る）', () => {
    const id = getCheckoutId(lines, '東京都')
    expect(resetCheckoutIdIf('00000000-0000-4000-8000-000000000000')).toBe(false)
    expect(peekCheckoutId()).toBe(id)
    expect(localStorage.getItem('ei8ht-checkout-id')).not.toBeNull()
  })

  it('保存が無いときは何もせず false を返す', () => {
    expect(resetCheckoutIdIf('x')).toBe(false)
    expect(peekCheckoutId()).toBeNull()
  })

  it('保存に失敗した環境でも、記憶の ID と一致すれば捨てて true を返す', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const id = getCheckoutId(lines, '東京都')
    expect(resetCheckoutIdIf('other')).toBe(false)
    expect(peekCheckoutId()).toBe(id)
    expect(resetCheckoutIdIf(id)).toBe(true)
    expect(peekCheckoutId()).toBeNull()
  })
})


describe('signatureCartPart / cartLinesKey', () => {
  const lines = [{ product_id: 'b', quantity: 2 }, { product_id: 'a', quantity: 1 }]

  it('通常発送の署名からカート部分を取り出せ、cartLinesKey と同じ文字列になる（並び順に左右されない）', () => {
    const sig = makeSignature(lines, '東京都')
    expect(signatureCartPart(sig)).toBe(cartLinesKey(lines))
    expect(signatureCartPart(sig)).toBe(cartLinesKey([...lines].reverse()))
  })

  it('まとめて発送・イベント受け取りの署名でもカート部分は同じ', () => {
    expect(signatureCartPart(makeSignature(lines, '', 'combined'))).toBe(cartLinesKey(lines))
    expect(signatureCartPart(makeSignature(lines, '', 'event', 'event-1'))).toBe(cartLinesKey(lines))
  })

  it('カートの中身が違えば別の文字列になる', () => {
    expect(signatureCartPart(makeSignature([lines[0]], '東京都'))).not.toBe(cartLinesKey(lines))
  })

  it("'previous'・壊れた JSON・配列でない・先頭が文字列の配列でない署名は null", () => {
    expect(signatureCartPart('previous')).toBeNull()
    expect(signatureCartPart('{broken')).toBeNull()
    expect(signatureCartPart('{"a":1}')).toBeNull()
    expect(signatureCartPart('[]')).toBeNull()
    expect(signatureCartPart('[[1,2],"x"]')).toBeNull()
  })
})

describe('peekCheckoutEntry', () => {
  const lines = [{ product_id: 'a', quantity: 1 }]

  it('保存済みなら ID と署名を返し、新しい ID は作らない', () => {
    expect(peekCheckoutEntry()).toBeNull()
    expect(localStorage.getItem(CHECKOUT_ID_STORAGE_KEY)).toBeNull()
    const id = getCheckoutId(lines, '東京都')
    expect(peekCheckoutEntry()).toEqual({ id, signature: makeSignature(lines, '東京都') })
  })

  it('署名が文字列でないときは signature が null、ID が無い・壊れているときは null', () => {
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ id: 'x-1', signature: 5 }))
    expect(peekCheckoutEntry()).toEqual({ id: 'x-1', signature: null })
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, JSON.stringify({ signature: 's' }))
    expect(peekCheckoutEntry()).toBeNull()
    localStorage.setItem(CHECKOUT_ID_STORAGE_KEY, '{broken')
    expect(peekCheckoutEntry()).toBeNull()
  })

  it('localStorage に書けない環境では、記憶した ID と署名を返す', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const id = getCheckoutId(lines, '東京都')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => null)
    expect(peekCheckoutEntry()).toEqual({ id, signature: makeSignature(lines, '東京都') })
  })
})

describe('完了した購入の記録（recordCompletedCheckout / findCompletedCheckout）', () => {
  /** 基準の時刻 */
  const NOW = 1_800_000_000_000

  beforeEach(() => {
    // 前のテストの記憶を消すため、保存できる状態で空の記録を作り直す
    localStorage.removeItem(COMPLETED_CHECKOUTS_STORAGE_KEY)
    recordCompletedCheckout('reset', 'reset-sig', 'reset-order', NOW - 2 * COMPLETED_CHECKOUT_TTL_MS)
    localStorage.removeItem(COMPLETED_CHECKOUTS_STORAGE_KEY)
  })

  it('記録すると同じ署名で検索でき、別の署名では見つからない（保存形式は id・signature・orderId・completedAt）', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    expect(findCompletedCheckout('sig-1', NOW + 1000)).toEqual({ id: 'id-1', signature: 'sig-1', orderId: 'order-1', completedAt: NOW })
    expect(findCompletedCheckout('sig-2', NOW + 1000)).toBeNull()
    expect(JSON.parse(localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)!)).toEqual([
      { id: 'id-1', signature: 'sig-1', orderId: 'order-1', completedAt: NOW },
    ])
  })

  it('24 時間を過ぎると見つからず、ちょうど 24 時間未満なら見つかる', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    expect(findCompletedCheckout('sig-1', NOW + COMPLETED_CHECKOUT_TTL_MS - 1)).not.toBeNull()
    expect(findCompletedCheckout('sig-1', NOW + COMPLETED_CHECKOUT_TTL_MS)).toBeNull()
  })

  it('期限切れの記録は、次に記録するときに保存からも消える', () => {
    recordCompletedCheckout('old', 'sig-old', 'o-old', NOW)
    recordCompletedCheckout('new', 'sig-new', 'o-new', NOW + COMPLETED_CHECKOUT_TTL_MS + 1)
    const saved = JSON.parse(localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)!) as { id: string }[]
    expect(saved.map((r) => r.id)).toEqual(['new'])
  })

  it('最大 10 件まで、新しい順に残り、古いものから消える', () => {
    for (let i = 0; i < COMPLETED_CHECKOUT_MAX + 3; i++) recordCompletedCheckout(`id-${i}`, `sig-${i}`, `o-${i}`, NOW + i)
    const saved = JSON.parse(localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)!) as { id: string }[]
    expect(saved).toHaveLength(COMPLETED_CHECKOUT_MAX)
    expect(saved[0].id).toBe('id-12')
    expect(saved[9].id).toBe('id-3')
    expect(findCompletedCheckout('sig-0', NOW + 100)).toBeNull()
    expect(findCompletedCheckout('sig-12', NOW + 100)).not.toBeNull()
  })

  it('同じ購入 ID を記録し直すと差し替わり、重複しない', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    recordCompletedCheckout('id-1', 'sig-1b', 'order-1b', NOW + 10)
    const saved = JSON.parse(localStorage.getItem(COMPLETED_CHECKOUTS_STORAGE_KEY)!) as { id: string; orderId: string }[]
    expect(saved).toHaveLength(1)
    expect(saved[0].orderId).toBe('order-1b')
    expect(findCompletedCheckout('sig-1', NOW + 20)).toBeNull()
  })

  it('同じ署名の記録が複数あれば、いちばん新しいものを返す', () => {
    recordCompletedCheckout('id-1', 'same', 'order-1', NOW)
    recordCompletedCheckout('id-2', 'same', 'order-2', NOW + 5)
    expect(findCompletedCheckout('same', NOW + 10)?.orderId).toBe('order-2')
  })

  it('壊れた値・形の違う記録は捨てて、正しい記録だけを使う（例外にならない）', () => {
    localStorage.setItem(COMPLETED_CHECKOUTS_STORAGE_KEY, '{broken')
    expect(findCompletedCheckout('sig-1', NOW)).toBeNull()
    localStorage.setItem(COMPLETED_CHECKOUTS_STORAGE_KEY, JSON.stringify([
      { id: 'ok', signature: 'sig-1', orderId: 'o-ok', completedAt: NOW },
      { id: '', signature: 'sig-1', orderId: 'o', completedAt: NOW },
      { id: 'x', signature: 'sig-1', orderId: 'o', completedAt: 'not-a-number' },
      { id: 'y', signature: 3, orderId: 'o', completedAt: NOW },
      null,
    ]))
    expect(findCompletedCheckout('sig-1', NOW)?.id).toBe('ok')
    localStorage.setItem(COMPLETED_CHECKOUTS_STORAGE_KEY, JSON.stringify({ not: 'array' }))
    expect(findCompletedCheckout('sig-1', NOW)).toBeNull()
  })

  it('壊れた保存値があっても、新しく記録すれば保存し直せる', () => {
    localStorage.setItem(COMPLETED_CHECKOUTS_STORAGE_KEY, '{broken')
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    expect(findCompletedCheckout('sig-1', NOW + 1)?.orderId).toBe('order-1')
  })

  it('完了時刻が未来の記録は使わない', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW + 1000)
    expect(findCompletedCheckout('sig-1', NOW)).toBeNull()
  })

  it('localStorage に書けない環境では、この画面の記憶で動く', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    expect(findCompletedCheckout('sig-1', NOW + 1)?.orderId).toBe('order-1')
    recordCompletedCheckout('id-2', 'sig-2', 'order-2', NOW + 2)
    expect(findCompletedCheckout('sig-1', NOW + 3)).not.toBeNull()
    expect(findCompletedCheckout('sig-2', NOW + 3)).not.toBeNull()
  })
})

describe('findCompletedCheckouts（同じ署名の完了記録をすべて返す）', () => {
  /** 基準の時刻 */
  const NOW = 1_800_000_000_000

  it('同じ署名の記録を新しい順にすべて返し、別の署名の記録は含めない', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    recordCompletedCheckout('id-x', 'sig-2', 'order-x', NOW + 5)
    recordCompletedCheckout('id-2', 'sig-1', 'order-2', NOW + 10)
    expect(findCompletedCheckouts('sig-1', NOW + 20).map((r) => r.id)).toEqual(['id-2', 'id-1'])
  })

  it('一致する記録が無ければ空の配列', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    expect(findCompletedCheckouts('sig-9', NOW + 1)).toEqual([])
    localStorage.clear()
    expect(findCompletedCheckouts('sig-1', NOW + 1)).toEqual([])
  })

  it('24 時間を過ぎた記録は含めず、境界の 1 ミリ秒前までは含める', () => {
    recordCompletedCheckout('id-old', 'sig-1', 'order-old', NOW)
    recordCompletedCheckout('id-new', 'sig-1', 'order-new', NOW + 1000)
    expect(findCompletedCheckouts('sig-1', NOW + COMPLETED_CHECKOUT_TTL_MS - 1).map((r) => r.id)).toEqual(['id-new', 'id-old'])
    expect(findCompletedCheckouts('sig-1', NOW + COMPLETED_CHECKOUT_TTL_MS).map((r) => r.id)).toEqual(['id-new'])
  })

  it('先頭は findCompletedCheckout（最新 1 件）と同じ記録', () => {
    recordCompletedCheckout('id-1', 'sig-1', 'order-1', NOW)
    recordCompletedCheckout('id-2', 'sig-1', 'order-2', NOW + 10)
    expect(findCompletedCheckouts('sig-1', NOW + 20)[0]).toEqual(findCompletedCheckout('sig-1', NOW + 20))
  })
})

describe('makeSignature（使用ポイント）', () => {
  /** 署名の確認に使うカートの中身 */
  const lines = [{ product_id: 'a', quantity: 1 }, { product_id: 'b', quantity: 2 }]

  it('ポイントが 0 のときは、引数を渡さない場合と同じ従来の署名になる', () => {
    expect(makeSignature(lines, '東京都', 'standard', '', 0)).toBe(makeSignature(lines, '東京都'))
    expect(makeSignature(lines, '東京都', 'combined', 'e1', 0)).toBe(makeSignature(lines, '東京都', 'combined', 'e1'))
  })

  it('ポイントを使うと署名が変わり、使う数が違えば別の署名になる', () => {
    const base = makeSignature(lines, '東京都')
    expect(makeSignature(lines, '東京都', 'standard', '', 100)).not.toBe(base)
    expect(makeSignature(lines, '東京都', 'standard', '', 100)).not.toBe(makeSignature(lines, '東京都', 'standard', '', 200))
  })

  it('ポイントを使う署名でもカートの部分は取り出せる', () => {
    expect(signatureCartPart(makeSignature(lines, '東京都', 'standard', '', 100))).toBe(cartLinesKey(lines))
  })
})
