/**
 * OrderDetailModal（注文詳細）の追跡番号の表示のテスト
 * - 改行・カンマでつないだ番号が 1 件ずつ並び、複数なら「追跡番号 n（m 個口）」になる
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
