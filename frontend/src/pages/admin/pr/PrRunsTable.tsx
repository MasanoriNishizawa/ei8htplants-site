import type { PrRun } from '../../../lib/api/api'
import { runStatusLabel } from './prText'

/**
 * 日時（ISO 形式）を日本時間の「2026/01/02 09:30」の形にする
 * @param iso - ISO 形式の日時
 * @returns 表示用の文字列
 */
function formatJstDateTime(iso: string): string {
  return new Date(iso).toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  })
}

/** PrRunsTable が受け取る値 */
interface PrRunsTableProps {
  /** 表示する実行の履歴 */
  runs: PrRun[]
}

/**
 * 実行の履歴の表（対象日・種類・状態・保存件数・捨てた件数・呼び出し回数・開始時刻。失敗のときは概要）
 * @param props - 実行の履歴
 * @returns 表。履歴が無ければ案内の文
 */
export default function PrRunsTable({ runs }: PrRunsTableProps) {
  if (runs.length === 0) {
    return <p style={{ textAlign: 'center', padding: '40px 0', color: 'var(--c-muted)' }}>実行の履歴はまだありません。</p>
  }
  return (
    /* 狭い幅では横にスクロールする外枠 */
    <div style={{ overflowX: 'auto' }}>
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
        <thead>
          <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
            {['対象日', '種類', '状態', '保存', '捨てた', '呼び出し', '開始時刻'].map((h) => (
              <th key={h} style={{ padding: '10px 14px', fontWeight: 500, color: 'var(--c-body)', whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id} style={{ borderBottom: '1px solid #f0f0f5', verticalAlign: 'top' }}>
              <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{r.target_date}</td>
              <td style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{r.kind === 'manual' ? '手動' : '自動'}</td>
              <td style={{ padding: '10px 14px' }}>
                {runStatusLabel(r.status)}
                {/* 失敗のときの概要 */}
                {r.status === 'failed' && r.error_summary && (
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: '#c0392b', wordBreak: 'break-word' }}>{r.error_summary}</p>
                )}
              </td>
              <td style={{ padding: '10px 14px' }}>{r.proposals_saved}</td>
              <td style={{ padding: '10px 14px' }}>{r.discarded_count}</td>
              <td style={{ padding: '10px 14px' }}>{r.gemini_calls}</td>
              <td style={{ padding: '10px 14px', color: 'var(--c-muted)', whiteSpace: 'nowrap' }}>
                {r.started_at ? formatJstDateTime(r.started_at) : '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
