/**
 * マイページの購入履歴（MemberOrders・MemberOrderDetail）のポイント表示のテスト
 * - points_used / points_awarded が 0 または null のときは出さない。値があれば「ポイント利用 -N pt」「付与 +N pt」を出す
 * api はモックにして本番には接続しない
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { LangProvider } from '../../../lib/lang/lang'
import { api, type MemberOrderDetail as Detail } from '../../../lib/api/api'
import MemberOrders from '../MemberOrders'
import MemberOrderDetail from '../MemberOrderDetail'

vi.mock('../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../lib/api/api')>()
  return { ...actual, api: { members: { orders: vi.fn(), order: vi.fn() } } }
})

/**
 * 注文 1 件（詳細の形）を作る
 * @param used - 使ったポイント
 * @param awarded - 付与されたポイント
 * @returns 注文
 */
const order = (used: number | null, awarded: number | null): Detail => ({
  id: 'o1', order_no: 'O1', created_at: '2026-12-10T03:00:00Z', status: 'paid', subtotal: 1000, shipping_fee: 0, total: 1000,
  delivery_method: 'standard', event_name: null, points_used: used, points_awarded: awarded, items: [{ product_name: '鉢', price: 1000, quantity: 1 }],
  pickup_code: null, cod_shipping_fee: null, carrier: null, tracking_number: null, tracking_url: null,
  customer_name: null, customer_email: null, customer_phone: null, postal_code: null, prefecture: null, city: null, address_line1: null, address_line2: null, note: null,
})

beforeEach(() => { localStorage.setItem('site-lang', 'ja') })

/**
 * 一覧を開く
 * @param o - 注文
 */
async function openList(o: Detail) {
  vi.mocked(api.members.orders).mockResolvedValue({ items: [o], total: 1, page: 1, page_size: 20 })
  render(<LangProvider><MemoryRouter><MemberOrders /></MemoryRouter></LangProvider>)
  await screen.findByText(/注文番号/)
}

/**
 * 詳細を開く
 * @param o - 注文
 */
async function openDetail(o: Detail) {
  vi.mocked(api.members.order).mockResolvedValue(o)
  render(<LangProvider><MemoryRouter initialEntries={['/o/o1']}><Routes><Route path="/o/:orderId" element={<MemberOrderDetail />} /></Routes></MemoryRouter></LangProvider>)
  await screen.findByText('ご注文の商品')
}

describe('購入履歴のポイント表示', () => {
  it('一覧: 値があれば出す', async () => {
    await openList(order(300, 85))
    expect(screen.getByText(/ポイント利用 -300 pt/)).toBeInTheDocument()
    expect(screen.getByText(/付与 \+85 pt/)).toBeInTheDocument()
  })
  it('一覧: 0 と null は出さない', async () => {
    await openList(order(0, null))
    expect(screen.queryByText(/ポイント利用/)).not.toBeInTheDocument()
    expect(screen.queryByText(/付与/)).not.toBeInTheDocument()
  })
  it('詳細: 値があれば出す', async () => {
    await openDetail(order(300, 85))
    expect(screen.getByText('ポイント利用')).toBeInTheDocument()
    expect(screen.getByText('-300 pt')).toBeInTheDocument()
    expect(screen.getByText('+85 pt')).toBeInTheDocument()
  })
  it('詳細: 0 と null は出さない', async () => {
    await openDetail(order(null, 0))
    expect(screen.queryByText('ポイント利用')).not.toBeInTheDocument()
    expect(screen.queryByText('付与')).not.toBeInTheDocument()
  })
})

/** ヤマトの検索ページ（全番号で同じ URL） */
const YAMATO_URL = 'https://toi.kuronekoyamato.co.jp/cgi-bin/tneko'

describe('購入履歴の詳細: お問い合わせ番号', () => {
  it('ヤマト（全部同じ URL）は番号をリンクにせず、検索ページのリンク 1 つと案内を出す', async () => {
    await openDetail({ ...order(null, null), carrier: 'ヤマト運輸', tracking_number: 'Y1\nY2', tracking_numbers: ['Y1', 'Y2'], tracking_urls: [YAMATO_URL, YAMATO_URL] })
    expect(screen.getByText('Y1')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Y1' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Y2' })).toBeNull()
    const links = screen.getAllByRole('link', { name: 'ヤマト運輸の荷物お問い合わせページ' })
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', YAMATO_URL)
    expect(screen.getByText('上のページで番号を入力して検索してください')).toBeInTheDocument()
    expect(screen.getByText('2 個口')).toBeInTheDocument()
  })

  it('佐川のように番号ごとの URL なら、番号それぞれがリンクになる', async () => {
    await openDetail({ ...order(null, null), carrier: '佐川急便', tracking_number: 'S1\nS2', tracking_numbers: ['S1', 'S2'], tracking_urls: ['https://sagawa.example/?n=S1', 'https://sagawa.example/?n=S2'] })
    expect(screen.getByRole('link', { name: 'S1' })).toHaveAttribute('href', 'https://sagawa.example/?n=S1')
    expect(screen.getByRole('link', { name: 'S2' })).toHaveAttribute('href', 'https://sagawa.example/?n=S2')
    expect(screen.queryByText('ヤマト運輸の荷物お問い合わせページ')).toBeNull()
  })

  it('tracking_numbers が無い古い応答は tracking_number を分けて 1 件ずつ出す', async () => {
    await openDetail({ ...order(null, null), carrier: '日本郵便', tracking_number: 'J1, J2' })
    expect(screen.getByText('J1')).toBeInTheDocument()
    expect(screen.getByText('J2')).toBeInTheDocument()
    expect(screen.getByText('2 個口')).toBeInTheDocument()
  })
})
