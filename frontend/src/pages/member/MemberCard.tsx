import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import QRCode from 'qrcode'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { api } from '../../lib/api/api'
import { POINT_UNIT, floorToPointUnit } from '../../lib/points/pointsLabels'
import { VENUE_MAX_AMOUNT_YEN } from '../../lib/venuePoints/venuePoints'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberSecondaryButtonStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 付与のみの会員証の QR を作り直す間隔（4 分。トークンの有効期限 5 分より前に新しくする） */
const CARD_REFRESH_MS = 4 * 60 * 1000
/** 付与のみの QR で、有効期限まで残りがこれより短ければ作り直す（1 分。タブに戻ったときの判断にも使う） */
const CARD_MIN_REMAINING_MS = 60 * 1000
/** 「使わない」に戻したときの発行が失敗したとき、自動でやり直す最大の回数 */
const RESET_RETRY_MAX = 2
/** 「使わない」に戻したときの発行をやり直すまでの待ち（1.5 秒） */
const RESET_RETRY_WAIT_MS = 1500
/** QR の画像の大きさ（ピクセル） */
const QR_SIZE = 240
/** 発行の失敗のうち、選んだ使用ポイントに関わるもの（このときは QR を隠して、残高を読み直す） */
const USE_ERROR_CODES = new Set(['invalid_use_points', 'insufficient_balance', 'points_disabled'])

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
  /** この QR に結びついた使用ポイント（0 なら付与のみ） */
  usePoints: number
  /** サーバーが返した有効期限までの秒数（使用つきは 120） */
  ttlSeconds: number
}

/** 会員のポイントの状態（会員証の画面で、使うポイントの選択に使う） */
interface CardPoints {
  /** 残高 */
  balance: number
  /** ポイント機能が ON か（OFF なら選択を出さない） */
  enabled: boolean
}

/** 画面の状態（loading: 発行中 / shown: 表示中 / expired: 期限切れ / error: 発行の失敗 / withdrawn: 退会済み） */
type CardStage = 'loading' | 'shown' | 'expired' | 'error' | 'withdrawn'

/** useT() が返す翻訳関数 */
type Translate = <T>(ja: T, en: T) => T

/**
 * 使用ポイントに関わる発行の失敗を、日英の文言にする
 * @param code - サーバーが返した理由コード
 * @param t - 翻訳関数
 * @returns 画面に出す文言
 */
function cardUseErrorMessage(code: string, t: Translate): string {
  if (code === 'insufficient_balance') {
    return t('ポイントの残高が足りません。使うポイントを選び直してください。', 'Your point balance is not enough. Please choose the points to use again.')
  }
  if (code === 'points_disabled') {
    return t('ポイント機能は現在使えません。「使わない（付与のみ）」で表示し直してください。', 'Points are not available right now. Please show the code again without using points.')
  }
  return t('使うポイントは 100 ポイント単位で、残高の範囲で選んでください。', 'Please choose points in units of 100, within your balance.')
}

/**
 * 会員証の画面（/member/card）。会員証の QR を、この画面を表示している間だけ発行して出す。
 * - QR の中身はサーバーが発行した一時トークン（乱数）だけ。会員 ID・メール・名前・使用ポイントは入れない
 * - ポイント機能が ON なら、QR の上で「ポイントを使う」量を選べる（既定は使わない＝付与のみ。100 ポイント単位）。
 *   選んだ量はサーバーでトークンに結びつき、会場の管理者はその量を変えられない（会員本人の同意のしるし）
 * - 付与のみの QR は 4 分ごとに作り直す（有効期限 5 分）
 * - 使用つきの QR は自動で作り直さない。量を選んだ時点で 1 回だけ発行し、1 枚だけ表示して残り秒数を出す。
 *   有効期限（2 分）が切れたら QR を隠し、選択を「使わない」に戻して案内を出し、付与のみの QR を通常どおり発行する
 * - 使う量を変えるたびに、表示中の QR はすぐ隠して新しい量で発行し直す（古い量の QR を見せない。古い使用つきトークンは DB 側が消す）。
 *   発行の途中で量が変わったら、届いた結果は捨てて今の量で発行し直す
 * - 「使わない」に戻したときの発行が失敗したら、短い待ちを置いて最大 2 回自動でやり直す。
 *   それでも失敗したら QR を隠してエラーを出す（古い使用つきの QR を見せたままにしない）
 * - タブが隠れている間は作り直さない。戻ったら期限を見て、近ければすぐ作り直す
 * - 作り直しが失敗しても、表示中の QR は有効期限が来たら必ず隠す（期限切れのタイマーを、作り直しの前に仕掛け直す）
 * - 開発時の StrictMode で効果が 2 回動いても、発行が二重にならないよう、発行中の印（ref）で 1 回にする
 * - 退会済み（403 member_withdrawn）なら作り直しを止め、退会済みの案内を出す
 * @returns 会員証の画面
 */
export default function MemberCard() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 会員情報（名前を QR の上に出す。QR の中身には入れない）とセッション（残高の読み込みに使う）
  const { profile, session } = useMemberArea()
  // 表示中の会員証（無ければ null）
  const [card, setCard] = useState<ShownCard | null>(null)
  // 画面の状態
  const [stage, setStage] = useState<CardStage>('loading')
  // 発行の失敗の文言
  const [errorMsg, setErrorMsg] = useState('')
  // 会員のポイントの状態（読み込み中・失敗は null。null の間は選択を出さず、付与のみの QR だけを出す）
  const [cardPoints, setCardPoints] = useState<CardPoints | null>(null)
  // 選んでいる使用ポイント（0 なら使わない＝付与のみ）
  const [usePoints, setUsePoints] = useState(0)
  // 使用つきの QR の有効期限が切れて「使わない」に戻したことの案内を出すか
  const [useExpiredNotice, setUseExpiredNotice] = useState(false)
  // 今の時刻（ミリ秒。使用つきの QR の残り秒数を 1 秒ごとに動かすため）
  const [now, setNow] = useState(() => Date.now())
  // 最新の表示中の会員証（タイマー・タブの切り替えの処理から読むため）
  const cardRef = useRef<ShownCard | null>(null)
  // 最新の選んでいる使用ポイント（発行の処理から読むため）
  const usePointsRef = useRef(0)
  // 使う量を変えた回数（発行の途中で量が変わったかを見分ける）
  const selectionGenRef = useRef(0)
  // 発行中か（同時に 2 回発行しない。StrictMode の付け外しでも残る）
  const inflightRef = useRef(false)
  // 画面に付いているか（離れたあとに届いた結果を使わない。StrictMode で付け直すと true に戻る）
  const activeRef = useRef(false)
  // 退会済みなどで作り直しを止めたか
  const stoppedRef = useRef(false)
  // 作り直しのタイマー・期限切れのタイマー
  const refreshTimerRef = useRef<number | null>(null)
  // QR の期限切れを知らせるタイマーの ID
  const expiryTimerRef = useRef<number | null>(null)
  // 「使わない」に戻したときの発行のやり直しのタイマー
  const retryTimerRef = useRef<number | null>(null)
  // 今の発行が「使わない」に戻したあとのものか（失敗したらやり直し、尽きたら QR を隠してエラーにする）
  const resetPendingRef = useRef(false)
  // 「使わない」に戻したあとの発行を、自動でやり直した回数
  const resetRetryCountRef = useRef(0)
  // 使用つきの QR の有効期限が切れたときの処理（armExpiry から呼ぶため ref に置く）
  const onUseExpiredRef = useRef<() => void>(() => {})

  /**
   * 作り直し・期限切れのタイマーを止める
   * @returns なし
   */
  const clearTimers = useCallback(() => {
    if (refreshTimerRef.current !== null) { window.clearTimeout(refreshTimerRef.current); refreshTimerRef.current = null }
    if (expiryTimerRef.current !== null) { window.clearTimeout(expiryTimerRef.current); expiryTimerRef.current = null }
    if (retryTimerRef.current !== null) { window.clearTimeout(retryTimerRef.current); retryTimerRef.current = null }
  }, [])

  /**
   * 表示中の会員証の、期限切れのタイマーだけを仕掛け直す（作り直しが失敗しても、期限が来たら QR を隠すため）。
   * すでに期限が過ぎていれば、すぐに期限切れの扱いにする（使用つきは「使わない」に戻して付与のみを発行、付与のみは期限切れの表示）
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
      if (cardRef.current?.token === shown.token) {
        if (shown.usePoints > 0) onUseExpiredRef.current()
        else setStage('expired')
      }
      return
    }
    // 3. 期限が来たら、この会員証のままなら隠す
    expiryTimerRef.current = window.setTimeout(() => {
      if (cardRef.current?.token === shown.token) {
        if (shown.usePoints > 0) onUseExpiredRef.current()
        else setStage('expired')
      }
    }, remaining)
  }, [])

  // 発行の関数の最新版（タイマーから呼ぶため ref に置く）
  const issueRef = useRef<() => Promise<void>>(async () => {})

  /**
   * 次の作り直し（付与のみだけ）と期限切れのタイマーを仕掛ける
   * @param shown - 表示中の会員証
   * @returns なし
   */
  const schedule = useCallback((shown: ShownCard) => {
    clearTimers()
    // 1. 作り直し: 付与のみだけ、発行から 4 分のあと（期限の手前の余裕より遅くならないように）。使用つきは作り直さない
    if (shown.usePoints <= 0) {
      /** 作り直しまでの時間（ミリ秒） */
      const refreshIn = Math.max(0, Math.min(shown.issuedAt + CARD_REFRESH_MS, shown.expiresAt - CARD_MIN_REMAINING_MS) - Date.now())
      refreshTimerRef.current = window.setTimeout(() => { void issueRef.current() }, refreshIn)
    }
    // 2. 期限切れ
    armExpiry(shown)
  }, [clearTimers, armExpiry])

  /**
   * 会員のポイントの状態を読み直す。選んでいる量が使えなくなっていたら「使わない」に戻す（発行し直しはしない）
   * 1. 残高とスイッチを読む 2. スイッチが OFF・残高が足りなければ選択を 0 に戻す 3. 失敗したら選択を隠す
   * @returns 終わったら解決する Promise
   */
  const loadPoints = useCallback(async () => {
    try {
      // 1. 読む
      /** 残高とスイッチ */
      const p = await api.members.points(session.accessToken)
      if (!activeRef.current) return
      setCardPoints({ balance: p.balance, enabled: p.enabled })
      // 2. 使えなくなった量は 0 に戻す（次の発行から付与のみ）
      if (!p.enabled || usePointsRef.current > floorToPointUnit(p.balance)) {
        if (usePointsRef.current !== 0) selectionGenRef.current += 1
        usePointsRef.current = 0
        setUsePoints(0)
      }
    } catch {
      // 3. 読めなければ選択を出さない（付与のみの QR は出せる）
      if (activeRef.current) setCardPoints(null)
    }
  }, [session.accessToken])

  /**
   * 会員証のトークンを発行して QR を作る
   * 1. 発行中・止めた・タブが隠れている・画面を離れたときは何もしない
   * 2. 表示中の QR があれば、期限切れのタイマーを先に仕掛け直す（作り直しが失敗しても、期限が来たら隠すため）
   * 3. POST /members/me/card-token に選んでいる使用ポイントを送ってトークンを受け取り、ブラウザの中で QR の画像にする
   * 4. 発行の途中で使う量が変わっていたら、結果を捨てて今の量で発行し直す
   * 5. 画面を離れていなければ表示し、次の作り直しを仕掛ける
   * 6. 退会済みなら作り直しを止めて案内を出す。使用ポイントに関わる失敗は QR を隠して残高を読み直す。
   *    それ以外の失敗は文言を出す（表示中の QR は期限まで残し、期限が来たら隠す）
   * @returns 終わったら解決する Promise
   */
  const issue = useCallback(async () => {
    // 1. 発行しない場合
    if (inflightRef.current || stoppedRef.current || !activeRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    inflightRef.current = true
    /** 発行を始めたときの選択の回数（途中で量が変わったかを見分ける） */
    const gen = selectionGenRef.current
    /** 送る使用ポイント */
    const requested = usePointsRef.current
    /** 終わったあとに今の量で発行し直すか */
    let rerun = false
    // 2. 期限切れのタイマーを先に戻す
    if (cardRef.current && cardRef.current.usePoints <= 0) armExpiry(cardRef.current)
    try {
      // 3. 発行して QR にする
      const r = await api.members.issueCardToken(requested)
      /** QR の画像 */
      const dataUrl = await QRCode.toDataURL(r.token, { errorCorrectionLevel: 'M', margin: 1, width: QR_SIZE })
      if (!activeRef.current) return
      // 4. 途中で量が変わった: この結果は使わない
      if (gen !== selectionGenRef.current) { rerun = true; return }
      // 5. 表示して次を仕掛ける（有効期限が読めなければ ttl_seconds から作る）
      /** 発行を受け取った時刻 */
      const issuedNow = Date.now()
      /** サーバーが返した有効期限（ミリ秒） */
      const parsed = Date.parse(r.expires_at)
      /** 表示する会員証（使用ポイントはサーバーが結びつけた値を出す） */
      const shown: ShownCard = {
        token: r.token, dataUrl, issuedAt: issuedNow, expiresAt: Number.isFinite(parsed) ? parsed : issuedNow + r.ttl_seconds * 1000,
        usePoints: r.use_points ?? requested, ttlSeconds: r.ttl_seconds,
      }
      cardRef.current = shown
      setCard(shown)
      setNow(issuedNow)
      setStage('shown')
      setErrorMsg('')
      // 発行できたので、「使わない」に戻したあとのやり直しの印は下ろす
      resetPendingRef.current = false
      resetRetryCountRef.current = 0
      schedule(shown)
    } catch (err) {
      if (!activeRef.current) return
      // 4. 途中で量が変わった: この失敗は今の量とは関係ないので、今の量で発行し直す
      if (gen !== selectionGenRef.current) { rerun = true; return }
      // 6. 失敗
      /** 理由コード */
      const code = memberErrorCode(err)
      if (code === 'member_withdrawn') {
        stoppedRef.current = true
        resetPendingRef.current = false
        clearTimers()
        cardRef.current = null
        setCard(null)
        setStage('withdrawn')
        return
      }
      if (code && USE_ERROR_CODES.has(code)) {
        // 選んだ量の QR は出せない: 古い QR も隠し（違う量の QR を見せない）、残高を読み直して選び直してもらう
        resetPendingRef.current = false
        clearTimers()
        cardRef.current = null
        setCard(null)
        setErrorMsg(cardUseErrorMessage(code, t))
        setStage('error')
        void loadPoints()
        return
      }
      // 「使わない」に戻したあとの発行の失敗: 短い待ちのあと最大 2 回やり直す（QR は隠れたまま）
      if (resetPendingRef.current) {
        if (resetRetryCountRef.current < RESET_RETRY_MAX) {
          resetRetryCountRef.current += 1
          retryTimerRef.current = window.setTimeout(() => { retryTimerRef.current = null; void issueRef.current() }, RESET_RETRY_WAIT_MS)
          return
        }
        // やり直しも尽きた: 古い使用つきの QR を見せたままにせず、QR を隠してエラーを出す
        resetPendingRef.current = false
        clearTimers()
        cardRef.current = null
        setCard(null)
        setErrorMsg(memberErrorMessage(err, t))
        setStage('error')
        return
      }
      setErrorMsg(memberErrorMessage(err, t))
      // 表示中の QR が期限内ならそのまま残す（期限切れのタイマーは 2. で仕掛けてある）。無い・期限切れなら失敗の表示にする
      if (!cardRef.current || cardRef.current.expiresAt <= Date.now()) setStage('error')
    } finally {
      inflightRef.current = false
      if (rerun) void issueRef.current()
    }
  }, [schedule, clearTimers, armExpiry, loadPoints, t])
  issueRef.current = issue

  /**
   * 使用つきの QR の有効期限が切れたときの処理（自動で付与のみの QR に切り替えるのではなく、案内を出して量を 0 に戻す）
   * 1. QR を隠してタイマーを止める 2. 選択を「使わない」に戻す 3. 案内を出す 4. 付与のみの QR を通常どおり発行する
   * @returns なし
   */
  onUseExpiredRef.current = () => {
    // 1. QR を隠す
    clearTimers()
    cardRef.current = null
    setCard(null)
    // 2. 選択を 0 に戻す（発行中の結果は捨てる）。この発行が失敗したらやり直す
    usePointsRef.current = 0
    selectionGenRef.current += 1
    setUsePoints(0)
    resetPendingRef.current = true
    resetRetryCountRef.current = 0
    // 3. 案内
    setErrorMsg('')
    setUseExpiredNotice(true)
    setStage('loading')
    // 4. 付与のみを発行する
    void issueRef.current()
  }

  /**
   * 使うポイントを選び直したときの処理
   * 1. 「使わない」に戻したかを覚え、選択を覚え、選択の回数を増やす（発行中の結果を捨てるため）
   * 2. 表示中の QR をすぐ隠す（前の量の QR を見せない）。期限切れの案内は消す
   * 3. 新しい量で発行する（選ぶたびに 1 回。使用つきは自動では作り直さない）（発行中なら、その発行が終わったあとに今の量で発行し直す）
   * @param next - 新しく選んだ使用ポイント（0 なら使わない）
   * @returns なし
   */
  const changeUsePoints = (next: number) => {
    // 1. 選択を覚える（使用つきから「使わない」に戻したなら、発行の失敗でやり直す印を立てる）
    resetPendingRef.current = next === 0 && usePointsRef.current > 0
    resetRetryCountRef.current = 0
    usePointsRef.current = next
    selectionGenRef.current += 1
    setUsePoints(next)
    // 2. 表示中の QR を隠す
    clearTimers()
    cardRef.current = null
    setCard(null)
    setErrorMsg('')
    setUseExpiredNotice(false)
    setStage('loading')
    // 3. 発行する
    void issue()
  }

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
      // 3. 戻ったら期限を確かめる。付与のみは残りが短ければ（期限切れのタイマーを戻してから）すぐ作り直す。まだ十分なら次の作り直しを仕掛け直す
      /** 表示中の会員証 */
      const current = cardRef.current
      if (current && current.usePoints > 0) {
        // 使用つきは作り直さない。期限が過ぎていれば「使わない」に戻し、まだ有効なら期限切れのタイマーだけ仕掛け直す
        if (current.expiresAt <= Date.now()) onUseExpiredRef.current()
        else schedule(current)
      } else if (!current || current.expiresAt - Date.now() < CARD_MIN_REMAINING_MS) {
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

  // 会員のポイントの状態を読む（使うポイントの選択に使う。読めなくても会員証は出す）
  useEffect(() => { void loadPoints() }, [loadPoints])

  // 使用つきの QR を表示している間だけ、残り秒数を 1 秒ごとに動かす
  useEffect(() => {
    if (stage !== 'shown' || !card || card.usePoints <= 0) return
    /** 1 秒ごとのタイマー */
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [stage, card])

  /** 有効期限の表示（時:分） */
  const expiresText = card ? new Date(card.expiresAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''
  /** 使用つきの QR の残り秒数（0 未満にはしない） */
  const remainingSec = card ? Math.max(0, Math.ceil((card.expiresAt - now) / 1000)) : 0
  /** 選べる使用ポイントの上限（残高を 100 単位に切り下げ、1 回の購入金額の上限で抑える） */
  const maxUse = cardPoints ? Math.min(floorToPointUnit(cardPoints.balance), VENUE_MAX_AMOUNT_YEN) : 0
  /** 選べる使用ポイント（100, 200, ... maxUse） */
  const useOptions = Array.from({ length: Math.floor(maxUse / POINT_UNIT) }, (_, i) => (i + 1) * POINT_UNIT)
  /** 使うポイントの選択を出すか（ポイント機能が ON で、退会済みでないとき） */
  const showUseSelect = !!cardPoints?.enabled && stage !== 'withdrawn'

  return (
    <MemberPage title={t('会員証', 'Member card')}>
      {stage === 'withdrawn' && <MemberMessage kind="error">{t('このアカウントは退会済みのため、会員証を表示できません。', 'This account has been closed, so the member card cannot be shown.')}</MemberMessage>}
      {useExpiredNotice && stage !== 'withdrawn' && (
        <MemberMessage kind="info">
          {t(
            '使用つきの QR は 2 分で消えます。もう一度使うときは、ポイントの量を選び直してください。',
            'A QR code for using points disappears after 2 minutes. To use points again, please choose the amount again.',
          )}
        </MemberMessage>
      )}
      {errorMsg && stage !== 'withdrawn' && <MemberMessage kind="error">{errorMsg}</MemberMessage>}
      {stage !== 'withdrawn' && (
        <section style={{ ...memberPanelStyle, textAlign: 'center' }}>
          {/* 会員のお名前（QR の中身には入れない） */}
          <p style={{ fontSize: 16, color: 'var(--c-ink)', margin: '0 0 16px', letterSpacing: '0.04em' }}>{profile.name || profile.email || ''}</p>
          {/* 使うポイントの選択（ポイント機能が ON のときだけ。既定は使わない＝付与のみ） */}
          {showUseSelect && cardPoints && (
            <div style={{ textAlign: 'left', maxWidth: QR_SIZE + 60, margin: '0 auto 16px' }}>
              <label htmlFor="card-use-points" style={memberLabelStyle}>{t('ポイントを使う', 'Use points')}</label>
              <select id="card-use-points" value={usePoints} disabled={useOptions.length === 0}
                onChange={(e) => changeUsePoints(Number(e.target.value))} style={memberInputStyle}>
                <option value={0}>{t('使わない（付与のみ）', 'Do not use (earn only)')}</option>
                {useOptions.map((n) => (
                  <option key={n} value={n}>{t(`${n.toLocaleString('ja-JP')} ポイント使う`, `Use ${n.toLocaleString('en-US')} points`)}</option>
                ))}
              </select>
              {/* 残高と単位の説明。100 未満なら使えない旨 */}
              <p style={{ fontSize: 13, color: 'var(--c-muted)', lineHeight: 1.7, margin: '6px 0 0' }}>
                {useOptions.length === 0
                  ? t(`残高 ${cardPoints.balance.toLocaleString('ja-JP')} ポイント。100 ポイント未満のため、ポイントは使えません。`, `Balance: ${cardPoints.balance.toLocaleString('en-US')} points. Points can be used from 100 points.`)
                  : t(`残高 ${cardPoints.balance.toLocaleString('ja-JP')} ポイント。100 ポイント単位で使えます。`, `Balance: ${cardPoints.balance.toLocaleString('en-US')} points. Points can be used in units of 100.`)}
              </p>
            </div>
          )}
          {/* 使用つきの QR のとき、QR の上に使う量を大きく出す（会場の方にも見せられるように） */}
          {stage === 'shown' && card && card.usePoints > 0 && (
            <p data-testid="card-use-heading" style={{ fontSize: 20, fontWeight: 500, color: 'var(--c-ink)', margin: '0 0 12px', lineHeight: 1.5 }}>
              {t(
                `${card.usePoints.toLocaleString('ja-JP')} ポイント使用の QR（有効 ${Math.round(card.ttlSeconds / 60)} 分）`,
                `QR to use ${card.usePoints.toLocaleString('en-US')} points (valid for ${Math.round(card.ttlSeconds / 60)} min)`,
              )}
            </p>
          )}
          {/* QR の入れ物。表示中だけ画像を出し、それ以外は同じ大きさの枠に状態の文字を出す（画面がずれないように） */}
          <div style={{ width: QR_SIZE, height: QR_SIZE, margin: '0 auto', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '1px solid var(--c-border)', background: '#fff' }}>
            {stage === 'shown' && card
              ? <img src={card.dataUrl} width={QR_SIZE} height={QR_SIZE} alt={t('会員証の QR コード', 'Member card QR code')} style={{ display: 'block' }} />
              : <span role="status" style={{ fontSize: 14, color: 'var(--c-muted)', padding: 16 }}>
                {stage === 'expired' ? t('有効期限が切れました', 'This code has expired') : stage === 'error' ? t('表示できませんでした', 'Could not display') : t('読み込み中...', 'Loading...')}
              </span>}
          </div>
          {/* 有効期限（使用つきは残り秒数も出す） */}
          {stage === 'shown' && card && (
            <p style={{ fontSize: 13, color: 'var(--c-muted)', margin: '12px 0 0' }}>
              {card.usePoints > 0
                ? t(`有効期限 ${expiresText} まで（残り ${remainingSec} 秒）`, `Valid until ${expiresText} (${remainingSec} seconds left)`)
                : t(`有効期限 ${expiresText} まで`, `Valid until ${expiresText}`)}
            </p>
          )}
          <p style={{ fontSize: 13, color: 'var(--c-muted)', lineHeight: 1.8, margin: '16px 0 0' }}>
            {t(
              'この QR コードは、画面を表示している間、数分ごとに自動で新しくなります。画面の写真やスクリーンショットは使えません。',
              'This QR code refreshes automatically every few minutes while this page is open. Photos or screenshots of the screen cannot be used.',
            )}
          </p>
          {/* 使用つきのときの補足（自動では新しくならない） */}
          {stage === 'shown' && card && card.usePoints > 0 && (
            <p style={{ fontSize: 13, color: 'var(--c-muted)', lineHeight: 1.8, margin: '8px 0 0' }}>
              {t(
                'ポイントを使う QR は有効期限が 2 分と短く、自動では新しくなりません。消えたら、ポイントの量を選び直してください。',
                'A QR code for using points is valid for only 2 minutes and does not refresh automatically. When it disappears, please choose the amount again.',
              )}
            </p>
          )}
          {/* 期限切れ・失敗のときの作り直しのボタン */}
          {(stage === 'expired' || stage === 'error') && (
            <button type="button" style={{ ...memberSecondaryButtonStyle, marginTop: 16 }} onClick={() => { setUseExpiredNotice(false); setStage('loading'); void issue() }}>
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
