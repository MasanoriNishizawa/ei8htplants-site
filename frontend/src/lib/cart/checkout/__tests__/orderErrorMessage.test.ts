/**
 * orderErrorMessage.ts の shippingFeeChangedFee・orderErrorMessage（送料が変わった 409）のテスト
 * - 409 で detail が {code: 'shipping_fee_changed', shipping_fee} の辞書のときだけ最新の送料を取り出す
 * - 文字列の 409・ほかのコード・ほかのステータス・ApiError 以外は null
 * - 送料変更の 409 は、新しい送料を入れた日本語・英語の文言になる
 */
import { describe, it, expect } from 'vitest'
import { ApiError } from '../../../api/api'
import { orderErrorMessage, shippingFeeChangedFee } from '../orderErrorMessage'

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
