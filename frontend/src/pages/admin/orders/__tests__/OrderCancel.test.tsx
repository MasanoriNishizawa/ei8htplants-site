/**
 * 管理画面の注文のキャンセルとポイントの表示（Orders.tsx・OrderDetailModal.tsx・OrderTable.tsx）のテスト
 * - 一覧のステータスの select には「キャンセル」の選択肢が無い（支払済・発送済・配達完了だけ）。キャンセル済みの注文は select の代わりにバッジ
 * - 詳細の「この注文をキャンセルする」→ 確認ダイアログ（3 つの注意文）→「キャンセルを確定する」で POST /orders/{id}/cancel を呼ぶ。「戻る」なら呼ばない
 * - 成功すると結果（取り消した付与ポイント・返却した使用ポイント）を出し、注文を読み直して状態をキャンセルにする。already_cancelled の文言
 * - 失敗すると失敗の文言を出し、結果が不明でも注文を読み直して今の状態を見せる
 * - キャンセル済みの注文は、状態を変える操作とキャンセルボタンが無い
 * - ポイントを使った注文は「ポイント利用」、付与があれば「付与ポイント」を出す
 * api.orders はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { api, ApiError, type Order, type OrderDetail } from '../../../../lib/api/api'
import AdminOrders from '../Orders'

// 注文管理で使う API だけを置き換える（ApiError などはそのまま使う）
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return { ...actual, api: { orders: { list: vi.fn(), get: vi.fn(), updateStatus: vi.fn(), notifyCodShipping: vi.fn(), cancel: vi.fn() } } }
})

/** 支払済みの注文（ポイントなし） */
const ORDER: Order = {
  id: 'order-1', customer_name: '山田 花子', customer_email: 'hanako@example.com', customer_phone: '090-1234-5678',
  postal_code: '150-0001', prefecture: '東京都', city: '渋谷区', address_line1: '神宮前1-1-1', address_line2: null,
  note: null, subtotal: 3800, shipping_fee: 800, total: 4600, status: 'paid', square_payment_id: 'sq-pay-1',
  carrier: null, tracking_number: null, created_at: '2026-10-28T03:00:00Z',
}
/** 詳細（明細つき） */
const DETAIL: OrderDetail = {
  ...ORDER, items: [{ id: 'item-1', order_id: ORDER.id, product_id: 'product-1', product_name: '植木鉢 S', price: 3800, quantity: 1 }],
}
/** キャンセル後に読み直して返す詳細 */
const CANCELLED_DETAIL: OrderDetail = { ...DETAIL, status: 'cancelled' }

beforeEach(() => {
  vi.mocked(api.orders.list).mockReset().mockResolvedValue([ORDER])
  vi.mocked(api.orders.get).mockReset().mockResolvedValue(DETAIL)
  vi.mocked(api.orders.updateStatus).mockReset()
  vi.mocked(api.orders.cancel).mockReset().mockResolvedValue({ result: 'cancelled', points_revoked: 38, points_refunded: 500 })
})

/**
 * 注文管理を開き、詳細モーダルを開く
 * @returns 詳細ダイアログ
 */
async function openDetail() {
  render(<AdminOrders />)
  fireEvent.click(await screen.findByRole('button', { name: '詳細' }))
  return screen.findByRole('dialog', { name: '注文詳細' })
}

describe('ステータスの選択肢', () => {
  it('一覧の select には支払済・発送済・配達完了だけがあり、「キャンセル」は無い', async () => {
    render(<AdminOrders />)
    const select = await screen.findByRole('combobox', { name: '山田 花子 様の注文のステータス' })
    expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['支払済', '発送済', '配達完了'])
  })

  it('詳細のステータスのボタンにも「キャンセル」は無い（専用のボタンは別にある）', async () => {
    const dialog = await openDetail()
    expect(within(dialog).queryByRole('button', { name: 'キャンセル' })).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '支払済' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '配達完了' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' })).toBeInTheDocument()
  })

  it('キャンセル済みの注文は、一覧では select の代わりにバッジを出す', async () => {
    vi.mocked(api.orders.list).mockResolvedValue([{ ...ORDER, status: 'cancelled' }])
    render(<AdminOrders />)
    expect(await screen.findByText('キャンセル')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  })
})

describe('注文のキャンセル', () => {
  it('ボタンを押すと確認ダイアログを出し、3 つの注意文を表示する。この時点では API を呼ばない', async () => {
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    const confirm = await screen.findByRole('alertdialog', { name: 'この注文をキャンセルしますか？' })
    expect(within(confirm).getByText(/Square の返金は行いません/)).toBeInTheDocument()
    expect(within(confirm).getByText(/付与したポイントの取り消しと、使われたポイントの返却を行います/)).toBeInTheDocument()
    expect(within(confirm).getByText(/取り消せません/)).toBeInTheDocument()
    expect(api.orders.cancel).not.toHaveBeenCalled()
  })

  it('確認ダイアログの「戻る」を押すと閉じ、API は呼ばない', async () => {
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    fireEvent.click(await screen.findByRole('button', { name: '戻る' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(api.orders.cancel).not.toHaveBeenCalled()
  })

  it('「キャンセルを確定する」で POST を呼び、結果（取り消し・返却のポイント）を出して、注文を読み直し状態をキャンセルにする', async () => {
    vi.mocked(api.orders.get).mockResolvedValueOnce(DETAIL).mockResolvedValue(CANCELLED_DETAIL)
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    fireEvent.click(await screen.findByRole('button', { name: 'キャンセルを確定する' }))
    await waitFor(() => expect(api.orders.cancel).toHaveBeenCalledWith('order-1'))
    expect(await screen.findByText(/注文をキャンセルしました。/)).toHaveTextContent('付与ポイントの取り消し: 38 pt ／ 使用ポイントの返却: 500 pt')
    // 読み直した結果が一覧と詳細に反映され、操作が無くなる
    await waitFor(() => expect(screen.queryByRole('button', { name: 'この注文をキャンセルする' })).not.toBeInTheDocument())
    expect(screen.getByText('キャンセル済みの注文は、状態を変更できません。')).toBeInTheDocument()
    expect(api.orders.get).toHaveBeenCalledTimes(2)
  })

  it('すでにキャンセル済み（already_cancelled）の結果はその旨の文言にする', async () => {
    vi.mocked(api.orders.cancel).mockResolvedValue({ result: 'already_cancelled', points_revoked: 0, points_refunded: 0 })
    vi.mocked(api.orders.get).mockResolvedValueOnce(DETAIL).mockResolvedValue(CANCELLED_DETAIL)
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    fireEvent.click(await screen.findByRole('button', { name: 'キャンセルを確定する' }))
    expect(await screen.findByText(/この注文はすでにキャンセル済みです。/)).toBeInTheDocument()
  })

  it('キャンセルに失敗したら失敗の文言を出し、結果が不明でも注文を読み直して今の状態を見せる', async () => {
    vi.mocked(api.orders.cancel).mockRejectedValue(new ApiError(409, '409', '拒否されました'))
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    fireEvent.click(await screen.findByRole('button', { name: 'キャンセルを確定する' }))
    expect(await screen.findByText('キャンセルに失敗しました（拒否されました）')).toBeInTheDocument()
    expect(api.orders.get).toHaveBeenCalledTimes(2)
    // 状態は変わっていないので、もう一度キャンセルできる
    expect(screen.getByRole('button', { name: 'この注文をキャンセルする' })).toBeEnabled()
    expect(screen.queryByText(/注文をキャンセルしました。/)).not.toBeInTheDocument()
  })

  it('失敗のあとの読み直しも失敗しても、画面は壊れず失敗の文言を出す', async () => {
    vi.mocked(api.orders.cancel).mockRejectedValue(new ApiError(503, '503', null))
    vi.mocked(api.orders.get).mockResolvedValueOnce(DETAIL).mockRejectedValue(new Error('network'))
    const dialog = await openDetail()
    fireEvent.click(within(dialog).getByRole('button', { name: 'この注文をキャンセルする' }))
    fireEvent.click(await screen.findByRole('button', { name: 'キャンセルを確定する' }))
    expect(await screen.findByText(/キャンセルに失敗しました/)).toBeInTheDocument()
  })

  it('キャンセル済みの注文を開くと、キャンセルのボタンも状態を変えるボタンも出さない', async () => {
    vi.mocked(api.orders.get).mockResolvedValue(CANCELLED_DETAIL)
    vi.mocked(api.orders.list).mockResolvedValue([{ ...ORDER, status: 'cancelled' }])
    const dialog = await openDetail()
    expect(within(dialog).getByText('キャンセル済みの注文は、状態を変更できません。')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'この注文をキャンセルする' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: '配達完了' })).not.toBeInTheDocument()
  })
})

describe('ポイントの表示', () => {
  it('ポイントを使った注文は「ポイント利用」、付与があれば「付与ポイント」を詳細に出す', async () => {
    vi.mocked(api.orders.get).mockResolvedValue({ ...DETAIL, points_used: 500, points_awarded: 1200 })
    const dialog = await openDetail()
    expect(within(dialog).getByText('ポイント利用: -¥500')).toBeInTheDocument()
    expect(within(dialog).getByText('付与ポイント: 1,200 pt')).toBeInTheDocument()
  })

  it('ポイントの項目が 0・無し・null なら、どちらの行も出さない', async () => {
    vi.mocked(api.orders.get).mockResolvedValue({ ...DETAIL, points_used: 0, points_awarded: null })
    const dialog = await openDetail()
    expect(within(dialog).queryByText(/ポイント利用/)).not.toBeInTheDocument()
    expect(within(dialog).queryByText(/付与ポイント/)).not.toBeInTheDocument()
  })
})
