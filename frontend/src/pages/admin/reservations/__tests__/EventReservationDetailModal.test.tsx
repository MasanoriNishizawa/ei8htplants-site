/**
 * EventReservationDetailModal（イベント別の予約詳細シート）の共通モーダル部品まわりのテスト
 * - 詳細カードに admin-sheet-box、CSS（85dvh・--app-height）が描画される
 * - 開いている間 body が固定され、閉じると戻る。開くと dialog へフォーカスが移る
 * - 閉じるボタン・暗幕の操作は従来どおり onClose を呼ぶ
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import EventReservationDetailModal from '../EventReservationDetailModal'
import type { ReservationWithTime } from '../eventReservationExports'

/** 確認用の予約 */
const RESERVATION = {
  id: 'r-1', event_id: 'e-1', name: '詳細さん', email: 'd@example.com', phone: null, participants: 1, note: null,
  status: 'pending', session_id: 's-1', bring_plant: false, bring_pot: false, preferred_date: null, preferred_time: null,
  session_time: undefined, created_at: '2099-05-01T00:00:00Z', email_failed: null,
} as unknown as ReservationWithTime

describe('EventReservationDetailModal — 共通モーダル部品', () => {
  it('詳細カードに admin-sheet-box が付き、インラインの高さ上限・スクロール指定は残らない', () => {
    render(<EventReservationDetailModal reservation={RESERVATION} updating={false} onClose={vi.fn()} onStatusChange={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: '詳細さん さんの予約の詳細' })
    expect(dialog).toHaveClass('admin-sheet-box')
    expect(dialog.style.maxHeight).toBe('')
    expect(dialog.style.overflowY).toBe('')
    const css = document.querySelector('style')!.textContent!
    expect(css).toContain('85dvh')
    expect(css).toContain('--app-height')
  })

  it('開いている間は body が固定され、閉じる（アンマウント）と戻る。開くと dialog にフォーカスが移る', () => {
    document.body.style.position = ''
    const { unmount } = render(<EventReservationDetailModal reservation={RESERVATION} updating={false} onClose={vi.fn()} onStatusChange={vi.fn()} />)
    expect(document.body.style.position).toBe('fixed')
    expect(screen.getByRole('dialog')).toHaveFocus()
    unmount()
    expect(document.body.style.position).toBe('')
  })

  it('閉じるボタン・暗幕で onClose を呼び、カード内のクリックでは呼ばない', () => {
    const onClose = vi.fn()
    render(<EventReservationDetailModal reservation={RESERVATION} updating={false} onClose={onClose} onStatusChange={vi.fn()} />)
    const dialog = screen.getByRole('dialog')
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(dialog.parentElement!)
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
