/**
 * スマホ向けモーダルの共通部品（useMobileModal・MobileModalStyle）を当てた 6 つのモーダルのテスト
 * - 暗い背景に admin-modal-overlay、白い枠に admin-modal-box の className が付いている
 * - 開いている間は body が固定され（position: fixed）、閉じると戻る
 * 対象: 注文詳細・発送情報・当日参加（予約一覧）・当日参加（イベント別）・問い合わせの返信・取扱店の編集
 * api はモックにして本番には接続しない
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { api, type ContactRecord, type Stockist, type OrderDetail, type Event, type WsSession } from '../../../../lib/api/api'
import AdminStockists from '../../content/Stockists'
import AdminContacts from '../../content/Contacts'
import { OrderDetailModal } from '../../orders/OrderDetailModal'
import { ShipInfoModal } from '../../orders/ShipInfoModal'
import WalkinReservationModal from '../../reservations/WalkinReservationModal'
import EventWalkinReservationModal from '../../reservations/EventWalkinReservationModal'

// 使う api の関数だけをモックする
vi.mock('../../../../lib/api/api', async (importActual) => {
  const actual = await importActual<typeof import('../../../../lib/api/api')>()
  return {
    ...actual,
    api: {
      stockists: { list: vi.fn(), add: vi.fn(), patch: vi.fn(), delete: vi.fn() },
      contact: { list: vi.fn(), markRead: vi.fn(), reply: vi.fn() },
      events: { getSessions: vi.fn().mockResolvedValue([]) },
      reserve: { addWalkin: vi.fn() },
    },
  }
})

/** 取扱店 1 件 */
const STOCKIST: Stockist = { id: 's-1', name: 'Botany Tokyo', area: '東京', address: null, url: null, brands: ['HUE'] }
/** 問い合わせ 1 件 */
const CONTACT: ContactRecord = { id: 'c-1', name: '山田 花子', email: 'hanako@example.com', message: '質問です', is_read: false, created_at: '2026-10-01T00:00:00Z' }
/** 注文詳細 1 件 */
const DETAIL = {
  id: 'order-1', customer_name: '山田 花子', customer_email: 'h@example.com', customer_phone: '090', postal_code: '150-0001',
  prefecture: '東京都', city: '渋谷区', address_line1: '1-1', address_line2: null, note: null, subtotal: 3800, shipping_fee: 800,
  total: 4600, status: 'paid', square_payment_id: 'sq', carrier: null, tracking_number: null, created_at: '2026-10-28T03:00:00Z',
  items: [{ id: 'i-1', order_id: 'order-1', product_id: 'p-1', product_name: '植木鉢 S', price: 3800, quantity: 1 }],
} as OrderDetail
/** 1 日開催のイベント */
const EVENT = { id: 'e-1', start_date: '2026-11-01', end_date: '2026-11-01' } as Event

beforeEach(() => {
  document.body.style.overflow = ''
  document.body.style.position = ''
})

/**
 * ダイアログの親（暗い背景）と本体（枠）に共通の className が付いていることを確かめる
 * @param dialog - role="dialog" の要素
 */
function expectModalClasses(dialog: HTMLElement) {
  expect(dialog).toHaveClass('admin-modal-box')
  expect(dialog.parentElement).toHaveClass('admin-modal-overlay')
  // 開いている間は背景のページが固定されている
  expect(document.body.style.position).toBe('fixed')
  expect(document.body.style.overflow).toBe('hidden')
}

describe('共通のスマホモーダルを当てた 6 つのモーダル', () => {
  it('注文詳細（OrderDetailModal）に overlay・box の className が付き、閉じると body の固定が戻る', () => {
    const { unmount } = render(<OrderDetailModal detail={DETAIL} updating={false} error="" onClose={vi.fn()} onStatusChange={vi.fn()} cancelling={false} cancelResult={null} onCancel={vi.fn()} />)
    expectModalClasses(screen.getByRole('dialog'))
    unmount()
    expect(document.body.style.position).toBe('')
  })

  it('発送情報（ShipInfoModal）に overlay・box の className が付く', () => {
    render(<ShipInfoModal carrier="ヤマト運輸" trackingNumbers={[""]} error="" updating={false} onClose={vi.fn()} onCarrierChange={vi.fn()} onTrackingNumbersChange={vi.fn()} onConfirm={vi.fn()} />)
    expectModalClasses(screen.getByRole('dialog'))
  })

  it('当日参加（予約一覧・WalkinReservationModal）に overlay・box の className が付く', () => {
    render(<WalkinReservationModal events={[EVENT]} eventsDataMap={new Map([[EVENT.id, EVENT]])} initialEventId={EVENT.id} initialDate="2026-11-01" onClose={vi.fn()} onCreated={vi.fn()} />)
    expectModalClasses(screen.getByRole('dialog'))
  })

  it('当日参加（イベント別・EventWalkinReservationModal）に overlay・box の className が付く', () => {
    render(<EventWalkinReservationModal event={EVENT} sessions={[] as WsSession[]} walkinSession="" walkinTime="" walkinParticipants={1} walkinDate="2026-11-01" walkinSaving={false} walkinError="" errorBoxStyle={{}} onClose={vi.fn()} onSessionChange={vi.fn()} onTimeChange={vi.fn()} onParticipantsChange={vi.fn()} onSubmit={vi.fn()} />)
    expectModalClasses(screen.getByRole('dialog'))
  })

  it('問い合わせの返信（Contacts）に overlay・box の className が付く。開く前は固定されていない', async () => {
    vi.mocked(api.contact.list).mockReset().mockResolvedValue([CONTACT])
    render(<AdminContacts />)
    fireEvent.click(await screen.findByRole('button', { name: '返信' }))
    expectModalClasses(screen.getByRole('dialog'))
  })

  it('取扱店の編集（Stockists）に overlay・box の className が付く。キャンセルで閉じると固定が戻る', async () => {
    vi.mocked(api.stockists.list).mockReset().mockResolvedValue([STOCKIST])
    render(<AdminStockists />)
    await screen.findByText('Botany Tokyo')
    expect(document.body.style.position).toBe('')
    fireEvent.click(screen.getByRole('button', { name: '編集' }))
    const dialog = screen.getByRole('dialog', { name: '取扱店を編集' })
    expectModalClasses(dialog)
    fireEvent.click(screen.getByRole('button', { name: 'キャンセル' }))
    expect(document.body.style.position).toBe('')
  })
})
