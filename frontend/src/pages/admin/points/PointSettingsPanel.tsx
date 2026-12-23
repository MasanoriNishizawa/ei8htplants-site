import { useEffect, useState } from 'react'
import { api, ApiError, type PointSettings as PointSettingsData, type AdminPointsSummary } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { pointsAdminErrorMessage } from '../shared/pointsErrors'
import { ORDER_ERROR_BOX_STYLE } from '../orders/orderPresentation'
import { formatJstDate } from '../../../lib/localDate'

/** 付与率の上限（% 表記。API は rate_bp で 0〜1000） */
const MAX_RATE_PERCENT = 10

/** 白い枠 */
const panelStyle: React.CSSProperties = { background: '#fff', border: '1px solid #dddde8', padding: '20px 24px', margin: '0 0 24px' }
/** 枠の小見出し */
const sectionTitleStyle: React.CSSProperties = { fontSize: 15, fontWeight: 500, margin: '0 0 16px', color: 'var(--c-ink)' }
/** ボタン */
const buttonStyle: React.CSSProperties = { padding: '8px 20px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }

/**
 * 読み込みを自動でやり直すときの待ち時間（ミリ秒）。配列の長さがやり直しの回数（2 回）。
 * サーバーの一時的な不調（503 など）を、画面を開いた直後に見せないための値（会員情報の自動やり直しと同じ考え方）
 */
const LOAD_RETRY_DELAYS_MS = [400, 1200]

/**
 * 一時的な失敗か（サーバーエラー 5xx と、応答の無い通信エラー）。4xx はやり直しても変わらないので false
 * @param err - 投げられたエラー
 * @returns やり直す価値があれば true
 */
function isTransientError(err: unknown): boolean {
  return err instanceof ApiError ? err.status >= 500 : true
}

/**
 * 読み込み関数を、一時的な失敗なら待って最大 2 回までやり直して実行する
 * 1. 実行して成功すれば結果を返す
 * 2. 一時的な失敗なら、待ち時間を置いてやり直す
 * 3. 4xx・回数を使い切ったときは、そのまま投げる
 * @param fn - 読み込みの関数
 * @returns 読み込んだ結果
 */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  // やり直した回数
  let attempt = 0
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (!isTransientError(err) || attempt >= LOAD_RETRY_DELAYS_MS.length) throw err
      await new Promise<void>((resolve) => setTimeout(resolve, LOAD_RETRY_DELAYS_MS[attempt]))
      attempt += 1
    }
  }
}

/** 概要の表の行（左が項目名、右が値） */
const summaryRowStyle: React.CSSProperties = { borderBottom: '1px solid #f0f0f5' }

/**
 * ポイントの概要の枠（GET /admin/points/summary）。設定の読み込みとは独立して読み込み、失敗してもこの枠にだけ再試行を出す。
 * 1. 開いたときに概要を読む
 * 2. 失敗したら「読み込めませんでした」と再試行ボタンを出す
 * 3. 残高がマイナスの会員が 1 人以上なら注意の色で出す（0 人のときも行は出す）
 * 4. 一時的な失敗は自動で最大 2 回やり直す。親が reloadSignal を増やしたら読み直す（設定の再試行と一緒に直すため）
 * @param props.reloadSignal - 増えるたびに概要を読み直す数
 * @returns 概要の枠
 */
function PointsSummaryPanel({ reloadSignal }: { reloadSignal: number }) {
  // 読み込んだ概要（読み込み中・失敗は null）
  const [summary, setSummary] = useState<AdminPointsSummary | null>(null)
  // 読み込みに失敗したか
  const [failed, setFailed] = useState(false)

  /**
   * 概要を読み込む
   * @returns 読み込みが終わる Promise
   */
  const loadSummary = async () => {
    setFailed(false)
    try {
      setSummary(await withRetry(() => api.adminPoints.getSummary()))
    } catch {
      setFailed(true)
    }
  }

  // 1. 開いたときと、親から読み直しの合図が来たときに読む
  useEffect(() => { void loadSummary() }, [reloadSignal])

  /** 項目名のセル */
  const th: React.CSSProperties = { padding: '8px 12px', fontWeight: 400, textAlign: 'left', color: 'var(--c-muted)', whiteSpace: 'nowrap' }
  /** 値のセル */
  const td: React.CSSProperties = { padding: '8px 12px' }

  return (
    <section style={panelStyle} aria-label="ポイントの概要">
      <h3 style={sectionTitleStyle}>ポイントの概要</h3>
      {failed && (
        <p role="alert" style={{ ...ORDER_ERROR_BOX_STYLE, margin: 0 }}>
          読み込めませんでした。{' '}
          <button type="button" onClick={() => { void loadSummary() }} style={buttonStyle}>再試行</button>
        </p>
      )}
      {!summary && !failed && <p style={{ color: 'var(--c-muted)', margin: 0 }}>読み込み中...</p>}
      {summary && (
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
          <tbody>
            <tr style={summaryRowStyle}><th scope="row" style={th}>ポイントを持つ会員</th><td style={td}>{summary.members_with_balance.toLocaleString('ja-JP')} 人</td></tr>
            <tr style={summaryRowStyle}><th scope="row" style={th}>発行済みの残高の合計</th><td style={td}>{summary.total_balance.toLocaleString('ja-JP')} pt</td></tr>
            <tr style={summaryRowStyle}><th scope="row" style={th}>30 日以内に期限が切れる</th><td style={td}>{summary.expiring_30d.members.toLocaleString('ja-JP')} 人・{summary.expiring_30d.points.toLocaleString('ja-JP')} pt</td></tr>
            <tr style={summaryRowStyle}><th scope="row" style={th}>会場での付与の合計</th><td style={td}>{summary.venue_total_granted.toLocaleString('ja-JP')} pt（購入金額 ¥{summary.venue_total_amount_yen.toLocaleString('ja-JP')}）</td></tr>
            {/* 会場で使われたポイントの合計（古い応答で無いときは 0 として出す） */}
            <tr style={summaryRowStyle}><th scope="row" style={th}>会場での使用の合計</th><td style={td}>{(summary.venue_total_used ?? 0).toLocaleString('ja-JP')} pt</td></tr>
            <tr><th scope="row" style={th}>残高がマイナスの会員</th><td data-testid="negative-members" style={{ ...td, color: summary.negative_members > 0 ? '#c0392b' : undefined, fontWeight: summary.negative_members > 0 ? 500 : undefined }}>{summary.negative_members.toLocaleString('ja-JP')} 人</td></tr>
          </tbody>
        </table>
      )}
    </section>
  )
}

/**
 * ポイントの設定と概要の中身（会員ページ /admin/members の折りたたみの欄に置く部品）。付与率（% で入力）・スイッチ（ON/OFF）・変更履歴・概要を扱う。
 * 親が開いたときだけ描画するので、開いたときに初めて読み込む（会員一覧の表示を遅くしない）。
 * 1. 開いたときに設定を読む
 * 2. 付与率を保存する（PUT に rate_bp だけを送る）
 * 3. スイッチを切り替える（OFF にするとき、確保したままの件数が 0 でなければ警告を出して確認する。PUT に enabled だけを送る）
 * @returns ポイントの設定と概要の中身
 */
export default function PointSettingsPanel() {
  // 読み込んだ設定（読み込み中・失敗は null）
  const [data, setData] = useState<PointSettingsData | null>(null)
  // 読み込みの失敗の文言
  const [loadError, setLoadError] = useState('')
  // 付与率の入力中の文字列（% 表記。例: 1 や 1.5）
  const [rateInput, setRateInput] = useState('')
  // 保存・切り替えの送信中か
  const [saving, setSaving] = useState(false)
  // 操作の結果の文言（成功は message、失敗は error）
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  // 概要の枠への読み直しの合図（設定の再試行のたびに 1 増やす）
  const [summaryReload, setSummaryReload] = useState(0)

  /**
   * 設定を読み込んで画面に反映する（一時的な失敗は自動で最大 2 回やり直す）
   * @returns 読み込みが終わる Promise
   */
  const load = async () => {
    try {
      /** 読み込んだ設定 */
      const r = await withRetry(() => api.adminPoints.getSettings())
      setData(r)
      setRateInput(String(r.rate_bp / 100))
      setLoadError('')
    } catch (e) {
      setLoadError(failMessage('ポイント設定の読み込みに失敗しました', e))
    }
  }

  // 1. 開いたときに読む
  useEffect(() => { void load() }, [])

  /**
   * 設定のエラー帯の「再試行」。設定を読み直し、概要の枠にも読み直しの合図を送る（1 ボタンで両方直る）
   * @returns 読み込みが終わる Promise
   */
  const retryAll = async () => {
    setSummaryReload((n) => n + 1)
    await load()
  }

  /** 入力した % を rate_bp にした値（0〜1000 の整数のとき。そうでなければ null） */
  const rateBp: number | null = (() => {
    if (!/^\d{1,2}(\.\d{1,2})?$/.test(rateInput)) return null
    const bp = Math.round(Number(rateInput) * 100)
    return bp >= 0 && bp <= MAX_RATE_PERCENT * 100 ? bp : null
  })()

  /**
   * 付与率を保存する（rate_bp だけを送る）
   * @returns 保存が終わる Promise
   */
  const saveRate = async () => {
    if (rateBp === null || !data) return
    if (!window.confirm(`付与率を ${rateBp / 100}% に変更します。よろしいですか？\n（変更後の購入から適用されます）`)) return
    setSaving(true); setMessage(''); setError('')
    try {
      await api.adminPoints.updateSettings({ rate_bp: rateBp })
      setMessage('付与率を保存しました。')
      await load()
    } catch (e) {
      setError(pointsAdminErrorMessage('付与率の保存に失敗しました', e))
      await load()
    } finally { setSaving(false) }
  }

  /**
   * スイッチを切り替える（enabled だけを送る）。OFF にするとき確保したままの件数があれば警告して確認する
   * @param next - 切り替え後の状態
   * @returns 切り替えが終わる Promise
   */
  const toggle = async (next: boolean) => {
    if (!data) return
    if (!next && data.held_count > 0) {
      if (!window.confirm(`決済の途中でポイントを確保したままの注文が ${data.held_count} 件あります。OFF にすると、その注文の扱いに注意が必要です（手順書を確認してください）。本当に OFF にしますか？`)) return
    } else if (!window.confirm(next ? 'ポイント機能を ON にします。購入画面にポイントの欄が出ます。よろしいですか？' : 'ポイント機能を OFF にします。よろしいですか？')) return
    setSaving(true); setMessage(''); setError('')
    try {
      /** 更新結果（OFF のとき警告が付くことがある） */
      const r = await api.adminPoints.updateSettings({ enabled: next })
      setMessage(`ポイント機能を ${r.enabled ? 'ON' : 'OFF'} にしました。${r.warning ? ` 警告: ${r.warning}` : ''}`)
      await load()
    } catch (e) {
      setError(pointsAdminErrorMessage('スイッチの切り替えに失敗しました', e))
      await load()
    } finally { setSaving(false) }
  }

  return (
    <div>
      {loadError && (
        <p role="alert" style={ORDER_ERROR_BOX_STYLE}>
          {loadError}{' '}
          <button type="button" onClick={() => { void retryAll() }} style={buttonStyle}>再試行</button>
        </p>
      )}
      {!data && !loadError && <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>}
      {error && <p role="alert" style={ORDER_ERROR_BOX_STYLE}>{error}</p>}
      {message && <p role="status" style={{ fontSize: 13, color: '#155724', background: '#d4edda', padding: '8px 14px', margin: '0 0 16px' }}>{message}</p>}
      {/* ポイントの概要（設定の読み込みとは別に動く） */}
      <PointsSummaryPanel reloadSignal={summaryReload} />
      {data && (
        <>
          {/* スイッチ */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>ポイント機能のスイッチ</h3>
            <p style={{ fontSize: 14, margin: '0 0 12px' }}>
              いまの状態: <strong>{data.enabled ? 'ON' : 'OFF'}</strong>
              <span style={{ color: 'var(--c-muted)', fontSize: 12, marginLeft: 12 }}>
                ON のあいだ、購入画面にポイントの欄が出て、購入でポイントが貯まります。
              </span>
            </p>
            <p style={{ fontSize: 13, color: data.held_count > 0 ? '#c0392b' : 'var(--c-muted)', margin: '0 0 12px' }}>
              決済の途中でポイントを確保したままの件数: {data.held_count} 件
            </p>
            <button type="button" disabled={saving} onClick={() => { void toggle(!data.enabled) }} style={buttonStyle}>
              {data.enabled ? 'OFF にする' : 'ON にする'}
            </button>
          </section>

          {/* 付与率 */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>付与率</h3>
            <p style={{ fontSize: 13, color: 'var(--c-muted)', margin: '0 0 12px', lineHeight: 1.8 }}>
              購入時に「商品の金額（使用ポイントを引いたあと・送料を除く）× 付与率」を、端数を切り捨てて付与します。0〜{MAX_RATE_PERCENT}% の範囲で、小数第 2 位まで入力できます。
            </p>
            <label htmlFor="point-rate" style={{ fontSize: 13 }}>付与率（%）</label>{' '}
            <input id="point-rate" type="text" inputMode="decimal" value={rateInput} disabled={saving}
              onChange={(e) => setRateInput(e.target.value.trim())} aria-invalid={rateBp === null}
              style={{ width: 90, padding: '6px 10px', border: `1px solid ${rateBp === null ? '#c0392b' : '#dddde8'}`, fontSize: 14 }} />
            {' '}
            <button type="button" disabled={saving || rateBp === null || rateBp === data.rate_bp} onClick={() => { void saveRate() }} style={buttonStyle}>保存</button>
            {rateBp === null && <p role="alert" style={{ fontSize: 12, color: '#c0392b', margin: '8px 0 0' }}>0〜{MAX_RATE_PERCENT} の数（小数第 2 位まで）を半角で入力してください。</p>}
            <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '12px 0 0' }}>
              現在: {data.rate_bp / 100}%（{data.updated_at ? `${formatJstDate(data.updated_at, true)} 更新` : '更新の記録なし'}
              {data.updated_by ? `・操作した管理者 ID: ${data.updated_by}` : ''}）
            </p>
          </section>

          {/* 変更履歴 */}
          <section style={panelStyle}>
            <h3 style={sectionTitleStyle}>変更履歴（最新 20 件）</h3>
            {data.history.length === 0 ? <p style={{ fontSize: 13, color: 'var(--c-muted)', margin: 0 }}>履歴はありません。</p> : (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
                      {['日時', '付与率', 'スイッチ', '操作した管理者 ID'].map((h) => <th key={h} style={{ padding: '8px 12px', fontWeight: 500, whiteSpace: 'nowrap' }}>{h}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {data.history.map((h, i) => (
                      <tr key={`${h.changed_at}-${i}`} style={{ borderBottom: '1px solid #f0f0f5' }}>
                        <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>{formatJstDate(h.changed_at, true)}</td>
                        <td style={{ padding: '8px 12px' }}>{h.rate_bp / 100}%</td>
                        <td style={{ padding: '8px 12px' }}>{h.enabled ? 'ON' : 'OFF'}</td>
                        <td style={{ padding: '8px 12px', wordBreak: 'break-all' }}>{h.changed_by ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
