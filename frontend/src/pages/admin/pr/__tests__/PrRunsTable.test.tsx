/**
 * 実行の履歴の表（PrRunsTable.tsx）のテスト
 *
 * 確かめること:
 * 1. 空のときの案内
 * 2. 種類（自動・手動）・状態・件数・開始時刻（日本時間）の表示
 * 3. 失敗のときだけ error_summary を出す
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import PrRunsTable from '../PrRunsTable'
import { makeRun } from './prTestUtils'

describe('PrRunsTable', () => {
  it('履歴が 0 件なら、表ではなく案内の文を出す', () => {
    render(<PrRunsTable runs={[]} />)
    expect(screen.getByText('実行の履歴はまだありません。')).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
  })

  it('列の見出しが 7 つ並ぶ', () => {
    render(<PrRunsTable runs={[makeRun()]} />)
    expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['対象日', '種類', '状態', '保存', '捨てた', '呼び出し', '開始時刻'])
  })

  it('自動の実行は「自動」、手動の実行は「手動」と出る', () => {
    render(<PrRunsTable runs={[makeRun({ id: 'a', kind: 'auto' }), makeRun({ id: 'b', kind: 'manual' })]} />)
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByText('自動')).toBeInTheDocument()
    expect(within(rows[1]).getByText('手動')).toBeInTheDocument()
  })

  it('対象日・状態・保存・捨てた・呼び出しの件数が出る', () => {
    render(<PrRunsTable runs={[makeRun({ target_date: '2026-03-04', status: 'partial', proposals_saved: 5, discarded_count: 2, gemini_calls: 7 })]} />)
    const cells = within(screen.getAllByRole('row')[1]).getAllByRole('cell').map((c) => c.textContent)
    expect(cells.slice(0, 6)).toEqual(['2026-03-04', '自動', '一部のみ成功', '5', '2', '7'])
  })

  it('開始時刻は日本時間（UTC+9）で出す。無ければ「—」', () => {
    render(<PrRunsTable runs={[makeRun({ id: 'a', started_at: '2026-01-02T00:30:00Z' }), makeRun({ id: 'b', started_at: null })]} />)
    const rows = screen.getAllByRole('row').slice(1)
    expect(within(rows[0]).getByText(/2026\/01\/02 09:30/)).toBeInTheDocument()
    expect(within(rows[1]).getByText('—')).toBeInTheDocument()
  })

  it('失敗の実行には error_summary を出し、成功の実行には（あっても）出さない', () => {
    render(<PrRunsTable runs={[
      makeRun({ id: 'a', status: 'failed', error_summary: '鍵が無効です' }),
      makeRun({ id: 'b', status: 'succeeded', error_summary: '出してはいけない' }),
      makeRun({ id: 'c', status: 'failed', error_summary: null }),
    ]} />)
    expect(screen.getByText('鍵が無効です')).toBeInTheDocument()
    expect(screen.queryByText('出してはいけない')).not.toBeInTheDocument()
    expect(screen.getAllByText('失敗')).toHaveLength(2)
  })
})
