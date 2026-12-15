/**
 * orderErrorMessage.ts の shippingFeeChangedFee・orderErrorMessage（送料が変わった 409）のテスト
 * - 409 で detail が {code: 'shipping_fee_changed', shipping_fee} の辞書のときだけ最新の送料を取り出す
 * - 文字列の 409・ほかのコード・ほかのステータス・ApiError 以外は null
 * - 送料変更の 409 は、新しい送料を入れた日本語・英語の文言になる
 * - isPriceChangedError・isNoPendingOrderError・recoverErrorMessage（価格変更の 409・前回の注文の確認の 404）
 */
import { describe, it, expect } from 'vitest'
import { ApiError } from '../../../api/api'
import { isNoPendingOrderError, isPriceChangedError, isRecoverUnavailableError, orderErrorMessage, recoverErrorMessage, shippingFeeChangedFee } from '../orderErrorMessage'

/** 日本語を返す翻訳関数 */
const ja = (j: string) => j
/** 英語を返す翻訳関数 */
const en = (_j: string, e: string) => e

/** 送料変更の 409 の detail */
const changed = (fee: unknown) => ({ code: 'shipping_fee_changed', message: '送料が変更されました。', shipping_fee: fee })

describe('shippingFeeChangedFee', () => {
  it('辞書の detail で code が shipping_fee_changed なら送料を返す', () => {
    expect(shippingFeeChangedFee(new ApiError(409, '409', changed(1500)))).toBe(1500)
  })

  it('送料 0 円でも 0 を返す（null と区別される）', () => {
    expect(shippingFeeChangedFee(new ApiError(409, '409', changed(0)))).toBe(0)
  })

  it.each([
    ['文字列の 409', new ApiError(409, '409', '在庫が不足しています')],
    ['detail が無い 409', new ApiError(409, '409', null)],
    ['ほかの code', new ApiError(409, '409', { code: 'other', shipping_fee: 1 })],
    ['送料が数値でない', new ApiError(409, '409', changed('1500'))],
    ['送料が無い', new ApiError(409, '409', { code: 'shipping_fee_changed' })],
    ['409 以外のステータス', new ApiError(400, '400', changed(1500))],
    ['ApiError ではない', new Error('x')],
    ['null', null],
  ])('%s は null', (_label, err) => {
    expect(shippingFeeChangedFee(err)).toBeNull()
  })
})

describe('orderErrorMessage の送料変更の 409', () => {
  it('日本語: 新しい送料（3 桁区切り）と、もう一度購入ボタンを押す案内になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', changed(1500)), ja)).toBe(
      '送料が変更されました（新しい送料: 1,500円）。合計金額をご確認のうえ、もう一度購入ボタンを押してください。',
    )
  })

  it('英語: new fee を含む文になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', changed(1500)), en)).toBe(
      'The shipping fee has changed (new fee: 1,500 yen). Please check the total and press the purchase button again.',
    )
  })

  it('文字列の 409 は従来どおり detail（日本語）・在庫不足の既定文になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', '在庫が足りません'), ja)).toBe('在庫が足りません')
    expect(orderErrorMessage(new ApiError(409, '409', null), ja)).toBe('在庫が不足しています。カートの数量をご確認ください。')
  })

  it('ほかの code の辞書の 409 は送料の文言にならず在庫不足の既定文になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', { code: 'other' }), ja)).toBe('在庫が不足しています。カートの数量をご確認ください。')
  })
})

/** 価格変更の 409 の detail */
const priceChanged = { code: 'price_changed', message: '商品の価格が変わりました', subtotal: 4000, shipping_fee: 800 }

describe('isPriceChangedError', () => {
  it('409 で detail.code が price_changed なら true', () => {
    expect(isPriceChangedError(new ApiError(409, '409', priceChanged))).toBe(true)
  })

  it.each([
    ['送料変更の 409', new ApiError(409, '409', changed(1500))],
    ['文字列の 409', new ApiError(409, '409', 'price_changed')],
    ['detail が無い 409', new ApiError(409, '409', null)],
    ['409 以外のステータス', new ApiError(400, '400', priceChanged)],
    ['ApiError ではない', new Error('price_changed')],
    ['null', null],
  ])('%s は false', (_label, err) => {
    expect(isPriceChangedError(err)).toBe(false)
  })
})

describe('isNoPendingOrderError', () => {
  it('404 で detail.code が no_pending_order なら true', () => {
    expect(isNoPendingOrderError(new ApiError(404, '404', { code: 'no_pending_order', message: 'x' }))).toBe(true)
  })

  it.each([
    ['文字列の 404', new ApiError(404, '404', '商品が見つかりません')],
    ['ほかの code の 404', new ApiError(404, '404', { code: 'other' })],
    ['404 以外のステータス', new ApiError(409, '409', { code: 'no_pending_order' })],
    ['ApiError ではない', new TypeError('Failed to fetch')],
  ])('%s は false', (_label, err) => {
    expect(isNoPendingOrderError(err)).toBe(false)
  })
})

describe('orderErrorMessage の価格変更の 409', () => {
  it('日本語: 最新の価格の確認と押し直しを促す文言になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', priceChanged), ja)).toBe(
      '商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。',
    )
  })

  it('英語: The price of an item has changed の文言になる', () => {
    expect(orderErrorMessage(new ApiError(409, '409', priceChanged), en)).toBe(
      'The price of an item has changed. Please check the latest price and try again.',
    )
  })

  it('detail に shipping_fee（数値）があっても、送料変更の文言ではなく価格変更の文言を優先する', () => {
    const both = { code: 'price_changed', message: 'x', subtotal: 4000, shipping_fee: 1500 }
    const msg = orderErrorMessage(new ApiError(409, '409', both), ja)
    expect(msg).toContain('商品の価格が変わりました')
    expect(msg).not.toContain('送料が変更されました')
  })
})

describe('recoverErrorMessage', () => {
  it('404 no_pending_order は「確認できる注文はありません」の案内になる（日本語・英語）', () => {
    const err = new ApiError(404, '404', { code: 'no_pending_order', message: 'x' })
    expect(recoverErrorMessage(err, ja)).toBe('確認できる注文はありません。送料の読み込みが戻ってから、もう一度ご注文ください。')
    expect(recoverErrorMessage(err, en)).toBe('There is no order to check. Please place your order again once the shipping fee can be loaded.')
  })

  it('503 recover_unavailable は「いまは注文の状況を確認できません」の案内になる（日本語・英語）', () => {
    const err = new ApiError(503, '503', { code: 'recover_unavailable', message: 'x' })
    expect(recoverErrorMessage(err, ja)).toBe('いまは注文の状況を確認できません。時間をおいてもう一度お試しください。')
    expect(recoverErrorMessage(err, en)).toBe('We cannot check the status of your order right now. Please try again later.')
  })

  it('code の無い 503 は専用文言にならず、注文の送信と同じ文言になる', () => {
    const err = new ApiError(503, '503', '混雑')
    expect(recoverErrorMessage(err, ja)).toBe(orderErrorMessage(err, ja))
    expect(recoverErrorMessage(err, ja)).not.toContain('いまは注文の状況を確認できません')
  })

  it('429・502・通信失敗は注文の送信と同じ文言になる', () => {
    for (const err of [new ApiError(429, '429', null), new ApiError(502, '502', '決済の結果を確認できませんでした'), new TypeError('Failed to fetch')]) {
      expect(recoverErrorMessage(err, ja)).toBe(orderErrorMessage(err, ja))
    }
    expect(recoverErrorMessage(new ApiError(429, '429', null), ja)).toBe('送信回数の上限に達しました。しばらく待ってからもう一度お試しください。')
  })
})

describe('isRecoverUnavailableError', () => {
  it('503 で detail.code が recover_unavailable のときだけ true', () => {
    expect(isRecoverUnavailableError(new ApiError(503, '503', { code: 'recover_unavailable', message: 'x' }))).toBe(true)
  })

  it('別のコード・文字列の detail・null・別のステータス・ApiError 以外は false', () => {
    expect(isRecoverUnavailableError(new ApiError(503, '503', { code: 'other' }))).toBe(false)
    expect(isRecoverUnavailableError(new ApiError(503, '503', 'recover_unavailable'))).toBe(false)
    expect(isRecoverUnavailableError(new ApiError(503, '503', null))).toBe(false)
    expect(isRecoverUnavailableError(new ApiError(404, '404', { code: 'recover_unavailable' }))).toBe(false)
    expect(isRecoverUnavailableError(new ApiError(502, '502', { code: 'recover_unavailable' }))).toBe(false)
    expect(isRecoverUnavailableError(new Error('x'))).toBe(false)
    expect(isRecoverUnavailableError(undefined)).toBe(false)
  })
})
