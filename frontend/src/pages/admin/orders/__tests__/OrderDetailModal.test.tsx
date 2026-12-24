/**
 * OrderDetailModal（注文詳細）の追跡番号の表示と、Square決済ID の欄のテスト
 * - 改行・カンマでつないだ番号が 1 件ずつ並び、複数なら「追跡番号 n（m 個口）」になる
 * - 全額ポイント払い（支払い ID なし・合計 0・ポイント利用あり。044）の注文は、Square決済ID の欄に「ポイントのみ」と出す。
 *   それ以外で支払い ID が無ければ今まで通り「-」
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import type { OrderDetail } from '../../../../lib/api/api'
import { OrderDetailModal } from '../OrderDetailModal'

/**
 * 追跡番号つきの注文詳細を作って描画する
 * @param tracking - 保存されている追跡番号の文字列
 */
function show(tracking: string | null) {
  const detail = {
    id: 'order-1', customer_name: '山田 花子', customer_email: 'h@example.com', customer_phone: '090', postal_code: '150-0001',
    prefecture: '東京都', city: '渋谷区', address_line1: '1-1', address_line2: null, note: null, subtotal: 3800, shipping_fee: 800,
    total: 4600, status: 'shipped', square_payment_id: 'sq', carrier: 'ヤマト運輸', tracking_number: tracking, created_at: '2026-10-28T03:00:00Z',
    items: [{ id: 'i-1', order_id: 'order-1', product_id: 'p-1', product_name: '植木鉢 S', price: 3800, quantity: 1 }],
  } as OrderDetail
  render(<OrderDetailModal detail={detail} updating={false} error="" onClose={vi.fn()} onStatusChange={vi.fn()} cancelling={false} cancelResult={null} onCancel={vi.fn()} />)
}

describe('OrderDetailModal の追跡番号', () => {
  it('改行つなぎの 2 件は「追跡番号 1（2 個口）」「追跡番号 2（2 個口）」で 1 件ずつ並ぶ', () => {
    show('1111\n2222')
    expect(screen.getByText('追跡番号 1（2 個口）')).toBeInTheDocument()
    expect(screen.getByText('追跡番号 2（2 個口）')).toBeInTheDocument()
    expect(screen.getByText('1111')).toBeInTheDocument()
    expect(screen.getByText('2222')).toBeInTheDocument()
  })

  it('古いカンマつなぎの番号も 1 件ずつ並ぶ', () => {
    show('1111, 2222，3333')
    expect(screen.getByText('追跡番号 3（3 個口）')).toBeInTheDocument()
    expect(screen.getByText('3333')).toBeInTheDocument()
  })

  it('1 件だけなら「追跡番号」だけで個口は付かない', () => {
    show('1111')
    expect(screen.getByText('追跡番号')).toBeInTheDocument()
    expect(screen.queryByText(/個口/)).toBeNull()
  })

  it('追跡番号が無いときは行を出さない', () => {
    show(null)
    expect(screen.queryByText(/追跡番号/)).toBeNull()
  })
})

/**
 * 支払いまわりの値を変えた注文詳細を描画する
 * @param patch - 上書きする項目（square_payment_id・total・points_used など）
 */
function showPayment(patch: Partial<OrderDetail>) {
  const detail = {
    id: 'order-2', customer_name: '山田 花子', customer_email: 'h@example.com', customer_phone: null, postal_code: '150-0001',
    prefecture: '東京都', city: '渋谷区', address_line1: '1-1', address_line2: null, note: null, subtotal: 3800, shipping_fee: 0,
    total: 3800, status: 'paid', square_payment_id: 'sq-pay-1', carrier: null, tracking_number: null, created_at: '2026-12-24T03:00:00Z',
    delivery_method: 'combined', points_used: 0,
    items: [{ id: 'i-1', order_id: 'order-2', product_id: 'p-1', product_name: '植木鉢 S', price: 3800, quantity: 1 }],
    ...patch,
  } as OrderDetail
  render(<OrderDetailModal detail={detail} updating={false} error="" onClose={vi.fn()} onStatusChange={vi.fn()} cancelling={false} cancelResult={null} onCancel={vi.fn()} />)
}

/**
 * Square決済ID の行の値の要素を返す
 * @returns 値の span
 */
function paymentIdValue(): HTMLElement {
  return screen.getByText('Square決済ID').nextElementSibling as HTMLElement
}

describe('OrderDetailModal の Square決済ID の欄', () => {
  it('支払い ID が無く、合計 0 円でポイントを使った注文（全額ポイント払い）は「ポイントのみ」', () => {
    showPayment({ square_payment_id: null, total: 0, points_used: 3800 })
    expect(paymentIdValue()).toHaveTextContent('ポイントのみ')
  })

  it('支払い ID があれば、合計 0 円でもその ID を出す', () => {
    showPayment({ square_payment_id: 'sq-pay-9', total: 0, points_used: 3800 })
    expect(paymentIdValue()).toHaveTextContent('sq-pay-9')
  })

  it.each([
    ['合計が 0 円でない', { square_payment_id: null, total: 100, points_used: 3700 }],
    ['ポイントを使っていない', { square_payment_id: null, total: 0, points_used: 0 }],
    ['ポイントの値が無い（古い注文）', { square_payment_id: null, total: 0, points_used: null }],
  ])('支払い ID が無くても、%s なら今まで通り「-」', (_name, patch) => {
    showPayment(patch as Partial<OrderDetail>)
    expect(paymentIdValue()).toHaveTextContent(/^-$/)
  })
})

describe('OrderDetailModal のお届け先（イベント受け取り）', () => {
  it('イベント受け取りで住所が空の注文は「イベント受け取り（住所なし）」と出し、空欄の住所の行は出さない', () => {
    showPayment({ delivery_method: 'event', postal_code: '', prefecture: '', city: '', address_line1: '' })
    expect(screen.getByText('イベント受け取り（住所なし）')).toBeInTheDocument()
    expect(screen.queryByText('郵便番号')).toBeNull()
  })

  it('イベント受け取りでも住所が入力された注文は、住所を今まで通り出す', () => {
    showPayment({ delivery_method: 'event' })
    expect(screen.queryByText('イベント受け取り（住所なし）')).toBeNull()
    expect(screen.getByText('郵便番号')).toBeInTheDocument()
    expect(screen.getByText('東京都')).toBeInTheDocument()
  })

  it('通常発送の注文は住所を今まで通り出す', () => {
    showPayment({ delivery_method: 'standard' })
    expect(screen.queryByText('イベント受け取り（住所なし）')).toBeNull()
    expect(screen.getByText('郵便番号')).toBeInTheDocument()
  })
})
