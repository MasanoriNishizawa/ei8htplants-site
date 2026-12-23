import { useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { api, type AdminMemberList } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { formatJstDate } from '../../../lib/localDate'
import { errorBoxStyle, compactControlStyle } from '../shared/adminStyles'
import PointSettingsPanel from './PointSettingsPanel'

/** 表の見出しのセル（注文管理の表と同じ見た目） */
const thStyle: React.CSSProperties = { padding: '10px 14px', fontWeight: 500, color: 'var(--c-body)', whiteSpace: 'nowrap' }
/** 表の中身のセル */
const tdStyle: React.CSSProperties = { padding: '10px 14px' }
/** 小さめの白いボタン（注文管理の「詳細」ボタンと同じ見た目） */
const smallButtonStyle: React.CSSProperties = { padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', color: 'var(--c-ink)' }

/** 一覧の検索条件（画面の履歴の state に置く。URL には入れない） */
interface MemberListState {
  /** 検索語 */
  q?: string
  /** ページ番号 */
  page?: number
}

/**
 * 画面の履歴の state から検索条件を読む
 * @param state - location.state
 * @returns 検索語とページ番号（無ければ空と 1）
 */
function listStateOf(state: unknown): { q: string; page: number } {
  /** 読む値 */
  const s = (state ?? {}) as MemberListState
  /** ページ番号（1 以上の整数でなければ 1） */
  const page = typeof s.page === 'number' && Number.isInteger(s.page) && s.page >= 1 ? s.page : 1
  return { q: typeof s.q === 'string' ? s.q : '', page }
}

/**
 * 管理画面の会員一覧（/admin/members）。メール・氏名・フリガナで検索し、20 件ずつページ送りする。
 * 検索語はアクセスログに残さないよう POST /admin/members/search の本文で送る。画面の URL にも入れず（再読み込みでサーバーのログに残るため）、
 * 画面の履歴の state に置く（会員詳細からブラウザの戻る・「一覧へ戻る」で、同じ検索結果に戻れる）。
 * 上部に「ポイントの設定と概要」の折りたたみの欄を置く（既定は閉じる。開いたときだけ読み込む。?points=open で開いた状態になる）。
 * 一覧の上に「退会の削除待ち N 件」と再試行のボタンを小さく出す（0 件なら出さない）
 * @returns 会員一覧の画面
 */
export default function AdminMembers() {
  // 検索語とページ番号（画面の履歴の state。会員詳細から戻ったときに同じ一覧を出すため）
  const location = useLocation()
  // 検索・ページ送りで履歴に条件を積むため
  const navigate = useNavigate()
  /** 検索中の語と表示するページ番号 */
  const { q, page } = listStateOf(location.state)
  // 検索欄の入力値（「検索」を押すまで一覧は変えない）
  const [input, setInput] = useState(q)
  // 一覧（読み込み中は null）
  const [data, setData] = useState<AdminMemberList | null>(null)
  // 一覧の読み込みの失敗の文言
  const [pageError, setPageError] = useState('')
  // 退会の削除待ちの件数（読めなければ null。0 件なら表示しない）
  const [pending, setPending] = useState<number | null>(null)
  // 再試行の送信中か・結果の文言
  const [retrying, setRetrying] = useState(false)
  // 再試行の結果の文言
  const [retryMsg, setRetryMsg] = useState('')

  // 「ポイントの設定と概要」の欄が開いているか（既定は閉じる。昔の /admin/points からは ?points=open で開いた状態で来る）
  const [pointsOpen, setPointsOpen] = useState(() => new URLSearchParams(location.search).get('points') === 'open')

  // ブラウザの戻る・進むで検索条件が変わったら、検索欄の入力値もそろえる
  useEffect(() => { setInput(q) }, [q])

  // 検索語・ページが変わるたびに一覧を読み込む（古い応答は捨てる）
  useEffect(() => {
    let cancelled = false
    setData(null)
    setPageError('')
    api.adminMembers.search({ q, page })
      .then((r) => { if (!cancelled) setData(r) })
      .catch((e: unknown) => { if (!cancelled) setPageError(failMessage('会員の読み込みに失敗しました', e)) })
    return () => { cancelled = true }
  }, [q, page])

  // 画面を開いたときに、退会の削除待ちの件数を読む（失敗しても一覧は使えるので、件数を出さないだけ）
  useEffect(() => {
    let cancelled = false
    api.adminMembers.pendingDeletions()
      .then((r) => { if (!cancelled) setPending(r.pending) })
      .catch(() => { if (!cancelled) setPending(null) })
    return () => { cancelled = true }
  }, [])

  /**
   * 検索する（1 ページ目から）
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault()
    /** 前後の空白を除いた検索語 */
    const next = input.trim()
    navigate('/admin/members', { state: { q: next, page: 1 } satisfies MemberListState })
  }

  /**
   * ページを移る
   * @param next - 移る先のページ番号
   * @returns なし
   */
  const goPage = (next: number) => {
    navigate('/admin/members', { state: { q, page: next } satisfies MemberListState })
  }

  /**
   * 退会の削除（Supabase Auth のユーザー削除）を再試行する
   * 1. 送信中にする
   * 2. 結果の件数を出し、残りの件数を更新する（数えられなければ読み直す）
   * 3. 失敗したら文言を出す
   * @returns なし
   */
  const retry = async () => {
    // 1. 送信中
    setRetrying(true)
    setRetryMsg('')
    try {
      // 2. 結果
      const r = await api.adminMembers.retryDeletions()
      setRetryMsg(`再試行しました（済み ${r.done} 件・失敗 ${r.failed} 件${r.skipped ? `・管理者のため飛ばした ${r.skipped} 件` : ''}）`)
      if (r.remaining !== null) setPending(r.remaining)
      else setPending((await api.adminMembers.pendingDeletions()).pending)
    } catch (e) {
      // 3. 失敗
      setRetryMsg(failMessage('再試行に失敗しました', e))
    } finally {
      setRetrying(false)
    }
  }

  /** 全ページ数（読み込み前は 1） */
  const pageCount = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1

  return (
    <div>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: '0 0 24px' }}>会員</h2>

      {/* ポイントの設定と概要（見出しのクリックで開閉。閉じている間は中身を描画しないので、開くまで API を呼ばない） */}
      <section style={{ border: '1px solid #dddde8', background: '#fafaff', margin: '0 0 20px' }}>
        {/* 開閉の見出し（ボタン全体が押せる。aria-expanded で開閉の状態を伝える） */}
        <button
          type="button"
          aria-expanded={pointsOpen}
          aria-controls="points-panel"
          onClick={() => setPointsOpen((v) => !v)}
          style={{ width: '100%', textAlign: 'left', padding: '12px 18px', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 14, fontWeight: 500, color: 'var(--c-ink)', display: 'flex', justifyContent: 'space-between' }}
        >
          <span>ポイントの設定と概要</span>
          <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--c-muted)' }}>{pointsOpen ? '閉じる' : '開く'}</span>
        </button>
        {/* 開いているときだけ中身を出す（開いた瞬間に設定と概要を読み込む） */}
        {pointsOpen && (
          <div id="points-panel" style={{ padding: '4px 18px 0' }}>
            <PointSettingsPanel />
          </div>
        )}
      </section>

      {/* 退会の削除待ち（0 件・読めないときは出さない）。小さな注意の帯と再試行のボタン */}
      {pending !== null && pending > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 13, color: '#856404', background: '#fff8e1', border: '1px solid #f0c040', padding: '8px 14px', margin: '0 0 16px' }}>
          <span>退会の削除待ち {pending} 件</span>
          <button type="button" onClick={() => { void retry() }} disabled={retrying} style={smallButtonStyle}>
            {retrying ? '再試行中...' : '再試行'}
          </button>
        </div>
      )}
      {/* 再試行の結果（件数が 0 件になって帯が消えても読めるよう、帯の外に出す） */}
      {retryMsg && <p role="status" style={{ fontSize: 13, color: 'var(--c-body)', margin: '0 0 16px' }}>{retryMsg}</p>}

      {/* 検索（メール・氏名・フリガナの部分一致） */}
      <form onSubmit={submitSearch} style={{ display: 'flex', gap: 8, margin: '0 0 20px', flexWrap: 'wrap' }}>
        <input
          type="search"
          aria-label="会員の検索（メール・氏名・フリガナ）"
          placeholder="メール・氏名・フリガナ"
          maxLength={100}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          style={{ ...compactControlStyle, cursor: 'text', minWidth: 240, flex: '1 1 240px', maxWidth: 420 }}
        />
        <button type="submit" style={smallButtonStyle}>検索</button>
      </form>

      {pageError && <p role="alert" style={errorBoxStyle}>{pageError}</p>}
      {!data && !pageError && <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>}

      {data && (
        <div style={{ overflowX: 'auto' }}>
          {/* 会員の表（注文管理の表と同じ見た目） */}
          {/* スマホではカード状に縦に並べる（index.css の .admin-card-table） */}
          <table className="admin-card-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
                {['お名前', 'メール', '登録日', '注文数', '最終購入日', '操作'].map((h) => <th key={h} style={thStyle}>{h}</th>)}
              </tr>
            </thead>
            <tbody>
              {data.items.map((m) => (
                <tr key={m.user_id} style={{ borderBottom: '1px solid #f0f0f5' }}>
                  <td data-label="お名前" style={tdStyle}>
                    {m.name ?? <span style={{ color: 'var(--c-muted)' }}>未入力</span>}
                    {m.name_kana && <span style={{ display: 'block', fontSize: 11, color: 'var(--c-muted)' }}>{m.name_kana}</span>}
                  </td>
                  <td data-label="メール" style={{ ...tdStyle, wordBreak: 'break-all' }}>{m.email ?? ''}</td>
                  <td data-label="登録日" style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--c-muted)' }}>{m.created_at ? formatJstDate(m.created_at, true) : ''}</td>
                  <td data-label="注文数" style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{m.order_count ?? 0}</td>
                  <td data-label="最終購入日" style={{ ...tdStyle, whiteSpace: 'nowrap', color: 'var(--c-muted)' }}>{m.last_order_at ? formatJstDate(m.last_order_at, true) : ''}</td>
                  <td data-label="" style={tdStyle}>
                    {/* 会員詳細へ（戻り先と、戻ったときの検索条件を渡す） */}
                    <Link to={`/admin/members/${encodeURIComponent(m.user_id)}`} state={{ from: '/admin/members', listState: { q, page } }} style={{ ...smallButtonStyle, display: 'inline-block', textDecoration: 'none' }}>詳細</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.items.length === 0 && (
            <p style={{ textAlign: 'center', padding: '40px 0', color: 'var(--c-muted)' }}>{q ? '検索に当てはまる会員はいません。' : '会員はいません。'}</p>
          )}
          {/* 件数とページ送り */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'flex-end', margin: '16px 0 0', fontSize: 13, color: 'var(--c-body)' }}>
            <span>{data.total} 件</span>
            {pageCount > 1 && <>
              <button type="button" onClick={() => goPage(page - 1)} disabled={page <= 1} style={smallButtonStyle}>前へ</button>
              <span>{page} / {pageCount}</span>
              <button type="button" onClick={() => goPage(page + 1)} disabled={page >= pageCount} style={smallButtonStyle}>次へ</button>
            </>}
          </div>
        </div>
      )}
    </div>
  )
}
