import { useEffect, useRef, useState } from 'react'
import { api, ApiError, type FulfillmentDateResult } from '../../../lib/api/api'

/** 日付記録に必要な注文情報。 */
interface FulfillmentDateProps {
  /** 注文 ID */
  orderId: string
  /** イベント受け取りなら true */
  isEvent: boolean
  /** 注文状態（配達完了のみ記録可能） */
  status: string
}

/** 記録日時を日本時間で表示する。 @param value - ISO 形式の日時 @returns 表示文字列 */
function formatRecordedAt(value: string): string {
  return new Date(value).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/**
 * 管理者が確認した配達日・会場引渡日と、その訂正履歴を表示・記録する。
 * @param props - 注文 ID と受け取り方法
 * @returns 日付記録の欄
 */
export function FulfillmentDate({ orderId, isEvent, status }: FulfillmentDateProps) {
  /** 読み込んだ日付と履歴 */
  const [record, setRecord] = useState<FulfillmentDateResult | null>(null)
  /** 編集中の日付 */
  const [date, setDate] = useState('')
  /** 記録・訂正理由（任意） */
  const [reason, setReason] = useState('')
  /** 取得・保存中の状態 */
  const [loading, setLoading] = useState(true)
  // 保存中か
  const [saving, setSaving] = useState(false)
  /** 失敗と保存後のお知らせ */
  const [error, setError] = useState('')
  // 保存後のお知らせの文言
  const [notice, setNotice] = useState('')
  /** 結果不明の送信は同じ内容と識別子でしか再送しない */
  const [pending, setPending] = useState<{ date: string; expected_revision: number; operation_id: string; reason: string | null } | null>(null)
  /** 古い取得結果の破棄に使う */
  const sequence = useRef(0)
  /** 受け取り方法に合った日付の名前 */
  const label = isEvent ? '会場での引渡日' : '配送の配達日'

  /** 最新の記録と履歴を読み直す。 @returns 読み込みが終わる Promise */
  const reload = async () => {
    const seq = ++sequence.current
    setLoading(true)
    setError('')
    try {
      const result = await api.orders.getFulfillmentDate(orderId)
      if (sequence.current !== seq) return
      setRecord(result)
      setDate(result.current?.date ?? '')
    } catch {
      if (sequence.current !== seq) return
      setRecord(null)
      setError('日付の記録を読み込めませんでした。読み直してください。')
    } finally {
      if (sequence.current === seq) setLoading(false)
    }
  }
  useEffect(() => {
    void reload()
    return () => { sequence.current += 1 }
    // 注文を開き直したときに再取得する
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  /** 日付を記録し、応答不明時は同一操作 ID で再送できるようにする。 @returns 保存が終わる Promise */
  const save = async () => {
    if (!record || saving) return
    if (!pending && !date) { setError(`${label}を入力してください。`); return }
    // 1. 新規操作だけ識別子を作り、失敗時は同じ内容を保持する。
    let operation = pending
    if (!operation) {
      if (!globalThis.crypto?.randomUUID) { setError('このブラウザでは安全に記録できません。ブラウザを更新してください。'); return }
      operation = { date, expected_revision: record.current?.revision ?? 0, operation_id: crypto.randomUUID(), reason: reason.trim() || null }
      setPending(operation)
    }
    setSaving(true)
    setError('')
    setNotice('')
    try {
      // 2. 成功時はサーバーの値と履歴を表示する。
      await api.orders.saveFulfillmentDate(orderId, operation)
      setPending(null)
      setReason('')
      setNotice('日付を記録しました。')
      // 同じ操作の再送後に別の管理者が訂正している場合もあるため、現在値と履歴は取り直す。
      await reload()
    } catch (e) {
      // 3. 競合は保存されていないため、入力を保ち最新情報の確認を促す。それ以外は結果不明として同じ操作だけ再送する。
      if (e instanceof ApiError && e.status === 409) {
        setPending(null)
        setRecord(null)
        setError('記録が変更されたか、現在の注文状態では保存できません。読み直して確認してください。')
      } else if (e instanceof ApiError && [400, 422].includes(e.status)) {
        setPending(null)
        setError('日付を保存できませんでした。入力内容と注文状態を確認してください。')
      } else {
        setError('保存結果を確認できません。同じ内容で再試行してください。')
      }
    } finally { setSaving(false) }
  }

  return (
    <section style={{ marginBottom: 24, border: '1px solid #dddde8', padding: 16 }}>
      <h4 style={{ margin: '0 0 12px' }}>{label}の記録</h4>
      <p style={{ fontSize: 13 }}>管理者が実際の日付を確認して記録します。注文状態は変更されません。返金状況は確認されません。</p>
      {status !== 'delivered' && <p>注文の状態が配達完了のときに記録できます。</p>}
      {loading && <p role="status">読み込み中...</p>}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {!loading && !record && <button type="button" onClick={() => void reload()}>読み直す</button>}
      {record && <>
        <p>現在の{label}: {record.current?.date ?? '未登録'}</p>
        {record.current && <p>記録日時: {formatRecordedAt(record.current.recorded_at)} / 記録者: {record.current.recorded_by}</p>}
        <label htmlFor="fulfillment-date">{label}</label>{' '}
        <input id="fulfillment-date" type="date" value={date} disabled={saving || pending !== null} onChange={(e) => setDate(e.target.value)} />{' '}
        <label htmlFor="fulfillment-reason">記録・訂正の理由（任意、500文字まで）</label>{' '}
        <input id="fulfillment-reason" maxLength={500} value={reason} disabled={saving || pending !== null} onChange={(e) => setReason(e.target.value)} />{' '}
        <button type="button" disabled={saving || status !== 'delivered'} onClick={() => void save()}>{saving ? '保存中...' : pending ? '同じ内容で再試行' : '記録する'}</button>
        {pending && <p>保存結果が不明です。内容を変えずに再試行してください。</p>}
        {record.history.length > 0 && <div><p>記録・訂正履歴</p><ul>{record.history.map((item) => <li key={item.revision}>{item.date}（記録日時: {formatRecordedAt(item.recorded_at)} / 記録者: {item.recorded_by}{item.reason ? ` / 理由: ${item.reason}` : ''}）</li>)}</ul></div>}
      </>}
    </section>
  )
}
