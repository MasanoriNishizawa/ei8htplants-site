import { useEffect, useState } from 'react'
import { useNavigate, useParams, Link } from 'react-router-dom'
import { api, type EventBody, type SessionConflictBody } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { confirmLeaveIfDirty, useDirtyTracker, useUnsavedChanges } from '../layout/UnsavedChanges'
import EventBrandSelector from './EventBrandSelector'
import EventIdentityFields from './eventForm/EventIdentityFields'
import EventImagesField from './eventForm/EventImagesField'
import EventDailyTimesField from './eventForm/EventDailyTimesField'
import EventWorkshopField from './eventForm/EventWorkshopField'
import EventWorkshopDatesField from './eventForm/EventWorkshopDatesField'
import { formatJaMonthDayDow, listDates } from '../../../lib/localDate'
import { hasWsDateSelection } from '../../../lib/reserve/wsDates'
import { WS_DEFAULT_SESSION_CAPACITY } from '../../../lib/constants'
import { buildAutoSessions, hasTimeRange, moveItem, sortSessionsByTime, type SessionInput } from './eventTime'
import { formatSessionConflict, parseSessionConflicts } from './eventForm/sessionConflicts'
import {
  buildSessionsPayload,
  collapseToCommon,
  copySessionsWithoutId,
  effectiveWsDates,
  reconcileLoadedSessions,
  splitLoadedSessions,
  startDateSelection,
  wsScheduleSnapshot,
  type DailySessions,
  type WsDateMode,
} from './eventForm/wsSchedule'

/** エラーの帯の見た目（読み込み・保存の失敗で共通の赤い帯） */
const errorBoxStyle: React.CSSProperties = {
  color: '#c0392b', fontSize: 13, margin: 0, padding: '8px 14px',
  background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0',
}

/**
 * フォームの入力の値（日付・URL などは空文字で「未入力」を表す）
 * name: イベント名 / slug: URL スラッグ / start_date・end_date: 開始日・終了日（YYYY-MM-DD）/ time: 開催時間（「10:00〜17:00」）
 * location: 会場名 / booth_number: ブース番号 / address: 住所 / official_url: 公式サイト URL
 * brands: 販売ブランド（正式名）/ has_workshop: WS あり / ws_requires_reservation: WS は予約が必要
 * is_published: 公開するか（false は非公開。公開サイト・予約・sitemap に出ない）
 */
type FormState = {
  name: string; slug: string; start_date: string; end_date: string; time: string
  location: string; booth_number: string; address: string; official_url: string
  brands: string[]; has_workshop: boolean; ws_requires_reservation: boolean; is_published: boolean
}

/**
 * イベント名から URL スラッグを生成する（英小文字・数字・ハイフンのみ）
 * @param name - 変換するイベント名
 * @returns 生成したスラッグ文字列
 */
function toSlug(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/-+/g, '-').replace(/^-|-$/g, '')
}

/** 新規作成のときのフォームの初期値 */
const empty: FormState = {
  name: '', slug: '', start_date: '', end_date: '', time: '', location: '',
  booth_number: '', address: '', official_url: '',
  brands: [], has_workshop: false, ws_requires_reservation: true,
  // 新規作成は公開が既定
  is_published: true,
}

/**
 * イベントの新規作成・編集フォーム。画像アップロードや WS セッション管理も行うページ
 * URL: /admin/events/new（新規）・/admin/events/:id/edit（編集）
 * @returns イベントの入力フォーム
 */
export default function AdminEventForm() {
  /** URL の :id（編集のときだけある。新規作成では undefined） */
  const { id } = useParams()
  /** 保存後・キャンセルでイベント一覧へ戻るための画面移動の関数 */
  const navigate = useNavigate()
  /** フォームの入力の値 */
  const [form, setForm] = useState<FormState>(empty)
  /** 画像の URL（アップロード中は blob: のプレビュー URL が入る） */
  const [imageUrls, setImageUrls] = useState<string[]>([])
  /** WS セッションの入力（全日程で共通の枠） */
  const [sessions, setSessions] = useState<SessionInput[]>([])
  /** ワークショップの実施のしかた（'all': 全日程で共通の枠 / 'select': 実施する日を選ぶ。複数日・WS ありのときだけ効く） */
  const [wsDateMode, setWsDateMode] = useState<WsDateMode>('all')
  /** 「実施する日を選ぶ」で選んだ日（YYYY-MM-DD・昇順） */
  const [wsDates, setWsDates] = useState<string[]>([])
  /** 「実施する日を選ぶ」の日ごとの時間枠（日付 → 枠の入力） */
  const [dailySessions, setDailySessions] = useState<DailySessions>({})
  /** 保存中か */
  const [saving, setSaving] = useState(false)
  /** アップロード中の最初の画像の位置（null ならアップロード中でない。画面では「アップロード中かどうか」の判定にだけ使っている） */
  const [uploadingIdx, setUploadingIdx] = useState<number | null>(null)
  /** 複数日のイベントで「日ごとに異なる」開催時間を使うか */
  const [dailyTimesMode, setDailyTimesMode] = useState(false)
  /** 日付（YYYY-MM-DD）→ その日の開催時間 */
  const [dailyTimes, setDailyTimes] = useState<Record<string, string>>({})
  /** 編集時の読み込みの失敗の文言。読み込めていないまま保存すると空の内容で上書きするので、このときは保存できなくする */
  const [loadError, setLoadError] = useState('')
  /** 保存の失敗の文言 */
  const [saveError, setSaveError] = useState('')
  /** 予約が入っている日時を消そうとして保存が止まったとき（409）の案内と、移し先の無い予約の一覧（無ければ null） */
  const [saveConflicts, setSaveConflicts] = useState<SessionConflictBody | null>(null)
  /** 編集で開いたときに、実施日と枠の食い違いを補正した案内（無ければ空。あれば「保存し直してください」と出す） */
  const [loadNotices, setLoadNotices] = useState<string[]>([])
  /**
   * スラッグをイベント名に合わせて自動で作り直すかどうか
   * 新規作成では最初は true（名前を打つたびに作り直す）。スラッグ欄を手で編集したら false にし、以後は自動で変えない。
   * 編集では読み込んだイベントにスラッグがあれば false（既存のスラッグは変えない）、無ければ true にする
   */
  const [slugAuto, setSlugAuto] = useState(!id)

  /** 複数日のイベントか（開催時間を日ごとに分ける・WS の実施日を選ぶのは複数日のときだけ） */
  const isMultiDay = Boolean(form.start_date && form.end_date && form.end_date > form.start_date)
  /** 複数日のイベントの開催日の一覧（1 日のイベントでは空） */
  const eventDates = isMultiDay ? listDates(form.start_date, form.end_date) : []
  /** 「実施する日を選ぶ」が効いているか（WS あり・複数日・'select' のときだけ） */
  const wsSelectActive = form.has_workshop && isMultiDay && wsDateMode === 'select'
  /** 選んだ実施日のうち、今の開催期間に入っている日（開催期間を変えて外れた日は除く） */
  const activeWsDates = effectiveWsDates(wsDates, eventDates)

  /**
   * 未保存の変更の判定に使う入力欄の値一式（フォーム・画像・WS セッション・日ごとの開催時間・WS の実施日と日ごとの枠）。
   * 販売ブランドは選んだ順に意味が無いので、外して付け直しても「変更あり」にならないよう並べ替えて比べる
   */
  const editSnapshot = {
    form: { ...form, brands: [...form.brands].sort() }, imageUrls, sessions, dailyTimesMode, dailyTimes,
    ws: wsScheduleSnapshot(wsSelectActive, activeWsDates, dailySessions),
  }
  /**
   * 未保存の変更があるか。新規作成は空のフォームを基準にし、編集は読み込みが終わったところで基準を置く
   * （読み込み前・読み込み失敗のときは変更なしとして扱う）
   */
  const { isDirty, resetBaseline } = useDirtyTracker(
    editSnapshot,
    id ? null : {
      form: { ...empty, brands: [] as string[] }, imageUrls: [] as string[], sessions: [] as SessionInput[], dailyTimesMode: false, dailyTimes: {} as Record<string, string>,
      ws: wsScheduleSnapshot(false, [], {}),
    },
  )
  // 未保存の変更をサイドメニューの確認・再読み込みの確認（beforeunload）に使えるよう登録する。
  // 保存に成功したら一覧へ移り、この画面が閉じて登録も外れるので確認は出ない
  useUnsavedChanges(isDirty)

  // 編集時にイベント情報とWSセッション一覧を取得してフォームに反映する。失敗したらエラーを出して保存を止める
  // 画面を離れた・id が変わったあとに届いた応答は捨てる（cancelled）
  useEffect(() => {
    if (!id) return
    /** この読み込みが古くなった（画面を離れた・id が変わった）ら true */
    let cancelled = false
    setLoadError('')
    Promise.all([api.events.get(id), api.events.getSessions(id)]).then(([ev, sess]) => {
      if (cancelled) return
      /** 読み込んだイベントで作ったフォームの値 */
      const loadedForm: FormState = {
        name: ev.name, slug: ev.slug ?? '', start_date: ev.start_date, end_date: ev.end_date ?? '',
        time: ev.time ?? '', location: ev.location, booth_number: ev.booth_number ?? '',
        address: ev.address ?? '', official_url: ev.official_url ?? '',
        brands: ev.brands, has_workshop: ev.has_workshop,
        ws_requires_reservation: ev.ws_requires_reservation,
        // 項目が無い（古いデータ）は公開として扱う
        is_published: ev.is_published !== false,
      }
      /** 読み込んだ画像の URL */
      const loadedImages = ev.images.map((i) => i.url)
      /** 実施する日を選んでいるイベントか（WS あり・複数日・ws_dates あり） */
      const loadedSelect = hasWsDateSelection(ev)
      /** 時間枠を共通の枠（session_date なし）と日ごとの枠に分けたもの */
      const split = splitLoadedSessions(sess)
      /** 読み込んだ実施日（開催期間に入っている日だけ。全日程なら空） */
      const loadedWsDates = loadedSelect ? effectiveWsDates(ev.ws_dates ?? [], listDates(ev.start_date, ev.end_date)) : []
      /** 実施日の設定との食い違いを補正して、画面の形に振り分けた枠 */
      const reconciled = reconcileLoadedSessions(sess, loadedSelect, loadedWsDates)
      /** 読み込んだ日ごとの枠（全日程なら空） */
      const loadedDaily: DailySessions = reconciled.daily
      /** 読み込んだ WS セッション（全日程なら全部の枠、日を選ぶなら共通の枠だけ） */
      const loadedSessions: SessionInput[] = reconciled.common
      /**
       * 未保存の判定の基準にする、補正する前の値（補正があれば「変更あり」になり、保存し直すまで離れるときに確認が出る）
       * 日を選ぶ: 日ごとの枠はその日の枠だけ / 全日程: 読み込んだ全部の枠
       */
      const rawDaily: DailySessions = Object.fromEntries(loadedWsDates.map((d) => [d, split.daily[d] ?? []]))
      /** 補正する前の共通の枠 */
      const rawSessions: SessionInput[] = loadedSelect
        ? split.common
        : sess.map((s) => ({ id: s.id, time_label: s.time_label, max_participants: s.max_participants }))
      /** 日ごとの開催時間が保存されているか（あれば「日ごとに異なる」をオンにして開く） */
      const hasDailyTimes = !!ev.daily_times && Object.keys(ev.daily_times).length > 0
      /** 読み込んだ日ごとの開催時間 */
      const loadedDailyTimes = ev.daily_times ?? {}
      setForm(loadedForm)
      // 既存のスラッグがあるイベントは、名前を変えてもスラッグを変えない
      setSlugAuto(!ev.slug)
      setImageUrls(loadedImages)
      setSessions(loadedSessions)
      setDailyTimesMode(hasDailyTimes)
      setDailyTimes(loadedDailyTimes)
      // ws_dates があれば「実施する日を選ぶ」で開き、枠を日ごとに分けて出す
      setWsDateMode(loadedSelect ? 'select' : 'all')
      setWsDates(loadedWsDates)
      setDailySessions(loadedDaily)
      setLoadNotices(reconciled.notices)
      // 未保存の変更の判定の基準を、読み込んだ値（補正する前）にする
      resetBaseline({
        form: { ...loadedForm, brands: [...loadedForm.brands].sort() }, imageUrls: loadedImages, sessions: rawSessions, dailyTimesMode: hasDailyTimes, dailyTimes: loadedDailyTimes,
        ws: wsScheduleSnapshot(loadedSelect, loadedWsDates, rawDaily),
      })
    }).catch((e: unknown) => {
      if (cancelled) return
      setLoadError(failMessage('イベントの読み込みに失敗しました。ページを開き直してください', e))
    })
    return () => { cancelled = true }
    // resetBaseline は入力のたびに作り直されるが、読み込みは id が変わったときだけにする
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  /**
   * フォームの1項目を書き換える（項目名に合わない型の値は型チェックで弾く）
   * @param k - 項目名
   * @param v - 新しい値
   * @returns なし
   */
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }))

  /**
   * 複数画像を同時アップロードする。blobURLで即時プレビューを表示し、完了後に実URLへ差し替える
   * 終わったら（成功・失敗どちらでも）blob URL を revoke してメモリを返す（差し替え・取り除きのあとなので表示には使っていない）
   * 1. 選んだファイルごとに blob URL を作り、一覧の末尾に足してすぐ見せる
   * 2. まとめてアップロードし、blob URL を本当の URL に差し替える
   * 3. 失敗したら blob URL の分を一覧から取り除いて知らせる
   * 4. どちらでもアップロード中を戻し、blob URL を解放する
   * @param files - 選んだファイル
   * @returns なし
   */
  const handleImageFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    // 1. 仮のプレビュー
    /** 選んだファイルの配列 */
    const fileArray = Array.from(files)
    /** 足す画像の最初の位置 */
    const startIdx = imageUrls.filter(Boolean).length
    /** ファイルごとの仮の blob URL（fileArray と同じ順） */
    const blobs = fileArray.map((f) => URL.createObjectURL(f))
    setImageUrls((prev) => {
      // 既存の有効な URL の後ろに今回選択したファイルの仮 URL を追加する。
      const existing = prev.filter(Boolean)
      return [...existing, ...blobs]
    })
    setUploadingIdx(startIdx)
    try {
      // 2. アップロードと差し替え
      /** アップロードした画像の URL（fileArray と同じ順） */
      const uploaded = await Promise.all(fileArray.map((f) => api.upload(f)))
      setImageUrls((prev) => {
        // 仮 URL を保持した位置に、同じファイル順でサーバー URL を差し替える。
        const result = [...prev]
        blobs.forEach((blob, i) => {
          // 配列内で該当する仮 URL の位置を探し、アップロード結果で置き換える。
          const idx = result.indexOf(blob)
          if (idx !== -1) result[idx] = uploaded[i]
        })
        return result
      })
    } catch (err) {
      // 3. 失敗（1枚でも失敗したら、今回選んだ分はすべて外す）
      setImageUrls((prev) => prev.filter((u) => !blobs.includes(u)))
      alert(failMessage('画像のアップロードに失敗しました', err))
    } finally {
      // 4. 後片付け
      setUploadingIdx(null)
      blobs.forEach((b) => URL.revokeObjectURL(b))
    }
  }

  /**
   * 販売ブランドの選択を切り替える
   * @param b - ブランド名
   * @returns なし
   */
  const toggleBrand = (b: string) =>
    set('brands', form.brands.includes(b) ? form.brands.filter((x) => x !== b) : [...form.brands, b])

  /**
   * 空の WS セッションを1行足す（定員は WS_DEFAULT_SESSION_CAPACITY 名）
   * @returns なし
   */
  const addSession = () => setSessions((prev) => [...prev, { time_label: '', max_participants: WS_DEFAULT_SESSION_CAPACITY }])
  /**
   * WS セッションを1行消す
   * @param i - 消す行の位置
   * @returns なし
   */
  const removeSession = (i: number) => setSessions((prev) => prev.filter((_, j) => j !== i))
  /**
   * WS セッションの1項目を書き換える
   * @param i - 行の位置
   * @param key - 項目名
   * @param value - 新しい値
   * @returns なし
   */
  const setSession = (i: number, key: keyof SessionInput, value: string | number) =>
    setSessions((prev) => prev.map((s, j) => j === i ? { ...s, [key]: value } : s))

  /**
   * 開催時間の文字列から WS セッションを 1 時間刻みで自動生成する（作れなければ今のセッションのまま）
   * @returns なし
   */
  const autoSetSessions = () => {
    /** 開催時間から作った時間枠 */
    const generated = buildAutoSessions(form.time)
    if (generated.length > 0) setSessions(generated)
  }

  /**
   * 開始日・終了日を変えたときに、WS の実施日を新しい開催期間に合わせる
   * 1. 新しい期間が複数日なら、期間から外れた日を選択と日ごとの枠から外す
   * 2. 新しい期間が 1 日になったら「全日程」に戻し、最初に選んでいた日（その日を選んでいればその日）の枠を共通の枠にする
   * 3. 期間が正しくない途中の値（終了日が開始日より前）では何もしない
   * @param nextStart - 新しい開始日
   * @param nextEnd - 新しい終了日
   * @returns なし
   */
  const syncWsDatesToRange = (nextStart: string, nextEnd: string) => {
    if (wsDateMode !== 'select' || !nextStart) return
    /** 新しい開催期間の日付 */
    const nextDates = listDates(nextStart, nextEnd)
    if (nextDates.length > 1) {
      // 1. 外れた日を外す
      setWsDates((prev) => prev.filter((d) => nextDates.includes(d)))
      setDailySessions((prev) => Object.fromEntries(Object.entries(prev).filter(([d]) => nextDates.includes(d))))
    } else if (nextDates.length === 1) {
      // 2. 1 日のイベントになった
      /** 共通の枠の元にする日（残る 1 日を選んでいればその日、無ければ最初に選んでいた日） */
      const baseDates = activeWsDates.includes(nextDates[0]) ? [nextDates[0]] : activeWsDates
      setSessions(collapseToCommon(baseDates, dailySessions).sessions)
      setWsDateMode('all')
      setWsDates([])
      setDailySessions({})
    }
  }

  /**
   * ワークショップの実施のしかたを切り替える
   * - 全日程 → 日を選ぶ: 開催期間の全部の日を選んだ状態にし、各日に今の共通の枠をコピーする
   * - 日を選ぶ → 全日程: 最初に選んでいた日の枠を共通の枠にする。ほかの日の枠が消えるときは確認を出す
   * @param mode - 新しい実施のしかた
   * @returns なし
   */
  const changeWsDateMode = (mode: WsDateMode) => {
    if (mode === wsDateMode) return
    if (mode === 'select') {
      /** 全部の日を選び、共通の枠をコピーした初期値 */
      const init = startDateSelection(eventDates, sessions)
      setWsDates(init.wsDates)
      setDailySessions(init.dailySessions)
      setWsDateMode('select')
      return
    }
    /** 共通の枠にする枠と、消える枠の数 */
    const { sessions: nextCommon, lostCount } = collapseToCommon(activeWsDates, dailySessions)
    /** 共通の枠の元にする日（確認の文に出す） */
    const baseDate = activeWsDates[0]
    if (lostCount > 0 && !window.confirm(
      `全日程で実施に切り替えると、${baseDate ? formatJaMonthDayDow(baseDate) : '最初の日'}の枠を共通の枠にし、ほかの日の枠（${lostCount}件）は消えます。よろしいですか？`,
    )) return
    setSessions(nextCommon)
    setWsDateMode('all')
  }

  /**
   * 1 日分の時間枠を書き換える
   * @param date - 日付（YYYY-MM-DD）
   * @param update - 今の枠を受け取って新しい枠を返す関数
   * @returns なし
   */
  const updateDaySessions = (date: string, update: (list: SessionInput[]) => SessionInput[]) =>
    setDailySessions((prev) => ({ ...prev, [date]: update(prev[date] ?? []) }))

  /**
   * 実施日のチェックを切り替える（選んだ日は昇順に並べる。新しく選んだ日の枠は空から始める）
   * @param date - 日付（YYYY-MM-DD）
   * @param checked - 選ぶなら true
   * @returns なし
   */
  const toggleWsDate = (date: string, checked: boolean) => {
    setWsDates((prev) => checked ? [...new Set([...prev, date])].sort() : prev.filter((d) => d !== date))
    if (checked) updateDaySessions(date, (list) => list)
  }

  /**
   * その日の「自動設定」に使う開催時間（日ごとの開催時間があればその日の時間、無ければ共通の開催時間）
   * @param date - 日付（YYYY-MM-DD）
   * @returns 開催時間の文字列
   */
  const timeForDate = (date: string) => (dailyTimesMode && isMultiDay && dailyTimes[date]) ? dailyTimes[date] : form.time

  /**
   * その日の枠を開催時間から 1 時間刻みで作る（作れなければ今の枠のまま）
   * @param date - 日付（YYYY-MM-DD）
   * @returns なし
   */
  const autoSetDaySessions = (date: string) => {
    /** その日の開催時間から作った時間枠 */
    const generated = buildAutoSessions(timeForDate(date))
    if (generated.length > 0) updateDaySessions(date, () => generated)
  }

  /**
   * ほかの日の枠をその日にコピーする（id は外す）。その日に時間の入った枠があるときは置き換えてよいか確かめる
   * @param to - コピー先の日付
   * @param from - コピー元の日付
   * @returns なし
   */
  const copyDaySessions = (to: string, from: string) => {
    /** コピー先にすでにある、時間の入った枠の数 */
    const existing = (dailySessions[to] ?? []).filter((s) => s.time_label.trim()).length
    if (existing > 0 && !window.confirm(`${formatJaMonthDayDow(to)}の枠（${existing}件）を、${formatJaMonthDayDow(from)}の枠で置き換えます。よろしいですか？`)) return
    updateDaySessions(to, () => copySessionsWithoutId(dailySessions[from] ?? []))
  }

  /**
   * イベントを保存する
   * 1. 送る内容を作る（アップロード中の blob URL は除く）
   * 2. イベント本体と WS の時間枠を 1 回で送る（編集なら更新、新規なら作成）。
   *    サーバーは 1 つのトランザクションで保存し、既存の予約を新しい枠へ付け替える
   * 3. 一覧へ戻る。失敗したら画面に残ってエラーを出す（入力は残るので、もう一度押して再送できる）。
   *    予約が入っている日時を消そうとした 409 は、移し先の無い予約の一覧と予約の画面へのリンクを出す
   * @param e - フォームの submit イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (loadError) return
    // 0. 「実施する日を選ぶ」で 1 日も選んでいなければ保存しない
    if (wsSelectActive && activeWsDates.length === 0) {
      setSaveError('ワークショップを実施する日を1日以上選んでください')
      return
    }
    setSaving(true)
    setSaveError('')
    setSaveConflicts(null)
    // 1. 送る内容（日ごとの開催時間・WS の実施日は複数日のときだけ送る。
    //    時間枠は WS なしなら空にして全部消す。時間が空の行は送らない。日を選ぶなら日ごとの枠に session_date を付ける）
    /** 送る内容（イベント本体と時間枠） */
    const body: EventBody = {
      ...form,
      slug: form.slug || null,
      daily_times: (dailyTimesMode && isMultiDay) ? dailyTimes : null,
      ws_dates: wsSelectActive ? activeWsDates : null,
      sessions: buildSessionsPayload({
        hasWorkshop: form.has_workshop,
        selectActive: wsSelectActive,
        wsDates: activeWsDates,
        common: sessions,
        daily: dailySessions,
      }),
      image_urls: imageUrls.filter((u) => u && !u.startsWith('blob:')),
    }
    try {
      // 2. イベント本体と時間枠を 1 回で保存する
      if (id) {
        await api.events.update(id, body)
      } else {
        await api.events.create(body)
      }
      // 3. 一覧へ
      navigate('/admin/events')
    } catch (err) {
      // 予約が入っている日時を消そうとした（409）ときは、移し先の無い予約を一覧で出す（入力はそのまま残す）
      /** 409 の内容（それ以外のエラーは null） */
      const conflicts = parseSessionConflicts(err)
      if (conflicts) setSaveConflicts(conflicts)
      else setSaveError(failMessage('保存に失敗しました', err))
    } finally {
      setSaving(false)
    }
  }

  /** テキスト・日付・URL・セッションの入力欄の共通の見た目。横幅いっぱい */
  const inputStyle: React.CSSProperties = { width: '100%', padding: '10px 14px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 15, fontFamily: 'inherit', background: '#ffffff', boxSizing: 'border-box' }
  /** 項目名（label）の共通の見た目 */
  const labelStyle: React.CSSProperties = { display: 'block', marginBottom: 6, fontSize: 13, letterSpacing: 1, color: 'var(--c-body)' }

  return (
    <div style={{ maxWidth: 700 }}>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, marginBottom: 32 }}>
        {id ? 'イベント編集' : '新規イベント'}
      </h2>
      {/* 編集時の読み込みの失敗（このときは保存できない） */}
      {loadError && <p role="alert" style={{ ...errorBoxStyle, marginBottom: 20 }}>{loadError}</p>}
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
        {/* イベント名と URL スラッグの入力 UI を分離。値の加工と自動生成状態は親フォームが維持する */}
        <EventIdentityFields
          name={form.name}
          slug={form.slug}
          inputStyle={inputStyle}
          labelStyle={labelStyle}
          onNameChange={(value) => {
            set('name', value)
            if (slugAuto) set('slug', toSlug(value))
          }}
          onSlugChange={(value) => {
            set('slug', value.toLowerCase().replace(/[^a-z0-9-]/g, ''))
            // 手で編集したので、以後はイベント名に合わせて変えない
            setSlugAuto(false)
          }}
          onRegenerateSlug={() => {
            set('slug', toSlug(form.name))
            setSlugAuto(true)
          }}
        />
        {/* 開始日・終了日（2020 年より前は打ち間違いの可能性があるので確認の文字を赤くする） */}
        {/* スマホでは日付欄を縦に並べる（index.css の .admin-date-pair） */}
        <div className="admin-date-pair" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div>
            <label htmlFor="event-start-date" style={labelStyle}>開始日</label>
            <input id="event-start-date" required type="date" style={inputStyle} value={form.start_date}
              onChange={(e) => { set('start_date', e.target.value); syncWsDatesToRange(e.target.value, form.end_date) }} />
            {form.start_date && <span style={{ fontSize: 11, color: parseInt(form.start_date.slice(0, 4)) < 2020 ? '#c0392b' : '#8a9a7e', marginTop: 4, display: 'block' }}>確認: {form.start_date}</span>}
          </div>
          <div>
            <label htmlFor="event-end-date" style={labelStyle}>終了日</label>
            <input id="event-end-date" type="date" style={inputStyle} value={form.end_date}
              onChange={(e) => { set('end_date', e.target.value); syncWsDatesToRange(form.start_date, e.target.value) }} />
            {form.end_date && <span style={{ fontSize: 11, color: parseInt(form.end_date.slice(0, 4)) < 2020 ? '#c0392b' : '#8a9a7e', marginTop: 4, display: 'block' }}>確認: {form.end_date}</span>}
          </div>
        </div>
        {/* 開催時間欄の表示を分離し、日付計算と状態・初期値設定はフォーム側で管理する */}
        <EventDailyTimesField
          isMultiDay={isMultiDay}
          dates={eventDates}
          dailyTimesMode={dailyTimesMode}
          dailyTimes={dailyTimes}
          time={form.time}
          labelStyle={labelStyle}
          onDailyTimesModeChange={(enabled) => {
            setDailyTimesMode(enabled)
            // 日ごとの入力に切り替えたときは、各日を共通開催時間で初期化する。
            if (enabled) {
              /** 各日の日付 → 共通開催時間の初期値 */
              const initialDailyTimes: Record<string, string> = {}
              eventDates.forEach((date) => { initialDailyTimes[date] = form.time })
              setDailyTimes(initialDailyTimes)
            }
          }}
          onDailyTimeChange={(date, value) => setDailyTimes((previous) => ({ ...previous, [date]: value }))}
          onTimeChange={(value) => set('time', value)}
        />
        <div><label htmlFor="event-location" style={labelStyle}>会場名</label><input id="event-location" required style={inputStyle} value={form.location} onChange={(e) => set('location', e.target.value)} /></div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
          <div><label htmlFor="event-booth" style={labelStyle}>ブース番号</label><input id="event-booth" style={inputStyle} value={form.booth_number} onChange={(e) => set('booth_number', e.target.value)} /></div>
          <div><label htmlFor="event-address" style={labelStyle}>住所</label><input id="event-address" style={inputStyle} value={form.address} onChange={(e) => set('address', e.target.value)} /></div>
        </div>
        <div><label htmlFor="event-official-url" style={labelStyle}>公式サイトURL</label><input id="event-official-url" type="url" style={inputStyle} value={form.official_url} onChange={(e) => set('official_url', e.target.value)} /></div>
        {/* 公開／非公開の切り替え（オフにすると公開サイト・予約・sitemap に出ず、管理画面だけで見える） */}
        <div>
          <label htmlFor="event-published" style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, cursor: 'pointer' }}>
            <input id="event-published" type="checkbox" checked={form.is_published} onChange={(e) => set('is_published', e.target.checked)} />
            公開する
          </label>
          <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--c-muted)' }}>
            オフにすると非公開になり、公開サイトには表示されません
          </p>
        </div>
        {/* 販売ブランド欄の表示を分離し、選択状態と切り替え処理はフォーム側で管理する */}
        <EventBrandSelector selectedBrands={form.brands} labelStyle={labelStyle} onToggle={toggleBrand} />
        {/* 画像の表示欄を分離し、画像 state とアップロード処理はフォーム側で管理する */}
        <EventImagesField
          imageUrls={imageUrls}
          uploadingIdx={uploadingIdx}
          onAddFiles={handleImageFiles}
          onRemoveImage={(index) => setImageUrls((prev) => prev.filter((_, i) => i !== index))}
          labelStyle={labelStyle}
        />

        {/* ワークショップ欄を表示コンポーネントへ分離し、状態・自動生成・保存は親フォームに残す */}
        <EventWorkshopField
          hasWorkshop={form.has_workshop}
          requiresReservation={form.ws_requires_reservation}
          sessions={sessions}
          canAutoSetSessions={hasTimeRange(form.time)}
          labelStyle={labelStyle}
          inputStyle={inputStyle}
          onWorkshopChange={(value) => set('has_workshop', value)}
          onReservationChange={(value) => set('ws_requires_reservation', value)}
          onAddSession={addSession}
          onAutoSetSessions={autoSetSessions}
          onRemoveSession={removeSession}
          onSessionChange={setSession}
          onMoveSession={(index, direction) => setSessions((prev) => moveItem(prev, index, direction))}
          onSortSessions={() => setSessions((prev) => sortSessionsByTime(prev) ?? prev)}
          canSelectDates={isMultiDay}
          wsDateMode={wsDateMode}
          onWsDateModeChange={changeWsDateMode}
          dateSessionsEditor={
            <EventWorkshopDatesField
              eventDates={eventDates}
              selectedDates={activeWsDates}
              dailySessions={dailySessions}
              canAutoSet={(date) => hasTimeRange(timeForDate(date))}
              labelStyle={labelStyle}
              inputStyle={inputStyle}
              onToggleDate={toggleWsDate}
              onAddSession={(date) => updateDaySessions(date, (list) => [...list, { time_label: '', max_participants: WS_DEFAULT_SESSION_CAPACITY }])}
              onAutoSetSessions={autoSetDaySessions}
              onCopySessions={copyDaySessions}
              onRemoveSession={(date, index) => updateDaySessions(date, (list) => list.filter((_, j) => j !== index))}
              onSessionChange={(date, index, key, value) => updateDaySessions(date, (list) => list.map((s, j) => j === index ? { ...s, [key]: value } : s))}
              onMoveSession={(date, index, direction) => updateDaySessions(date, (list) => moveItem(list, index, direction))}
              onSortSessions={(date) => updateDaySessions(date, (list) => sortSessionsByTime(list) ?? list)}
            />
          }
        />

        {/* 編集で開いたときに、実施日と枠の食い違いを補正した案内（保存し直してもらう） */}
        {loadNotices.length > 0 && (
          <div role="status" style={{ /* 注意の黄色い帯 */ fontSize: 13, padding: '10px 14px', background: '#fff8e6', border: '1px solid #f0d58c', borderRadius: 4, color: 'var(--c-body)', lineHeight: 1.7 }}>
            {loadNotices.map((n) => <p key={n} style={{ margin: '0 0 4px' }}>{n}</p>)}
            <p style={{ margin: 0, fontWeight: 500 }}>内容を確かめて、保存し直してください。</p>
          </div>
        )}

        {/* 保存の失敗 */}
        {saveError && <p role="alert" style={errorBoxStyle}>{saveError}</p>}

        {/* 予約が入っている日時を消そうとして保存が止まったとき: 案内・移し先の無い予約の一覧・予約の画面へのリンク */}
        {saveConflicts && (
          <div role="alert" style={{ ...errorBoxStyle, lineHeight: 1.7 }}>
            <p style={{ margin: '0 0 6px' }}>{saveConflicts.detail}</p>
            {saveConflicts.conflicts.length > 0 && (
              <ul style={{ margin: '0 0 6px', paddingLeft: 20 }}>
                {saveConflicts.conflicts.map((c) => (
                  <li key={`${c.date ?? ''}-${c.time_label ?? ''}`}>{formatSessionConflict(c)}</li>
                ))}
              </ul>
            )}
            {id && (
              // 入力を残したまま確かめられるよう、予約の画面は別のタブで開く
              <Link
                to={`/admin/events/${id}/reservations`}
                state={{ from: `/admin/events/${id}/edit` }}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: '#c0392b', textDecoration: 'underline' }}
              >
                このイベントの予約を見る（別のタブ）
              </Link>
            )}
          </div>
        )}

        {/* 保存（保存中・アップロード中・読み込み失敗のときは押せない）とキャンセル */}
        <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
          <button type="submit" disabled={saving || uploadingIdx !== null || !!loadError} style={{ padding: '12px 32px', background: 'var(--c-ink)', color: '#fff', border: 'none', borderRadius: 4, fontSize: 15, cursor: saving || uploadingIdx !== null ? 'default' : 'pointer', opacity: saving || uploadingIdx !== null ? 0.6 : 1 }}>
            {saving ? '保存中...' : uploadingIdx !== null ? 'アップロード中...' : '保存する'}
          </button>
          <button type="button" onClick={() => { if (confirmLeaveIfDirty(isDirty)) navigate('/admin/events') }} style={{ padding: '12px 24px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 15, background: 'none', cursor: 'pointer' }}>
            キャンセル
          </button>
        </div>
        {/* 編集モード（id あり）のみ管理情報画面へのリンクを表示する */}
        {id && (
          <div style={{ marginTop: 16 }}>
            <Link
              to={`/admin/events/${id}/admin-info`}
              state={{ from: `/admin/events/${id}/edit` }}
              onClick={(e) => { if (!confirmLeaveIfDirty(isDirty)) e.preventDefault() }}
              style={{
                display: 'inline-block',
                padding: '10px 20px',
                border: '1px solid #dddde8',
                borderRadius: 4,
                fontSize: 14,
                color: 'var(--c-body)',
                textDecoration: 'none',
                background: '#ffffff',
              }}
            >
              管理情報を編集
            </Link>
          </div>
        )}
      </form>
    </div>
  )
}
