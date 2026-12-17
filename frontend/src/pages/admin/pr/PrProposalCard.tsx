import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type PrProposal } from '../../../lib/api/api'
import { formatJstDate } from '../../../lib/localDate'
import { useUnsavedChanges } from '../layout/UnsavedChanges'
import { failMessage } from '../shared/errorMessage'
import {
  BRAND_LABELS, CHANNEL_LABELS, CHANNEL_LIMITS, REJECT_REASONS, STATUS_LABELS,
  copyTextOf, countText, hashtagsToInput, parseHashtags,
} from './prText'

/** エラーの帯の見た目（赤い帯） */
const errorBoxStyle: React.CSSProperties = {
  color: '#c0392b', fontSize: 13, margin: '10px 0 0', padding: '8px 14px',
  background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0',
}

/** 操作ボタンの見た目（白地に細い枠） */
const buttonStyle: React.CSSProperties = {
  padding: '7px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit',
}

/** 主な操作ボタンの見た目（濃い色の地） */
const primaryButtonStyle: React.CSSProperties = { ...buttonStyle, background: 'var(--c-ink)', color: '#fff', border: '1px solid var(--c-ink)' }

/** 状態ごとのバッジの色（背景・文字） */
const STATUS_COLORS: Record<PrProposal['status'], [string, string]> = {
  proposed: ['#e8f0fb', '#1f4e8c'],
  adopted: ['#d4edda', '#155724'],
  rejected: ['#f0f0f5', '#666'],
  drafted: ['#fff3cd', '#7a5b00'],
}

/** PrProposalCard が受け取る値 */
interface PrProposalCardProps {
  /** 表示する提案 */
  proposal: PrProposal
  /** 提案が更新されたとき（編集・採用・却下・記事化）に、更新後の行を親へ渡す */
  onUpdated: (next: PrProposal) => void
}

/**
 * 提案 1 件のカード。内容の表示と、コピー・編集・採用・却下・記事の下書き化の操作を持つ
 * @param props - 提案と更新時のコールバック
 * @returns カードの表示
 */
export default function PrProposalCard({ proposal, onUpdated }: PrProposalCardProps) {
  /** 編集中か */
  const [editing, setEditing] = useState(false)
  /** 編集中の題 */
  const [title, setTitle] = useState('')
  /** 編集中の本文 */
  const [body, setBody] = useState('')
  /** 編集中のハッシュタグの入力欄の文字列（# 付き・空白区切り） */
  const [tagsInput, setTagsInput] = useState('')
  /** 却下の理由を選んでいる途中か */
  const [rejecting, setRejecting] = useState(false)
  /** 却下の理由の選択（空は理由なし） */
  const [rejectReason, setRejectReason] = useState('')
  /** いずれかの操作を処理中か（二重押し防止） */
  const [busy, setBusy] = useState(false)
  /** 操作の失敗の文言 */
  const [error, setError] = useState('')
  /** 操作の成功の文言（コピーしたなど） */
  const [notice, setNotice] = useState('')

  /** 記事の提案か */
  const isArticle = proposal.channel === 'article'
  /** チャンネルの上限 */
  const limit = CHANNEL_LIMITS[proposal.channel]
  /** 編集中のハッシュタグの配列 */
  const editTags = parseHashtags(tagsInput)
  /** 編集中の本文の文字数（X は重み付き。SNS はハッシュタグ込み） */
  const editCount = countText(proposal.channel, body, editTags)
  /** 編集中の題の文字数 */
  const titleCount = [...title].length
  /** 編集内容が、編集を始めたときから変わっているか */
  const isDirty = editing && (
    title !== proposal.title || body !== proposal.body || editTags.join('\n') !== proposal.hashtags.join('\n')
  )
  // 編集内容があるまま離れようとしたとき、既存の確認を出す
  useUnsavedChanges(isDirty)

  /** 編集内容が上限を超えている理由（超えていなければ空） */
  let overMessage = ''
  if (titleCount > limit.title) overMessage = `題が長すぎます（${limit.title} 字まで）`
  else if (editCount > limit.body) overMessage = `本文が長すぎます（${limit.body}${proposal.channel === 'x' ? '（日本語は 1 字を 2 と数えます）' : ' 字'}まで）`
  else if (editTags.length > limit.tags) overMessage = `ハッシュタグは ${limit.tags} 個までです`
  else if (title.trim() === '' || body.trim() === '') overMessage = '題と本文を入れてください'

  /**
   * 操作を 1 つ実行する共通の流れ（処理中の表示・失敗の文言）
   * 1. 失敗・成功の文言を消し、処理中にする
   * 2. 操作を実行する
   * 3. 失敗したら文言を出す
   * 4. 処理中を解く
   * @param failPrefix - 失敗したときの文言の頭（例: '採用に失敗しました'）
   * @param action - 実行する操作（戻り値は使わない。失敗は例外で投げる）
   * @returns 戻り値なし
   */
  const run = async (failPrefix: string, action: () => Promise<void>) => {
    // 1. 前の文言を消して処理中にする
    setError('')
    setNotice('')
    setBusy(true)
    try {
      // 2. 渡された操作を実行する
      await action()
    } catch (e) {
      // 3. 失敗の文言を出す
      setError(failMessage(failPrefix, e))
    } finally {
      // 4. 成否にかかわらず処理中を解く
      setBusy(false)
    }
  }

  /**
   * 本文とハッシュタグをクリップボードに入れる
   * @returns 戻り値なし
   */
  const handleCopy = async () => {
    setError('')
    setNotice('')
    try {
      await navigator.clipboard.writeText(copyTextOf(proposal))
      setNotice('コピーしました')
    } catch {
      setError('コピーできませんでした。本文を選んでコピーしてください')
    }
  }

  /**
   * 編集を始める（今の内容を入力欄に入れる）
   * @returns 戻り値なし
   */
  const startEdit = () => {
    setTitle(proposal.title)
    setBody(proposal.body)
    setTagsInput(hashtagsToInput(proposal.hashtags))
    setError('')
    setNotice('')
    setRejecting(false)
    setEditing(true)
  }

  /**
   * 編集を取りやめる（変更があれば確認する）
   * @returns 戻り値なし
   */
  const cancelEdit = () => {
    if (isDirty && !confirm('保存していない変更があります。破棄して閉じますか？')) return
    setEditing(false)
    setError('')
  }

  /**
   * 編集内容を保存する。変えた項目だけを送る
   * @returns 戻り値なし
   */
  const saveEdit = () => run('保存に失敗しました', async () => {
    /** 変えた項目だけの送信内容 */
    const patch: { title?: string; body?: string; hashtags?: string[] } = {}
    if (title !== proposal.title) patch.title = title
    if (body !== proposal.body) patch.body = body
    if (editTags.join('\n') !== proposal.hashtags.join('\n')) patch.hashtags = editTags
    if (Object.keys(patch).length === 0) { setEditing(false); return }
    onUpdated(await api.pr.editProposal(proposal.id, patch))
    setEditing(false)
  })

  /**
   * 採用（投稿した）にする
   * @returns 戻り値なし
   */
  const handleAdopt = () => run('採用に失敗しました', async () => {
    onUpdated(await api.pr.adoptProposal(proposal.id))
  })

  /**
   * 選んだ理由で却下する
   * @returns 戻り値なし
   */
  const handleReject = () => run('却下に失敗しました', async () => {
    onUpdated(await api.pr.rejectProposal(proposal.id, rejectReason || undefined))
    setRejecting(false)
    setRejectReason('')
  })

  /**
   * 記事の下書きを作る（作成済みなら同じ記事を指す）
   * @returns 戻り値なし
   */
  const handleMakeArticle = () => run('記事の下書き化に失敗しました', async () => {
    /** 下書きの記事 ID と、今回作ったか */
    const result = await api.pr.makeArticle(proposal.id)
    onUpdated({ ...proposal, article_id: result.article_id, status: 'drafted' })
    setNotice(result.created ? '記事管理に下書きを作りました' : 'すでに下書きを作成済みです')
  })

  /** 状態バッジの色 */
  const [badgeBg, badgeFg] = STATUS_COLORS[proposal.status]
  /** 編集できる状態か（記事の下書きにした案は編集できない） */
  const canEdit = proposal.status !== 'drafted'

  return (
    <article style={{ border: '1px solid #dddde8', background: '#fff', padding: 16, marginBottom: 16, borderRadius: 4 }}>
      {/* 見出し行: ブランド・チャンネル・状態・編集した印・作成日 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12, marginBottom: 10 }}>
        <span style={{ padding: '2px 8px', background: '#f0f0f5', color: 'var(--c-body)' }}>{BRAND_LABELS[proposal.brand]}</span>
        <span style={{ padding: '2px 8px', background: '#f0f0f5', color: 'var(--c-body)' }}>{CHANNEL_LABELS[proposal.channel]}</span>
        <span style={{ padding: '2px 8px', background: badgeBg, color: badgeFg }}>{STATUS_LABELS[proposal.status]}</span>
        {proposal.edited && <span style={{ padding: '2px 8px', border: '1px solid #dddde8', color: 'var(--c-muted)' }}>編集した</span>}
        <span style={{ color: 'var(--c-muted)', marginLeft: 'auto' }}>作成日 {formatJstDate(proposal.created_at, true)}</span>
      </div>

      {editing ? (
        /* 編集フォーム: 題・本文・ハッシュタグと文字数 */
        <div>
          <label style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 4 }}>題（{titleCount} / {limit.title}）</label>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={{ width: '100%', boxSizing: 'border-box', padding: 8, border: '1px solid #dddde8', fontFamily: 'inherit', fontSize: 14, marginBottom: 12 }}
          />
          <label style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 4 }}>
            本文（{editCount} / {limit.body}{proposal.channel === 'x' ? '。ハッシュタグ込み・日本語は 1 字を 2 と数えます' : proposal.channel === 'article' ? '' : '。ハッシュタグ込み'}）
          </label>
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={isArticle ? 14 : 8}
            style={{ width: '100%', boxSizing: 'border-box', padding: 8, border: '1px solid #dddde8', fontFamily: 'inherit', fontSize: 14, lineHeight: 1.7, marginBottom: 12 }}
          />
          <label style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 4 }}>ハッシュタグ（{editTags.length} / {limit.tags} 個。空白で区切ります）</label>
          <input
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
            style={{ width: '100%', boxSizing: 'border-box', padding: 8, border: '1px solid #dddde8', fontFamily: 'inherit', fontSize: 14, marginBottom: 8 }}
          />
          {overMessage && <p role="alert" style={{ color: '#c0392b', fontSize: 13, margin: '0 0 8px' }}>{overMessage}</p>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button onClick={saveEdit} disabled={busy || overMessage !== ''} style={{ ...primaryButtonStyle, opacity: busy || overMessage ? 0.5 : 1 }}>
              {busy ? '保存中...' : '保存'}
            </button>
            <button onClick={cancelEdit} disabled={busy} style={buttonStyle}>キャンセル</button>
          </div>
        </div>
      ) : (
        /* 通常表示: 題・本文（折りたたまない）・ハッシュタグ・根拠・画像案 */
        <div>
          <h3 style={{ fontSize: 16, fontWeight: 500, margin: '0 0 8px', color: 'var(--c-ink)' }}>{proposal.title}</h3>
          <p style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: 14, lineHeight: 1.8, color: 'var(--c-body)', margin: '0 0 8px' }}>{proposal.body}</p>
          {proposal.hashtags.length > 0 && (
            <p style={{ fontSize: 13, color: 'var(--c-blue)', margin: '0 0 8px', wordBreak: 'break-word' }}>{hashtagsToInput(proposal.hashtags)}</p>
          )}
          {proposal.rationale && <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '0 0 4px' }}>根拠: {proposal.rationale}</p>}
          {proposal.image_idea && <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '0 0 4px' }}>画像の案: {proposal.image_idea}</p>}
          {proposal.status === 'rejected' && proposal.reject_reason && (
            <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '0 0 4px' }}>却下の理由: {proposal.reject_reason}</p>
          )}
        </div>
      )}

      {/* 操作ボタン（編集中は出さない） */}
      {!editing && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          <button onClick={handleCopy} disabled={busy} style={buttonStyle}>本文をコピー</button>
          {canEdit && proposal.status !== 'rejected' && <button onClick={startEdit} disabled={busy} style={buttonStyle}>編集</button>}
          {proposal.status === 'proposed' && (
            <button onClick={handleAdopt} disabled={busy} style={primaryButtonStyle}>採用（投稿した）</button>
          )}
          {(proposal.status === 'proposed' || proposal.status === 'adopted') && (
            <button onClick={() => { setRejecting((v) => !v); setError('') }} disabled={busy} style={{ ...buttonStyle, color: '#c0392b', borderColor: '#f8d7da' }}>却下</button>
          )}
          {isArticle && proposal.status !== 'rejected' && !proposal.article_id && (
            <button onClick={handleMakeArticle} disabled={busy} style={buttonStyle}>記事の下書きにする</button>
          )}
        </div>
      )}
      {!editing && proposal.status === 'proposed' && (
        <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '8px 0 0' }}>
          「採用」は、SNS に投稿し終えたときに押します。この画面から自動で投稿されることはありません。
        </p>
      )}

      {/* 却下の理由の選択 */}
      {rejecting && !editing && (
        <div style={{ marginTop: 12, padding: 12, background: '#f8f8fb', border: '1px solid #dddde8' }}>
          <label style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>却下の理由（選ばなくても構いません）</label>
          <select
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            style={{ padding: 8, border: '1px solid #dddde8', fontFamily: 'inherit', fontSize: 14, marginRight: 8, maxWidth: '100%' }}
          >
            <option value="">理由なし</option>
            {REJECT_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <button onClick={handleReject} disabled={busy} style={{ ...buttonStyle, color: '#c0392b', borderColor: '#f8d7da' }}>
            {busy ? '処理中...' : '却下する'}
          </button>
        </div>
      )}

      {/* 記事の下書きができたあとの案内 */}
      {isArticle && proposal.article_id && (
        <p style={{ fontSize: 13, margin: '12px 0 0', color: 'var(--c-body)' }}>
          記事の下書きを作りました（非公開）。公開は記事管理から行います。{' '}
          <Link to="/admin/articles" state={{ from: '/admin/pr' }} style={{ color: 'var(--c-blue)' }}>記事管理で開く</Link>
        </p>
      )}

      {notice && <p role="status" style={{ fontSize: 13, color: 'var(--c-green)', margin: '10px 0 0' }}>{notice}</p>}
      {error && <p role="alert" style={errorBoxStyle}>{error}</p>}
    </article>
  )
}
