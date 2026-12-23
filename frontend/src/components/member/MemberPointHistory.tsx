import { useEffect, useState } from 'react'
import { api, type MemberPointHistoryItem } from '../../lib/api/api'
import { useT } from '../../lib/lang/lang'
import { formatPointsDate, formatPointsDelta, formatPoints, pointKindLabel } from '../../lib/points/pointsLabels'
import './member.css'

/** MemberPointHistory に親から渡す値 */
interface MemberPointHistoryProps {
  /** 履歴を読む会員のユーザー ID（会員が変わったら読み直す。別の会員の応答は捨てる） */
  userId: string
  /** 履歴を読むときのアクセストークン */
  accessToken: string
}

/**
 * マイページのポイント履歴。20 件ずつ「もっと見る」で追加する。
 * 種類は会員向けの言葉にする（理由・操作した管理者は API が返さない）
 * 1. 会員が変わったら 1 ページ目を読み直す（古い応答は捨てる）
 * 2. 「もっと見る」で次のページを読み、末尾に足す
 * @param props 会員のユーザー ID とアクセストークン
 * @returns ポイント履歴の表示
 */
export default function MemberPointHistory({ userId, accessToken }: MemberPointHistoryProps) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 読み込んだ履歴（新しい順に連結）。userId でどの会員のものかを持つ
  const [state, setState] = useState<{ userId: string; items: MemberPointHistoryItem[]; page: number; hasMore: boolean } | null>(null)
  // 読み込みに失敗したか
  const [error, setError] = useState(false)
  // 追加の読み込み中か
  const [loadingMore, setLoadingMore] = useState(false)
  // 1 ページ目を読み直すためのトークンの控え（トークンの更新のたびに読み直さないよう、効果の中ではこの値から読む）
  const [initialToken] = useState(accessToken)

  // 1. 会員が変わったら 1 ページ目を読む
  useEffect(() => {
    let cancelled = false
    setState(null)
    setError(false)
    api.members.pointHistory(1, initialToken)
      .then((r) => { if (!cancelled) setState({ userId, items: r.items, page: r.page, hasMore: r.has_more }) })
      .catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [userId, initialToken])

  /**
   * 次のページを読んで末尾に足す
   * @returns なし
   */
  const loadMore = async () => {
    if (!state || loadingMore) return
    setLoadingMore(true)
    setError(false)
    try {
      // 2. 次のページ（今のトークンで送る）
      const r = await api.members.pointHistory(state.page + 1, accessToken)
      setState((cur) => (cur && cur.userId === userId ? { userId, items: [...cur.items, ...r.items], page: r.page, hasMore: r.has_more } : cur))
    } catch {
      setError(true)
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    // 履歴の入れ物（見た目は member.css の .member-history）
    <div className="member-history">
      <h3>{t('ポイント履歴', 'Points history')}</h3>
      {!state && !error && <p role="status" className="member-history-msg">{t('読み込み中...', 'Loading...')}</p>}
      {error && <p role="alert" className="member-history-msg" style={{ color: '#a8332a' }}>{t('ポイント履歴を読み込めませんでした。', 'Could not load the points history.')}</p>}
      {state && state.items.length === 0 && <p className="member-history-msg">{t('まだ履歴はありません。', 'No history yet.')}</p>}
      {state && state.items.length > 0 && (
        // 履歴の表（日付・種類・増減・増減後の残高）。細い罫線の一覧
        <div style={{ overflowX: 'auto' }}>
          <table>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th style={{ textAlign: 'left', whiteSpace: 'nowrap' }}>{t('日付', 'Date')}</th>
                <th style={{ textAlign: 'left' }}>{t('内容', 'Type')}</th>
                <th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{t('増減', 'Change')}</th>
                <th style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{t('残高', 'Balance')}</th>
              </tr>
            </thead>
            <tbody>
              {state.items.map((it, i) => (
                <tr key={`${it.created_at}-${i}`}>
                  <td style={{ whiteSpace: 'nowrap' }}>{formatPointsDate(it.created_at)}</td>
                  <td>{pointKindLabel(it.kind, t)}</td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{formatPointsDelta(it.delta)}</td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>{formatPoints(it.balance_after)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {/* 次のページがあるときだけ「もっと見る」 */}
      {state?.hasMore && (
        <p style={{ textAlign: 'center', margin: '20px 0 0' }}>
          <button type="button" disabled={loadingMore} className="member-btn-sub" onClick={() => { void loadMore() }}>
            {loadingMore ? t('読み込み中...', 'Loading...') : t('もっと見る', 'Show more')}
          </button>
        </p>
      )}
    </div>
  )
}
