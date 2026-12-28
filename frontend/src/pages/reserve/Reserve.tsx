import { useEffect, useId, useRef, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { api, type WsSession } from '../../lib/api/api'
import PageMeta from '../../components/PageMeta'
import { useApi } from '../../hooks/useApi'
import { httpStatusOf } from '../../lib/api/httpError'
import { useT, useLang } from '../../lib/lang/lang'
import { listDates, parseLocalDate, todayJst } from '../../lib/localDate'
import { workshopDates } from '../../lib/reserve/wsDates'
import { INPUT_MAX_LENGTH, RESERVE_MAX_PARTICIPANTS } from '../../lib/constants'
import { reserve400Message } from '../../lib/reserve/errorMessage'
import { MEMBERS_ENABLED } from '../../lib/member/memberConfig'
import { getMemberSession, loadMemberProfile, useMemberSession } from '../../lib/member/memberAuth'
import EventInfoPanel from './EventInfoPanel'
import ReserveCustomerFields from './ReserveCustomerFields'
import ReserveScheduleFields from './ReserveScheduleFields'
import ReserveResultView, { type ReserveResultState } from './ReserveResultView'

/** 予約フォームの値 */
type FormState = {
  /** お名前 */
  name: string
  /** メールアドレス（確認メールの送り先） */
  email: string
  /** 電話番号（任意） */
  phone: string
  /** 参加人数 */
  participants: number
  /** 備考（任意） */
  note: string
  /** 選んだ時間枠の id（未選択は空文字） */
  session_id: string
  /** 植物を持ち込むか */
  bring_plant: boolean
  /** 鉢を持ち込むか */
  bring_pot: boolean
  /** 予約日（YYYY-MM-DD。未選択は空文字） */
  preferred_date: string
}

/** 会員情報から自動で入れる項目の名前（お名前・メール・電話番号） */
type AutoFillKey = 'name' | 'email' | 'phone'

/** 予約フォームの初期値 */
const BLANK: FormState = {
  name: '', email: '', phone: '', participants: 1, note: '',
  session_id: '', bring_plant: false, bring_pot: false,
  preferred_date: '',
}

/**
 * 予約日の選択肢を作る。ワークショップのイベントは実施日（ws_dates があればその日、無ければ全日程）、
 * それ以外は開催期間の全日程から、今日（日本時間）より前の日を除く
 * @param event - 予約するイベント
 * @returns 予約できる日（YYYY-MM-DD・昇順）
 */
function reservableDates(event: Parameters<typeof workshopDates>[0]): string[] {
  /** 今日（日本時間。サーバーと同じ日付で判定する） */
  const today = todayJst()
  return workshopDates(event).filter((d) => d >= today)
}

/**
 * ワークショップ予約フォームページ。日付・セッション選択と参加者情報の送信を行う
 * @returns 予約の画面（読み込み中・イベントが無いとき・受付終了・満席・完了はそれぞれの案内）
 */
export default function Reserve() {
  // URL のクエリ
  const [params] = useSearchParams()
  // URL の ?event_id=（無ければ空文字。そのときは「イベントが見つかりません」を出す）
  const eventId = params.get('event_id') ?? ''
  // 選んだ日の予約枠（時間帯）
  const [sessions, setSessions] = useState<WsSession[]>([])
  // 予約枠の取得の状態（idle: 未取得 / loading: 取得中 / ok: 取得済み / error: 失敗）
  const [sessionsStatus, setSessionsStatus] = useState<'idle' | 'loading' | 'ok' | 'error'>('idle')
  // 予約枠の「再読み込み」を押した回数（取り直しのきっかけ）
  const [sessionsRetry, setSessionsRetry] = useState(0)
  // 予約フォームの値
  const [form, setForm] = useState<FormState>(BLANK)
  // 送信の状態（full: 満席で受け付けられなかった）
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error' | 'full'>('idle')
  // 送信に失敗したときの文言
  const [errorMsg, setErrorMsg] = useState('')
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 今の表示言語（日付の表示と、確認メールの言語として送る）
  const { lang } = useLang()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()

  // URL の event_id でイベントを取る（event_id が無ければ取らない）
  const { data: event, loading: eventLoading, error: eventError } = useApi(
    () => api.events.get(eventId),
    [eventId],
    { enabled: !!eventId },
  )

  /**
   * YYYY-MM-DD を「5月1日(金)」のような表示にする
   * @param d - 日付（YYYY-MM-DD）
   * @returns 表示用の文字列
   */
  const fmtDate = (d: string) =>
    parseLocalDate(d).toLocaleDateString(lang === 'ja' ? 'ja-JP' : 'en-US', {
      month: 'long', day: 'numeric', weekday: 'short',
    })

  // 予約日の選択肢（ワークショップの実施日のうち、今日以降の日。過ぎた日は出さない）
  const dates = event ? reservableDates(event) : []
  // 使う予約日。選んだ日があればその日、まだ選んでいなくても選べる日が 1 日だけ（1 日のイベント・実施日が 1 日だけ）ならその日。
  // effect で後から入れると最初の描画で一瞬「未選択」になるので、描画のたびに決める
  const preferredDate = form.preferred_date || (dates.length === 1 ? dates[0] : '')

  // ワークショップありのイベントで日付が決まったら予約枠を取り直す。
  // 日付を素早く選び直したときに、前の日付の応答が後から届いても捨てる
  useEffect(() => {
    if (!event?.has_workshop || !preferredDate) {
      setSessions([])
      setSessionsStatus('idle')
      return
    }
    // 日付を選び直したあとに届いた前の応答は使わない
    let cancelled = false
    setSessions([])
    setSessionsStatus('loading')
    api.events.getSessions(eventId, preferredDate)
      .then((list) => {
        if (cancelled) return
        setSessions(list)
        setSessionsStatus('ok')
      })
      .catch(() => { if (!cancelled) setSessionsStatus('error') })
    return () => { cancelled = true }
  }, [event, preferredDate, eventId, sessionsRetry])

  /**
   * フォームの 1 項目を変える
   * @param key - 項目名
   * @param value - 新しい値
   * @returns なし
   */
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    // 1. 会員情報の自動入力の対象の項目なら、利用者が手で入力した項目として覚える（遅れて届く会員情報で上書きしない・会員が変わっても消さない）
    if (key === 'name' || key === 'email' || key === 'phone') {
      editedFieldsRef.current.add(key)
      autoFilledRef.current.delete(key)
    }
    // 2. フォームの値を変える
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  // 会員のログイン状態（会員機能の公開フラグが無ければ見ない。未ログインのまま）
  const memberState = useMemberSession(MEMBERS_ENABLED)
  // ログイン中の会員のユーザー ID（未ログイン・確認中・確認に失敗したときは null）
  const memberUserId = MEMBERS_ENABLED && memberState.status === 'signedIn' ? memberState.session?.userId ?? null : null
  // 会員情報を自動で入れた会員のユーザー ID（入れていなければ null。ref は効果の中で最新値を読むため、state は案内の表示用）
  const filledUserIdRef = useRef<string | null>(null)
  const [filledUserId, setFilledUserId] = useState<string | null>(null)
  // 自動で入れた項目と入れた値（利用者が手で変えた項目は外す。会員が変わったとき、この値のままの項目だけを空に戻す）
  const autoFilledRef = useRef<Map<AutoFillKey, string>>(new Map())
  // 利用者が手で入力した項目の名前の集まり（遅れて届いた会員情報で上書きしないため）
  const editedFieldsRef = useRef<Set<AutoFillKey>>(new Set())
  // 会員情報の読み込みの番号（新しい読み込み・会員の切り替わり・画面を離れたあとに届いた古い応答を捨てるため）
  const memberLoadSeqRef = useRef(0)

  // 会員のログイン状態に合わせて、お名前・メール・電話番号を自動で入れる（予約は会員と結びつけず、入力欄の初期値を入れるだけ）。
  // 1. 会員機能が無い・ログイン状態の確認中なら何もしない
  // 2. ログイン中の会員が変わった・ログアウトしたら、前の会員の情報で自動入力した項目だけを空に戻す（手で入力した項目は残す）
  // 3. ログイン中なら会員情報を読み、応答が届いた時点でまだ同じ会員で画面も開いたままなら、手で入力していない項目だけに入れる
  // 4. 読み込みに失敗したら何もしない（エラー文は出さず、今まで通り手で入力できる）
  useEffect(() => {
    // 1. 何もしない場合
    if (!MEMBERS_ENABLED || memberState.status === 'loading') return
    // 2. 会員が変わった・ログアウトしたときの片付け
    if (filledUserIdRef.current !== null && filledUserIdRef.current !== memberUserId) {
      /** 自動で入れた項目と値の写し（setForm の関数が後で呼ばれても、この時点の記録で決めるため） */
      const filled = new Map(autoFilledRef.current)
      setForm((f) => {
        const next = { ...f }
        filled.forEach((value, key) => { if (next[key] === value) next[key] = '' })
        return next
      })
      autoFilledRef.current.clear()
      filledUserIdRef.current = null
      setFilledUserId(null)
    }
    if (memberUserId === null || filledUserIdRef.current === memberUserId) return
    // 3. 会員情報を読む
    memberLoadSeqRef.current += 1
    /** この読み込みの番号 */
    const seq = memberLoadSeqRef.current
    loadMemberProfile()
      .then(async (p) => {
        if (seq !== memberLoadSeqRef.current) return
        // 応答が届いた時点でも同じ会員でログイン中か確かめる
        const now = await getMemberSession()
        if (seq !== memberLoadSeqRef.current || now?.userId !== memberUserId) return
        /** 会員情報の値（空の項目は入れない） */
        const values: Record<AutoFillKey, string> = { name: p.name ?? '', email: p.email ?? '', phone: p.phone ?? '' }
        /** 実際に入れる項目（会員情報に値があり、利用者が手で入力していないもの） */
        const keys = (Object.keys(values) as AutoFillKey[]).filter((k) => values[k] !== '' && !editedFieldsRef.current.has(k))
        keys.forEach((k) => autoFilledRef.current.set(k, values[k]))
        setForm((f) => {
          const next = { ...f }
          keys.forEach((k) => { next[k] = values[k] })
          return next
        })
        filledUserIdRef.current = memberUserId
        setFilledUserId(memberUserId)
      })
      .catch(() => {
        // 4. 読めなかったときは何もしない
      })
  }, [memberState.status, memberUserId])

  // 画面を離れたら、読み込み中の会員情報の応答を古いものにする（離れたあとに state を更新しない）
  useEffect(() => () => { memberLoadSeqRef.current += 1 }, [])

  // 複数日のイベントか（そのときだけ日付を選ばせる。実施日が 1 日だけでも、どの日かが分かるよう選択肢として出す）
  const isMultiDay = !!event && listDates(event.start_date, event.end_date).length > 1
  // 選んでいる時間枠（未選択は null）
  const selectedSession = sessions.find((s) => s.id === form.session_id) ?? null
  // 選んでいる時間枠の残りの人数
  const selectedRemaining = selectedSession
    ? selectedSession.max_participants - selectedSession.reserved_count
    : 0
  // 日付を選ぶまで時間枠を選べない（薄く表示する）
  const sessionsDisabled = isMultiDay && !preferredDate
  // その日の枠が 0 件と分かった（時間の指定なしで予約できる）
  const noSessionsForDate = !!event?.has_workshop && sessionsStatus === 'ok' && sessions.length === 0

  // WS ありのイベントは時間枠を選ばせる（その日の枠が 0 件なら選ばずに送れる）
  const expectsSessions = !!event?.has_workshop && !noSessionsForDate
  // 時間枠を選ぶまで人数を選べない
  const participantsDisabled = expectsSessions && !form.session_id

  // 日付がまだ選ばれていない
  const needsDate = isMultiDay && !preferredDate
  // 時間枠がまだ選ばれていない（枠の読み込み中・失敗も、まだ選べないので送らない）
  const needsSession = expectsSessions && (!form.session_id || sessionsStatus !== 'ok')
  // 送信できるか
  const canSubmit = !needsDate && !needsSession

  /**
   * 予約を送信する（日付・時間枠が選ばれていなければ送らない）。結果に応じて完了・エラーの表示に切り替える
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    // 1. 日付・時間枠がそろっていなければ送らない
    if (!canSubmit) return
    setStatus('loading')
    setErrorMsg('')
    try {
      // 2. 送信（任意の項目は空なら送らない）
      await api.reserve.create({
        event_id: eventId,
        name: form.name,
        email: form.email,
        phone: form.phone || undefined,
        participants: form.participants,
        note: form.note || undefined,
        session_id: form.session_id || undefined,
        // 選んだ枠の表示名も送る（枠を作り直したときに、サーバーが予約をこの名前で照らし合わせられるように）
        preferred_time: selectedSession?.time_label,
        bring_plant: form.bring_plant,
        bring_pot: form.bring_pot,
        preferred_date: preferredDate || undefined,
        lang,
      })
      setStatus('done')
    } catch (err: unknown) {
      // 3. ステータスコードごとに、利用者がどうすればよいか分かる文言にする（409 は満席）
      const code = httpStatusOf(err)
      if (code === 409) {
        setStatus('full')
        return
      }
      setStatus('error')
      if (code === 429) {
        setErrorMsg(t('送信回数の上限に達しました。しばらく待ってからもう一度お試しください。', 'You have reached the submission limit. Please wait a while and try again.'))
      } else if (code === 400) {
        setErrorMsg(reserve400Message(err, t))
      } else if (code === 422) {
        setErrorMsg(t(
          `入力内容に誤りがあります。お名前・メールアドレス・電話番号・人数（1〜${RESERVE_MAX_PARTICIPANTS}名）・備考（${INPUT_MAX_LENGTH.note}文字まで）をご確認ください。`,
          `Some entries are invalid. Please check your name, email, phone number, number of participants (1-${RESERVE_MAX_PARTICIPANTS}) and notes (up to ${INPUT_MAX_LENGTH.note} characters).`,
        ))
      } else {
        setErrorMsg(t('送信に失敗しました。再度お試しください。', 'Submission failed. Please try again.'))
      }
    }
  }

  // 入力欄（枠線のみの四角い欄）
  const inputStyle: React.CSSProperties = {
    width: '100%', padding: '8px 16px', border: '1px solid #ddd',
    fontSize: 16, fontFamily: 'inherit', outline: 'none', background: '#fff',
    boxSizing: 'border-box', color: 'var(--c-ink)', borderRadius: 0,
    WebkitAppearance: 'none', appearance: 'none',
  }

  // 入力欄の上の小さなラベル
  const labelStyle: React.CSSProperties = {
    display: 'block', fontSize: 12, letterSpacing: '1.5px',
    color: 'var(--c-muted)', marginBottom: 8,
  }

  // 「予約内容」などの区切りの見出し
  const sectionLabel: React.CSSProperties = {
    fontSize: 12, letterSpacing: '0.04em', color: 'var(--c-muted)',
    margin: '32px 0 16px', paddingBottom: 8, borderBottom: '1px solid #f0f0f0',
  }

  // 予約完了後に出す予約内容の一覧
  const confirmRows = [
    { label: t('お名前', 'Name'), value: form.name },
    { label: t('メール', 'Email'), value: form.email },
    ...(form.phone ? [{ label: t('電話番号', 'Phone'), value: form.phone }] : []),
    { label: t('イベント', 'Event'), value: event?.name ?? '' },
    ...(preferredDate ? [{ label: t('予約日', 'Date'), value: fmtDate(preferredDate) }] : []),
    ...(selectedSession ? [{ label: t('予約時間', 'Time'), value: selectedSession.time_label }] : []),
    { label: t('参加人数', 'Participants'), value: t(`${form.participants} 名`, `${form.participants}`) },
    { label: t('植物持ち込み', 'Bring plant'), value: t(form.bring_plant ? 'あり' : 'なし', form.bring_plant ? 'Yes' : 'No') },
    { label: t('鉢持ち込み', 'Bring pot'), value: t(form.bring_pot ? 'あり' : 'なし', form.bring_pot ? 'Yes' : 'No') },
    ...(form.note ? [{ label: t('備考', 'Notes'), value: form.note }] : []),
  ]

  /** 終了・満席・完了のいずれかを示す表示状態。通常の入力中と送信エラーでは null（予約できる日が残っていなければ終了と同じ扱い） */
  const resultViewState: ReserveResultState | null = (event?.is_past || (!!event && dates.length === 0))
    ? 'closed'
    : status === 'full'
      ? 'full'
      : status === 'done'
        ? 'done'
        : null

  // ページの見出し（イベントが見つからないとき・読み込み中も同じものを出す）
  const pageHeader = (
    <div style={{ marginBottom: 40, paddingBottom: 32, borderBottom: '1px solid var(--c-border)' }}>
      <h1 style={{ fontSize: 'clamp(24px, 4vw, 38px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0, color: 'var(--c-ink)' }}>
        {t('Workshop 予約', 'Workshop Reservation')}
      </h1>
    </div>
  )
  // ページのタイトル・説明（読み込み中・エラー・完了のどの表示でも同じものを出す）
  const pageMeta = (
    <PageMeta title={t('Workshop 予約', 'Workshop Reservation')} description={t('Habitat Style Workshop へのご予約はこちらから。', 'Reserve your spot at a Habitat Style Workshop.')} />
  )
  // ページ全体の外枠の余白
  const wrapStyle: React.CSSProperties = { maxWidth: 1000, margin: '0 auto', padding: 'clamp(40px, 6vw, 72px) clamp(24px, 4vw, 48px) 80px' }

  // イベントを読み込み中
  if (eventLoading) {
    return (
      <>
        {pageMeta}
        <div style={wrapStyle}>
          {pageHeader}
          <p role="status" style={{ textAlign: 'center', padding: '64px 0', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p>
        </div>
      </>
    )
  }

  // event_id が無い・イベントを取れなかった（存在しない・通信の失敗）ときは予約フォームを出さない
  if (!event) {
    /** 通信の失敗・サーバーの不具合で読み込めなかったか（404 = イベントが無い、とは分けて見出しと本文をそろえる） */
    const loadFailed = !!eventError && !!eventId && httpStatusOf(eventError) !== 404
    return (
      <>
        {pageMeta}
        <div style={wrapStyle}>
          {pageHeader}
          <div role="alert" style={{ textAlign: 'center', padding: '48px 24px' }}>
            <p style={{ fontSize: 18, fontWeight: 400, letterSpacing: '0.05em', color: 'var(--c-ink)', marginBottom: 16 }}>
              {loadFailed
                ? t('イベントを読み込めませんでした', 'Could not load the event')
                : t('イベントが見つかりません', 'Event not found')}
            </p>
            <p style={{ fontSize: 14, color: 'var(--c-muted)', lineHeight: 1.8, marginBottom: 32 }}>
              {loadFailed
                ? t('通信状況をご確認のうえ、ページを再読み込みしてください。', 'Please check your connection and reload the page.')
                : t('予約するイベントをイベント一覧からお選びください。', 'Please choose an event from the event list.')}
            </p>
            {/* イベント一覧への導線（塗りの角ボタン。index.css の .site-btn） */}
            <Link to="/official/events" className="site-btn">
              {t('イベント一覧へ', 'Back to events')}
            </Link>
          </div>
        </div>
      </>
    )
  }

  // 予約の画面（上の pageMeta・pageHeader と同じ内容をここでも直接書いている）
  return (
    <>
      <PageMeta title={t('Workshop 予約', 'Workshop Reservation')} description={t('Habitat Style Workshop へのご予約はこちらから。', 'Reserve your spot at a Habitat Style Workshop.')} />
      <div style={{ maxWidth: 1000, margin: '0 auto', padding: 'clamp(40px, 6vw, 72px) clamp(24px, 4vw, 48px) 80px' }}>

        <div style={{ marginBottom: 40, paddingBottom: 32, borderBottom: '1px solid var(--c-border)' }}>
          <h1 style={{ fontSize: 'clamp(24px, 4vw, 38px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0, color: 'var(--c-ink)' }}>
            {t('Workshop 予約', 'Workshop Reservation')}
          </h1>
        </div>

        {/* 左にイベント情報、右に予約フォームの 2 列（狭い画面では縦に並ぶ。index.css の .reserve-layout） */}
        <div className="reserve-layout">

          {/* 左：イベント概要・ワークショップと問い合わせ案内 */}
          <EventInfoPanel event={event} t={t} />

          {/* 右：終了・満席・完了の案内、または予約フォーム */}
          <div>
            {event.has_workshop && !event.ws_requires_reservation && !event.is_past ? (
              // 予約不要のワークショップは入力欄を出さず、当日会場へ来てもらう案内だけにする
              <div role="status" style={{ background: '#ffffff', border: '1px solid var(--c-border)', borderRadius: 4, padding: '40px', textAlign: 'center' }}>
                <p style={{ fontSize: 17, fontWeight: 400, letterSpacing: '0.05em', color: 'var(--c-ink)', margin: '0 0 16px' }}>
                  {t('このワークショップは予約不要です。', 'No reservation is needed for this workshop.')}
                </p>
                <p style={{ fontSize: 14, color: 'var(--c-muted)', lineHeight: 1.8, margin: 0 }}>
                  {t('当日会場へお越しください。', 'Please come directly to the venue on the day.')}
                </p>
              </div>
            ) : resultViewState ? (
              <ReserveResultView
                state={resultViewState}
                email={form.email}
                confirmRows={confirmRows}
                onBackFromFull={() => { setStatus('idle'); set('session_id', '') }}
                t={t}
              />
            ) : (
          <form onSubmit={submit} style={{ background: '#ffffff', border: '1px solid var(--c-border)', borderRadius: 4, padding: '40px' }}>
            <p style={sectionLabel}>{t('予約内容', 'Reservation')}</p>

            <ReserveScheduleFields
              uid={uid}
              isMultiDay={isMultiDay}
              dates={dates}
              preferredDate={preferredDate}
              formatDate={fmtDate}
              onSelectDate={(date) => setForm((f) => ({ ...f, preferred_date: date, session_id: '', participants: 1 }))}
              hasWorkshop={event.has_workshop}
              noSessionsForDate={noSessionsForDate}
              sessionsDisabled={sessionsDisabled}
              sessionsStatus={sessionsStatus}
              sessions={sessions.map((session) => {
                // 1. 親で各枠の残席数と満席状態を計算し、表示部品へ渡す
                const remaining = session.max_participants - session.reserved_count
                return { session, remaining, full: remaining <= 0 }
              })}
              selectedSessionId={form.session_id}
              onSelectSession={(sessionId) => setForm((f) => ({ ...f, session_id: sessionId, participants: 1 }))}
              onRetrySessions={() => setSessionsRetry((n) => n + 1)}
              labelStyle={labelStyle}
              t={t}
            />

            {/* 参加人数・参加者情報の入力表示。値・判定・変更処理は親が管理する */}
            <ReserveCustomerFields
              uid={uid}
              participants={form.participants}
              name={form.name}
              email={form.email}
              phone={form.phone}
              bringPlant={form.bring_plant}
              bringPot={form.bring_pot}
              note={form.note}
              memberFilled={filledUserId !== null && autoFilledRef.current.size > 0}
              expectsSessions={expectsSessions}
              participantsDisabled={participantsDisabled}
              selectedSessionId={form.session_id}
              selectedRemaining={selectedRemaining}
              maxParticipants={RESERVE_MAX_PARTICIPANTS}
              nameMaxLength={INPUT_MAX_LENGTH.name}
              phoneMaxLength={INPUT_MAX_LENGTH.phone}
              noteMaxLength={INPUT_MAX_LENGTH.note}
              inputStyle={inputStyle}
              labelStyle={labelStyle}
              sectionLabel={sectionLabel}
              t={t}
              onParticipantsChange={(value) => set('participants', value)}
              onNameChange={(value) => set('name', value)}
              onEmailChange={(value) => set('email', value)}
              onPhoneChange={(value) => set('phone', value)}
              onBringPlantChange={(value) => set('bring_plant', value)}
              onBringPotChange={(value) => set('bring_pot', value)}
              onNoteChange={(value) => set('note', value)}
            />

            {/* 送信に失敗したときの案内 */}
            {status === 'error' && <p role="alert" style={{ color: '#c0392b', fontSize: 14, marginTop: 16, marginBottom: 0 }}>{errorMsg}</p>}

            {/* 予約ボタン（日付・時間枠がそろうまで薄く表示して押せない） */}
            <button
              type="submit"
              disabled={status === 'loading' || !canSubmit}
              style={{ width: '100%', padding: 16, background: '#1e3272', color: '#fff', border: 'none', fontSize: 16, letterSpacing: '0.04em', cursor: 'pointer', fontFamily: 'inherit', marginTop: 32, borderRadius: 4, opacity: !canSubmit ? 0.5 : 1 }}
            >
              {status === 'loading' ? t('送信中...', 'Submitting...') : t('予約する', 'Reserve')}
            </button>
            {/* まだ選んでいない項目の案内（枠の読み込み中・失敗のときは枠の欄に案内が出るのでここには出さない） */}
            {(needsDate || (needsSession && sessionsStatus === 'ok')) && (
              <p style={{ textAlign: 'center', fontSize: 12, color: '#c0392b', marginTop: 8 }}>
                {needsDate ? t('予約日を選択してください', 'Please select a date') : t('予約時間を選択してください', 'Please select a time')}
              </p>
            )}
          </form>
        )}
          </div>
        </div>
      </div>

    </>
  )
}
