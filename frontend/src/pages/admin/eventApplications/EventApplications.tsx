import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type EventApplication, type EventApplicationStatus } from '../../../lib/api/api'
import { formatDateRange, parseLocalDate, todayJst } from '../../../lib/localDate'
import { failMessage } from '../shared/errorMessage'
import EventApplicationModal from './EventApplicationModal'

/** 応募期限が「近い」とみなす日数（この日数以内かつ応募中なら目立たせる） */
const DEADLINE_SOON_DAYS = 7

/** 絞り込みの選択肢（null はすべて） */
const FILTERS: { value: EventApplicationStatus | null; label: string }[] = [
  { value: null, label: 'すべて' },
  { value: 'applied', label: '応募中' },
  { value: 'accepted', label: '出店' },
  { value: 'rejected', label: '落選' },
]

/** 状態バッジの表示（文言・文字色・背景色） */
const STATUS_BADGE: Record<EventApplicationStatus, { label: string; color: string; background: string }> = {
  applied: { label: '応募中', color: '#1e3272', background: '#e8ecf8' },
  accepted: { label: '出店', color: '#2d5a27', background: '#e6f2e3' },
  rejected: { label: '落選', color: '#8a8a8a', background: '#eeeeee' },
}

/** 行の操作ボタンの共通の見た目 */
const buttonStyle: React.CSSProperties = { padding: '8px 16px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 13, background: 'none', cursor: 'pointer', color: 'var(--c-body)' }

/**
 * 応募締切までの日数を返す
 * @param deadline - 応募締切（YYYY-MM-DD）
 * @returns 今日から締切までの日数（今日なら 0。過ぎていれば負）
 */
function daysUntil(deadline: string): number {
  return Math.round((parseLocalDate(deadline).getTime() - parseLocalDate(todayJst()).getTime()) / 86400000)
}

/**
 * 応募一覧の 1 行
 * @param props.app - 表示する応募
 * @param props.busy - いずれかの操作の処理中か（処理中はボタンを押せない）
 * @param props.onEdit - 編集ボタン
 * @param props.onDelete - 削除ボタン
 * @param props.onAccept - 出店ボタン（応募中のみ表示）
 * @param props.onReject - 落選ボタン（応募中のみ表示）
 * @param props.onReopen - 応募中に戻すボタン（落選のみ表示）
 * @returns 1 件分のカード
 */
function ApplicationRow({ app, busy, onEdit, onDelete, onAccept, onReject, onReopen }: {
  app: EventApplication
  busy: boolean
  onEdit: () => void
  onDelete: () => void
  onAccept: () => void
  onReject: () => void
  onReopen: () => void
}) {
  /** 状態バッジの表示 */
  const badge = STATUS_BADGE[app.status]
  /** 締切までの日数（締切なし・応募中以外は null） */
  const days = app.apply_deadline ? daysUntil(app.apply_deadline) : null
  /** 締切が近い応募中か（目立たせる） */
  const soon = app.status === 'applied' && days !== null && days >= 0 && days <= DEADLINE_SOON_DAYS
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', padding: '16px 20px', background: '#ffffff', border: '1px solid #dddde8', borderRadius: 4, gap: 10 }}>
      {/* 左: イベント名・状態・日時・会場・条件 */}
      <div style={{ flex: 1, minWidth: 200 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 500 }}>{app.name}</span>
          <span style={{ fontSize: 11, padding: '2px 8px', borderRadius: 4, color: badge.color, background: badge.background }}>{badge.label}</span>
        </div>
        <div style={{ fontSize: 13, color: 'var(--c-muted)', marginTop: 4 }}>
          {formatDateRange(app.start_date, app.end_date, 'ja')}{app.time ? ` ${app.time}` : ''}
        </div>
        <div style={{ fontSize: 13, color: 'var(--c-muted)', marginTop: 2 }}>
          {app.location}{app.address ? `（${app.address}）` : ''}
        </div>
        <div style={{ fontSize: 13, color: 'var(--c-body)', marginTop: 4, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
          <span>出店料: {app.booth_fee === null ? '未定' : `${app.booth_fee.toLocaleString()}円`}</span>
          <span>ブース: {app.booth_size || '未定'}</span>
        </div>
        <div style={{ fontSize: 13, marginTop: 4, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
          {/* 応募中で締切まで 7 日以内なら赤字の太字にして日数を添える */}
          <span style={soon ? { color: '#c0392b', fontWeight: 700 } : { color: 'var(--c-body)' }}>
            応募締切: {app.apply_deadline ?? '未定'}{soon ? `（あと${days}日）` : ''}
          </span>
          <span style={{ color: 'var(--c-body)' }}>結果発表: {app.result_date ?? '未定'}</span>
        </div>
        {/* 出店済みなら、作られたイベントの編集画面へのリンク */}
        {app.status === 'accepted' && app.event_id && (
          <Link to={`/admin/events/${app.event_id}/edit`} state={{ from: '/admin/event-applications' }} style={{ display: 'inline-block', marginTop: 6, fontSize: 13, color: '#1e3272' }}>
            イベントの編集画面を開く
          </Link>
        )}
      </div>
      {/* 右: 操作ボタン */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {app.status === 'applied' && (
          <>
            <button type="button" onClick={onAccept} disabled={busy} style={{ ...buttonStyle, color: '#2d5a27', borderColor: '#b8d0b2' }}>出店</button>
            <button type="button" onClick={onReject} disabled={busy} style={buttonStyle}>落選</button>
          </>
        )}
        {app.status === 'rejected' && (
          <button type="button" onClick={onReopen} disabled={busy} style={buttonStyle}>応募中に戻す</button>
        )}
        <button type="button" onClick={onEdit} disabled={busy} style={buttonStyle}>編集</button>
        <button type="button" onClick={onDelete} disabled={busy} style={{ ...buttonStyle, color: '#c0392b' }}>削除</button>
      </div>
    </div>
  )
}

/**
 * 応募一覧ページ（/admin/event-applications）。イベントへの出店応募を記録し、出店・落選を管理する
 * 「出店」にすると、イベント一覧に非公開のイベントが追加される（公開は編集画面で切り替える）
 * @returns 絞り込み・一覧・登録編集モーダル
 */
export default function EventApplications() {
  /** 読み込んだ応募（開始日の新しい順に並べて持つ） */
  const [apps, setApps] = useState<EventApplication[]>([])
  /** 読み込み中か */
  const [loading, setLoading] = useState(true)
  /** 状態の絞り込み（null はすべて） */
  const [filter, setFilter] = useState<EventApplicationStatus | null>(null)
  /** 操作の処理中か（二重実行を防ぐ） */
  const [busy, setBusy] = useState(false)
  /** 読み込み・操作の失敗の文言（空なら出さない） */
  const [error, setError] = useState('')
  /** 出店にしたあとの案内に使う、作られたイベントの ID（null なら案内を出さない） */
  const [acceptedEventId, setAcceptedEventId] = useState<string | null>(null)
  /** モーダルの状態（null は閉じている、{ app: null } は新規登録、{ app } は編集） */
  const [modal, setModal] = useState<{ app: EventApplication | null } | null>(null)

  /**
   * 応募を読み込み直す（開始日の新しい順に並べる）。失敗したら文言を出す
   * @returns 読み込みが終わる Promise
   */
  const load = () => api.eventApplications.list()
    .then((list) => setApps([...list].sort((a, b) => b.start_date.localeCompare(a.start_date))))
    .catch((e: unknown) => setError(failMessage('応募の読み込みに失敗しました', e)))
    .finally(() => setLoading(false))
  // 画面を開いたときに読み込む
  useEffect(() => { load() }, [])

  /**
   * 操作を 1 つ実行する共通処理（処理中の制御・失敗の表示・一覧の読み直し）
   * 1. 処理中なら何もしない 2. 実行する 3. 成功したら一覧を読み直す、失敗したら文言を出す 4. 処理中を戻す
   * @param action - 実行する API 呼び出し
   * @param failText - 失敗したときの先頭の文言
   * @returns 戻り値なし。
   */
  const run = async (action: () => Promise<void>, failText: string) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
      await load()
    } catch (e) {
      setError(failMessage(failText, e))
    } finally {
      setBusy(false)
    }
  }

  /**
   * 出店にする（確認のあと accept を呼び、成功したら案内とイベントへのリンクを出す）
   * @param app - 対象の応募
   * @returns 戻り値なし。
   */
  const accept = (app: EventApplication) => {
    if (!window.confirm(`「${app.name}」に出店しますか？イベント一覧に非公開で追加されます。`)) return
    setAcceptedEventId(null)
    return run(async () => {
      const res = await api.eventApplications.accept(app.id)
      setAcceptedEventId(res.event_id)
    }, '出店の登録に失敗しました')
  }

  /**
   * 落選にする
   * @param app - 対象の応募
   * @returns 戻り値なし。
   */
  const reject = (app: EventApplication) => {
    setAcceptedEventId(null)
    return run(async () => { await api.eventApplications.reject(app.id) }, '落選の登録に失敗しました')
  }

  /**
   * 落選を応募中に戻す
   * @param app - 対象の応募
   * @returns 戻り値なし。
   */
  const reopen = (app: EventApplication) => {
    setAcceptedEventId(null)
    return run(async () => { await api.eventApplications.reopen(app.id) }, '応募中に戻せませんでした')
  }

  /**
   * 確認のあと削除する（出店済みの応募を消しても、作られたイベントは残る）
   * @param app - 対象の応募
   * @returns 戻り値なし。
   */
  const remove = (app: EventApplication) => {
    const note = app.status === 'accepted' ? '\n（作られたイベントは消えません）' : ''
    if (!window.confirm(`「${app.name}」の応募を削除しますか？${note}`)) return
    setAcceptedEventId(null)
    return run(async () => { await api.eventApplications.delete(app.id) }, '削除に失敗しました')
  }

  /** 絞り込み後の一覧 */
  const shown = filter ? apps.filter((a) => a.status === filter) : apps

  return (
    <div>
      {/* 見出しと登録ボタン */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
        <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: 0 }}>応募一覧</h2>
        <button type="button" onClick={() => setModal({ app: null })} style={{ padding: '10px 24px', background: 'var(--c-ink)', color: '#fff', border: 'none', borderRadius: 4, fontSize: 14, cursor: 'pointer' }}>
          + 応募を登録
        </button>
      </div>

      {/* 状態の絞り込み */}
      <div role="group" aria-label="状態で絞り込み" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {FILTERS.map((f) => (
          <button
            key={f.label}
            type="button"
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
            style={{ ...buttonStyle, background: filter === f.value ? 'var(--c-ink)' : 'none', color: filter === f.value ? '#fff' : 'var(--c-body)' }}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* 失敗の文言 */}
      {error && (
        <p role="alert" style={{ color: '#c0392b', fontSize: 13, margin: '0 0 16px', padding: '8px 14px', background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0' }}>{error}</p>
      )}

      {/* 出店にしたあとの案内（作られたイベントへのリンク付き） */}
      {acceptedEventId && (
        <p role="status" style={{ color: '#2d5a27', fontSize: 13, margin: '0 0 16px', padding: '8px 14px', background: '#f0f6ee', borderRadius: 4, border: '1px solid #b8d0b2' }}>
          イベント一覧に追加しました（非公開です。公開は編集画面で切り替えます）{' '}
          <Link to={`/admin/events/${acceptedEventId}/edit`} state={{ from: '/admin/event-applications' }} style={{ color: '#1e3272' }}>イベントの編集画面を開く</Link>
        </p>
      )}

      {/* 一覧 */}
      {loading ? <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p> : shown.length === 0 ? (
        <p style={{ color: '#bbb', fontSize: 13 }}>応募はありません</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {shown.map((app) => (
            <ApplicationRow
              key={app.id}
              app={app}
              busy={busy}
              onEdit={() => setModal({ app })}
              onDelete={() => remove(app)}
              onAccept={() => accept(app)}
              onReject={() => reject(app)}
              onReopen={() => reopen(app)}
            />
          ))}
        </div>
      )}

      {/* 登録・編集のモーダル（閉じるたびに作り直すので、入力は残らない） */}
      {modal && (
        <EventApplicationModal
          application={modal.app}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); load() }}
        />
      )}
    </div>
  )
}
