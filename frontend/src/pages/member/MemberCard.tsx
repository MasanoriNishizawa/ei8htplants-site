import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import QRCode from 'qrcode'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { api } from '../../lib/api/api'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberPanelStyle, memberSecondaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 会員証の QR を作り直す間隔（4 分。トークンの有効期限 5 分より前に新しくする） */
const CARD_REFRESH_MS = 4 * 60 * 1000
/** タブに戻ったとき、有効期限まで残りがこれより短ければすぐ作り直す（1 分） */
const CARD_MIN_REMAINING_MS = 60 * 1000
/** QR の画像の大きさ（ピクセル） */
const QR_SIZE = 240

/** 表示中の会員証（QR の画像と有効期限） */
interface ShownCard {
  /** QR に入れたトークン（どの発行の結果かを見分けるためだけに使う。画面には出さない） */
  token: string
  /** QR の画像（data: URL。ブラウザの中で作る。外部の QR サービスは使わない） */
  dataUrl: string
  /** 発行した時刻（ミリ秒） */
  issuedAt: number
  /** 有効期限（ミリ秒） */
  expiresAt: number
}

/** 画面の状態（loading: 発行中 / shown: 表示中 / expired: 期限切れ / error: 発行の失敗 / withdrawn: 退会済み） */
type CardStage = 'loading' | 'shown' | 'expired' | 'error' | 'withdrawn'

/**
 * 会員証の画面（/member/card）。会員証の QR を、この画面を表示している間だけ発行して出す。
 * - QR の中身はサーバーが発行した一時トークン（乱数）だけ。会員 ID・メール・名前は入れない
 * - 4 分ごとに作り直す（有効期限は 5 分）。タブが隠れている間は作り直さない。戻ったら期限を見て、近ければすぐ作り直す
 * - 作り直しが失敗しても、表示中の QR は有効期限が来たら必ず隠す（期限切れのタイマーを、作り直しの前に仕掛け直す）
 * - 開発時の StrictMode で効果が 2 回動いても、発行が二重にならないよう、発行中の印（ref）で 1 回にする
 * - 退会済み（403 member_withdrawn）なら作り直しを止め、退会済みの案内を出す
 * @returns 会員証の画面
 */
export default function MemberCard() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 会員情報（名前を QR の上に出す。QR の中身には入れない）
  const { profile } = useMemberArea()
  // 表示中の会員証（無ければ null）
  const [card, setCard] = useState<ShownCard | null>(null)
  // 画面の状態
  const [stage, setStage] = useState<CardStage>('loading')
  // 発行の失敗の文言
  const [errorMsg, setErrorMsg] = useState('')
  // 最新の表示中の会員証（タイマー・タブの切り替えの処理から読むため）
  const cardRef = useRef<ShownCard | null>(null)
  // 発行中か（同時に 2 回発行しない。StrictMode の付け外しでも残る）
  const inflightRef = useRef(false)
  // 画面に付いているか（離れたあとに届いた結果を使わない。StrictMode で付け直すと true に戻る）
  const activeRef = useRef(false)
  // 退会済みなどで作り直しを止めたか
  const stoppedRef = useRef(false)
  // 作り直しのタイマー・期限切れのタイマー
  const refreshTimerRef = useRef<number | null>(null)
  const expiryTimerRef = useRef<number | null>(null)

  /**
   * 作り直し・期限切れのタイマーを止める
   * @returns なし
   */
  const clearTimers = useCallback(() => {
    if (refreshTimerRef.current !== null) { window.clearTimeout(refreshTimerRef.current); refreshTimerRef.current = null }
    if (expiryTimerRef.current !== null) { window.clearTimeout(expiryTimerRef.current); expiryTimerRef.current = null }
  }, [])

  /**
   * 表示中の会員証の、期限切れのタイマーだけを仕掛け直す（作り直しが失敗しても、期限が来たら QR を隠すため）。
   * すでに期限が過ぎていれば、すぐに期限切れの表示にする
   * @param shown - 表示中の会員証
   * @returns なし
   */
  const armExpiry = useCallback((shown: ShownCard) => {
    // 1. 前の期限切れのタイマーを止める
    if (expiryTimerRef.current !== null) { window.clearTimeout(expiryTimerRef.current); expiryTimerRef.current = null }
    /** 期限までの時間（ミリ秒） */
    const remaining = shown.expiresAt - Date.now()
    // 2. 期限が過ぎていればすぐ隠す
    if (remaining <= 0) {
      if (cardRef.current?.token === shown.token) setStage('expired')
      return
    }
    // 3. 期限が来たら、この会員証のままなら隠す
    expiryTimerRef.current = window.setTimeout(() => {
      if (cardRef.current?.token === shown.token) setStage('expired')
    }, remaining)
  }, [])

  // 発行の関数の最新版（タイマーから呼ぶため ref に置く）
  const issueRef = useRef<() => Promise<void>>(async () => {})

  /**
   * 次の作り直しと期限切れのタイマーを仕掛ける
   * @param shown - 表示中の会員証
   * @returns なし
   */
  const schedule = useCallback((shown: ShownCard) => {
    clearTimers()
    // 1. 作り直し: 発行から 4 分後（期限の 1 分前より遅くならないように）
    /** 作り直しまでの時間（ミリ秒） */
    const refreshIn = Math.max(0, Math.min(shown.issuedAt + CARD_REFRESH_MS, shown.expiresAt - CARD_MIN_REMAINING_MS) - Date.now())
    refreshTimerRef.current = window.setTimeout(() => { void issueRef.current() }, refreshIn)
    // 2. 期限切れ
    armExpiry(shown)
  }, [clearTimers, armExpiry])

  /**
   * 会員証のトークンを発行して QR を作る
   * 1. 発行中・止めた・タブが隠れている・画面を離れたときは何もしない
   * 2. 表示中の QR があれば、期限切れのタイマーを先に仕掛け直す（作り直しが失敗しても、期限が来たら隠すため）
   * 3. POST /members/me/card-token でトークンを受け取り、ブラウザの中で QR の画像にする
   * 4. 画面を離れていなければ表示し、次の作り直しを仕掛ける
   * 5. 退会済みなら作り直しを止めて案内を出す。それ以外の失敗は文言を出す（表示中の QR は期限まで残し、期限が来たら隠す）
   * @returns 終わったら解決する Promise
   */
  const issue = useCallback(async () => {
    // 1. 発行しない場合
    if (inflightRef.current || stoppedRef.current || !activeRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    inflightRef.current = true
    // 2. 期限切れのタイマーを先に戻す
    if (cardRef.current) armExpiry(cardRef.current)
    try {
      // 3. 発行して QR にする
      const r = await api.members.issueCardToken()
      /** QR の画像 */
      const dataUrl = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 1, width: QR_SIZE })
      if (!activeRef.current) return
      // 4. 表示して次を仕掛ける（有効期限が読めなければ ttl_seconds から作る）
      /** 今の時刻 */
      const now = Date.now()
      /** サーバーが返した有効期限（ミリ秒） */
      const parsed = Date.parse(r.expires_at)
      /** 表示する会員証 */
      const shown: ShownCard = { token: r.token, dataUrl, issuedAt: now, expiresAt: Number.isFinite(parsed) ? parsed : now + r.ttl_seconds * 1000 }
      cardRef.current = shown
      setCard(shown)
      setStage('shown')
      setErrorMsg('')
      schedule(shown)
    } catch (err) {
      if (!activeRef.current) return
      // 5. 失敗
      if (memberErrorCode(err) === 'member_withdrawn') {
        stoppedRef.current = true
        clearTimers()
        cardRef.current = null
        setCard(null)
        setStage('withdrawn')
        return
      }
      setErrorMsg(memberErrorMessage(err, t))
      // 表示中の QR が期限内ならそのまま残す（期限切れのタイマーは 2. で仕掛けてある）。無い・期限切れなら失敗の表示にする
      if (!cardRef.current || cardRef.current.expiresAt <= Date.now()) setStage('error')
    } finally {
      inflightRef.current = false
    }
  }, [schedule, clearTimers, armExpiry, t])
  issueRef.current = issue

  // 表示している間だけ発行する。タブが隠れたら作り直しを止め、戻ったら期限を見て作り直す
  useEffect(() => {
    // 1. 画面に付いた印を立てて、最初の発行（StrictMode の 2 回目は発行中の印で何もしない）
    activeRef.current = true
    if (!cardRef.current) void issueRef.current()
    else schedule(cardRef.current)
    /**
     * タブの表示・非表示が変わったときの処理
     * @returns なし
     */
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        // 2. 隠れたら作り直しを止める（期限切れのタイマーも止め、戻ったときに仕掛け直す）
        clearTimers()
        return
      }
      // 3. 戻ったら期限を確かめる。残りが短ければ（期限切れのタイマーを戻してから）すぐ作り直す。まだ十分なら次の作り直しを仕掛け直す
      /** 表示中の会員証 */
      const current = cardRef.current
      if (!current || current.expiresAt - Date.now() < CARD_MIN_REMAINING_MS) {
        if (current) armExpiry(current)
        void issueRef.current()
      } else {
        schedule(current)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    // 4. 離れたら印を下ろし、タイマーと見張りを止める
    return () => {
      activeRef.current = false
      clearTimers()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [schedule, clearTimers, armExpiry])

  /** 有効期限の表示（時:分） */
  const expiresText = card ? new Date(card.expiresAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''

  return (
    <MemberPage title={t('会員証', 'Member card')}>
      {stage === 'withdrawn' && <MemberMessage kind="error">{t('このアカウントは退会済みのため、会員証を表示できません。', 'This account has been closed, so the member card cannot be shown.')}</MemberMessage>}
      {errorMsg && stage !== 'withdrawn' && <MemberMessage kind="error">{errorMsg}</MemberMessage>}
      {stage !== 'withdrawn' && (
        <section style={{ ...memberPanelStyle, textAlign: 'center' }}>
          {/* 会員のお名前（QR の中身には入れない） */}
          <p style={{ fontSize: 16, color: 'var(--c-ink)', margin: '0 0 16px', letterSpacing: '0.04em' }}>{profile.name || profile.email || ''}</p>
          {/* QR の入れ物。表示中だけ画像を出し、それ以外は同じ大きさの枠に状態の文字を出す（画面がずれないように） */}
          <div style={{ width: QR_SIZE, height: QR_SIZE, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--c-border)', background: '#fff' }}>
            {stage === 'shown' && card
              ? <img src={card.dataUrl} width={QR_SIZE} height={QR_SIZE} alt={t('会員証の QR コード', 'Member card QR code')} style={{ display: 'block' }} />
              : <span role="status" style={{ fontSize: 14, color: 'var(--c-muted)', padding: 16 }}>
                {stage === 'expired' ? t('有効期限が切れました', 'This code has expired') : stage === 'error' ? t('表示できませんでした', 'Could not display') : t('読み込み中...', 'Loading...')}
              </span>}
          </div>
          {/* 有効期限と説明 */}
          {stage === 'shown' && card && (
            <p style={{ fontSize: 13, color: 'var(--c-muted)', margin: '12px 0 0' }}>{t(`有効期限 ${expiresText} まで`, `Valid until ${expiresText}`)}</p>
          )}
          <p style={{ fontSize: 13, color: 'var(--c-muted)', lineHeight: 1.8, margin: '16px 0 0' }}>
            {t(
              'この QR コードは、画面を表示している間、数分ごとに自動で新しくなります。画面の写真やスクリーンショットは使えません。',
              'This QR code refreshes automatically every few minutes while this page is open. Photos or screenshots of the screen cannot be used.',
            )}
          </p>
          {/* 期限切れ・失敗のときの作り直しのボタン */}
          {(stage === 'expired' || stage === 'error') && (
            <button type="button" style={{ ...memberSecondaryButtonStyle, marginTop: 16 }} onClick={() => { setStage('loading'); void issue() }}>
              {t('表示し直す', 'Show again')}
            </button>
          )}
        </section>
      )}
      {/* マイページへ戻るリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to={MEMBER_PATHS.home} style={memberTextLinkStyle}>{t('マイページへ戻る', 'Back to my account')}</Link>
      </p>
    </MemberPage>
  )
}
