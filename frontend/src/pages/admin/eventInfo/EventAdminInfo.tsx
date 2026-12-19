import { useEffect, useState } from 'react'
import { useParams, Link, useLocation, useNavigate } from 'react-router-dom'
import { api, type Event, type EventAdminInfo, type EventFinances, type EventFinancesBody } from '../../../lib/api/api'
import { SectionBox } from './AdminInfoParts'
import EventAdminInfoDateTimeField from './EventAdminInfoDateTimeField'
import EventAdminInfoStayBoothFields from './EventAdminInfoStayBoothFields'
import EventAdminInfoGuidelinesSection from './EventAdminInfoGuidelinesSection'
import EventAdminInfoNotesAndActions from './EventAdminInfoNotesAndActions'
import { useEventAdminInfoGuidelinesImages } from './useEventAdminInfoGuidelinesImages'
import { confirmLeaveIfDirty, dirtySnapshotJson, useUnsavedChanges } from '../layout/UnsavedChanges'

/** フォームの初期値。全フィールドを null/false で初期化する */
const BLANK: EventAdminInfo = {
  carry_in_time: null,
  carry_in_end_time: null,
  carry_out_time: null,
  carry_out_end_time: null,
  hotel_name: null,
  hotel_fee: null,
  booth_fee: null,
  booth_size: null,
  booth_fee_pay_method: null,
  booth_fee_due: null,
  booth_fee_paid: false,
  notes: null,
  guidelines_text: null,
  guidelines_image_urls: [],
}

/**
 * 収支 API の取得結果から、保存 API に送る項目だけを取り出す
 * @param fin - getFinances で取得した収支データ（id・event_id などを含む）
 * @returns saveFinances に渡せる収支の入力項目
 */
function toFinanceBody(fin: EventFinances): EventFinancesBody {
  return {
    sales: fin.sales,
    booth_fee: fin.booth_fee,
    distance: fin.distance,
    gas_price: fin.gas_price,
    expressway_toll: fin.expressway_toll,
    accommodation: fin.accommodation,
    ws_participants: fin.ws_participants,
    // 古い行では null のことがあり、そのまま送るとサーバーの入力チェック（bool）で弾かれるため false で補う
    payment_flag: fin.payment_flag ?? false,
    ws_payment_done: fin.ws_payment_done ?? false,
    other_expenses: fin.other_expenses,
    other_expenses_note: fin.other_expenses_note,
    notes: fin.notes,
  }
}

/** 搬入・搬出の日時を日付・時・分に分けた値（画面の入力欄の単位） */
interface DateTimeParts {
  /** 日付 "YYYY-MM-DD"。未入力なら空文字 */
  date: string
  /** 時 "HH"。未入力なら空文字 */
  hour: string
  /** 分 "MM"。未入力なら空文字 */
  min: string
}

/** 搬入・搬出の終了時刻を時・分に分けた値（画面の入力欄の単位） */
interface EndTimeParts {
  /** 終了の時 "HH"。未選択なら空文字 */
  hour: string
  /** 終了の分 "MM"。未選択なら空文字 */
  min: string
}

/** 未保存の変更を判定するために比べる、入力欄の値一式 */
interface EditSnapshot {
  /** 管理情報フォームの値 */
  form: EventAdminInfo
  /** 搬入日時の入力欄（日付だけ入れた途中の状態も変更として扱うため、form とは別に持つ） */
  carryIn: DateTimeParts
  /** 搬出日時の入力欄 */
  carryOut: DateTimeParts
  /** 搬入の終了時刻の入力欄（片方だけ選んだ途中の状態も変更として扱う） */
  carryInEnd: EndTimeParts
  /** 搬出の終了時刻の入力欄 */
  carryOutEnd: EndTimeParts
}

/**
 * 終了時刻 "HH:MM" を時・分に分ける
 * @param value - 終了時刻（null・undefined なら全部空）
 * @returns 時・分
 */
function splitEndTime(value: string | null | undefined): EndTimeParts {
  if (!value) return { hour: '', min: '' }
  /** 時と分（秒がついていても捨てる） */
  const [h, m] = value.split(':')
  return { hour: h ?? '', min: m ? m.slice(0, 2) : '' }
}

/**
 * 開始日時と終了の入力欄を検証し、保存を止めるべきならメッセージを返す
 * @param label - 項目名（"搬入" または "搬出"）
 * @param start - 開始の日付・時・分
 * @param end - 終了の時・分
 * @param startValue - 実際に保存で送る開始の日時の文字列（古いデータでは "9:00" のように形が崩れていることがある）
 * @returns 問題があればエラーメッセージ、なければ null
 */
function validateEndTime(
  label: string,
  start: DateTimeParts,
  end: EndTimeParts,
  startValue: string | null | undefined,
): string | null {
  // 1. 終了が空なら任意項目なので問題なし
  if (!end.hour && !end.min) return null
  // 2. 終了の時・分の片方だけ選んでいる
  if (!end.hour || !end.min) return `${label}の終了時刻は、時と分の両方を選んでください。`
  // 3. 開始の日時が揃っていない
  if (!start.date || !start.hour || !start.min) return `${label}の終了時刻を入れるときは、開始の日付・時・分も入力してください。`
  // 4. 実際に送る開始の日時が正しい形・実在する日時か（サーバーも同じ確認をして 422 を返すため、先に分かる言葉で止める）
  //    前後の比較より先に見る（"T9:00" のような崩れた形だと、比較で「開始より後に」と的外れな案内になるため）
  if (!isValidStartDateTime(startValue)) return `${label}の開始の日時が正しくありません。開始の日付・時・分を選び直してください。`
  // 5. 終了が開始以下（"HH:MM" は文字列のまま比べて大小が合う）
  if (`${end.hour}:${end.min}` <= `${start.hour}:${start.min}`) return `${label}の終了時刻は、開始より後の時刻にしてください。`
  return null
}

/**
 * 開始の日時が "YYYY-MM-DDTHH:MM"（秒つきも可）の形で、実在する日時かどうか
 * 例: '2026-10-24T09:00' → true、'9:00'・'2026-02-30T09:00'・'2026-10-24T09:60' → false
 * @param value - 開始の日時の文字列
 * @returns 正しい形で実在する日時なら true
 */
function isValidStartDateTime(value: string | null | undefined): boolean {
  if (!value) return false
  // 1. 形を文字列全体で確かめ、年・月・日・時・分を取り出す
  /** 照合結果（1〜5 番目が年・月・日・時・分） */
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::[0-5]\d)?$/.exec(value)
  if (!m) return false
  /** 年・月・日・時・分の数値 */
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number)
  if (h > 23 || mi > 59) return false
  // 2. 日付が実在するか（2/30 などは Date が翌月に繰り上げるので、元の値と比べて見分ける）
  /** 年月日から作った日付 */
  const date = new Date(y, mo - 1, d)
  return date.getFullYear() === y && date.getMonth() === mo - 1 && date.getDate() === d
}

/**
 * "YYYY-MM-DDTHH:MM" 形式の日時を日付・時・分に分ける
 * @param value - 日時文字列（null・undefined なら全部空）
 * @returns 日付・時・分
 */
function splitDateTime(value: string | null | undefined): DateTimeParts {
  if (!value) return { date: '', hour: '', min: '' }
  /** 日付と時刻の区切りの「T」の位置（無ければ -1） */
  const sepIdx = value.indexOf('T')
  /** 日付の部分 */
  const date = sepIdx !== -1 ? value.slice(0, sepIdx) : ''
  /** 時刻の部分（"HH:MM" や "HH:MM:SS"） */
  const timePart = sepIdx !== -1 ? value.slice(sepIdx + 1) : ''
  /** 時と分（秒は捨てる） */
  const [h, m] = timePart.split(':')
  return { date, hour: h ?? '', min: m ? m.slice(0, 2) : '' }
}

/**
 * イベント管理情報（搬入・搬出・宿泊・出店料・出店要項・メモ）を入力・保存するページ
 * URL: /admin/events/:id/admin-info/edit
 * 確認画面（/admin/events/:id/admin-info）の「編集」ボタンから開き、保存に成功したら確認画面へ戻る
 * @returns 管理情報の入力フォーム（と出店要項の画像の拡大表示）
 */
export default function EventAdminInfo() {
  /** URL の :id（対象のイベントの id） */
  const { id } = useParams<{ id: string }>()
  /** 今の画面の場所（state.from を読むため） */
  const location = useLocation()
  /** 保存後に確認画面へ戻るための画面移動の関数 */
  const navigate = useNavigate()
  /** 確認画面に来たときの遷移元（イベント一覧など）。確認画面へ戻るときにそのまま引き継ぎ、確認画面の「← 戻る」が元の画面に戻れるようにする */
  const viewFrom: string | undefined = (location.state as { from?: string } | null)?.from
  /** 確認画面の URL。「← 戻る」と保存後の遷移先 */
  const viewPath = `/admin/events/${id ?? ''}/admin-info`

  /** 対象のイベント（見出しのイベント名・開始日に使う） */
  const [event, setEvent] = useState<Event | null>(null)
  /** 管理情報の入力（保存する値） */
  const [form, setForm] = useState<EventAdminInfo>(BLANK)
  /** 読み込み中なら true */
  const [loading, setLoading] = useState(true)
  /** 保存中なら true */
  const [saving, setSaving] = useState(false)
  /** 読み込み・保存エラーのメッセージ。null なら非表示 */
  const [error, setError] = useState<string | null>(null)
  /** 読み込みに失敗したかどうか。true の間は保存できなくする（空のフォームで搬入・宿泊・出店要項などを上書きしないため） */
  const [loadFailed, setLoadFailed] = useState(false)

  /**
   * 出店要項画像 URL の機能更新を受け取り、ほかの管理情報を保ったまま親フォームへ反映する。
   * @param update - 現在の画像 URL 一覧から次の一覧を作る関数
   * @returns なし。更新結果は親フォームの state に反映される
   */
  const updateGuidelineImageUrls = (update: (urls: string[]) => string[]) => {
    setForm((previous) => ({
      ...previous,
      guidelines_image_urls: update(previous.guidelines_image_urls ?? []),
    }))
  }
  /** 出店要項画像の一時状態と操作。URL一覧自体は親フォームが所有する */
  const guidelineImageState = useEventAdminInfoGuidelinesImages({
    updateImageUrls: updateGuidelineImageUrls,
    uploadFile: (file) => api.upload(file),
  })

  // 搬入日時を日付・時・分に分けて管理するローカル state（EventAdminInfo 型には含まれない）
  /** 搬入の日付 "YYYY-MM-DD"（未入力は空文字） */
  const [carryInDate, setCarryInDate] = useState<string>('')
  /** 搬入の時 "HH"（未選択は空文字） */
  const [carryInHour, setCarryInHour] = useState<string>('')
  /** 搬入の分 "MM"（未選択は空文字） */
  const [carryInMin, setCarryInMin] = useState<string>('')
  // 搬出日時を日付・時・分に分けて管理するローカル state（EventAdminInfo 型には含まれない）
  /** 搬出の日付 "YYYY-MM-DD"（未入力は空文字） */
  const [carryOutDate, setCarryOutDate] = useState<string>('')
  /** 搬出の時 "HH"（未選択は空文字） */
  const [carryOutHour, setCarryOutHour] = useState<string>('')
  /** 搬出の分 "MM"（未選択は空文字） */
  const [carryOutMin, setCarryOutMin] = useState<string>('')
  /** 搬入の終了の時 "HH"（未選択は空文字） */
  const [carryInEndHour, setCarryInEndHour] = useState<string>('')
  /** 搬入の終了の分 "MM"（未選択は空文字） */
  const [carryInEndMin, setCarryInEndMin] = useState<string>('')
  /** 搬出の終了の時 "HH"（未選択は空文字） */
  const [carryOutEndHour, setCarryOutEndHour] = useState<string>('')
  /** 搬出の終了の分 "MM"（未選択は空文字） */
  const [carryOutEndMin, setCarryOutEndMin] = useState<string>('')

  /**
   * 読み込み直後の入力欄の値（dirtySnapshotJson で JSON 文字列にした写し。'' と null は同じ扱い）。今の値と比べて未保存の変更があるかを判定する。
   * 判定を描画中に行うため、ref ではなく state で持つ（描画中に ref を読むと更新が画面に反映されないことがある）。
   * 読み込み前・読み込み失敗時は null（変更なしとして扱う）
   */
  const [initialSnapshot, setInitialSnapshot] = useState<string | null>(null)
  // 1. イベント情報・管理情報・収支データを並行取得してフォームに反映する
  useEffect(() => {
    if (!id) return
    Promise.all([
      api.events.get(id),
      api.events.getAdminInfo(id),
      api.events.getFinances(id),
    ]).then(([ev, info, fin]) => {
      setEvent(ev)
      // 1-1. 収支の出店料・宿泊費を、管理情報が未入力のときの初期値に使う
      /** 収支の入力項目 */
      const finBody = toFinanceBody(fin)
      /** 読み込んだ値で作ったフォームの初期値 */
      const loadedForm: EventAdminInfo = {
        carry_in_time: info.carry_in_time ?? null,
        carry_out_time: info.carry_out_time ?? null,
        // 終了時刻は後から追加した項目のため、既存データでは undefined のことがある
        carry_in_end_time: info.carry_in_end_time ?? null,
        carry_out_end_time: info.carry_out_end_time ?? null,
        hotel_name: info.hotel_name ?? null,
        // 管理情報に値がなければ収支の出店料を初期値として使う
        booth_fee: info.booth_fee ?? (finBody.booth_fee !== 0 ? finBody.booth_fee : null),
        // ブースサイズは後から追加した項目のため、既存データでは undefined のことがある
        booth_size: info.booth_size ?? null,
        booth_fee_pay_method: info.booth_fee_pay_method ?? null,
        booth_fee_due: info.booth_fee_due ?? null,
        booth_fee_paid: info.booth_fee_paid ?? false,
        // 管理情報に値がなければ収支の宿泊費を初期値として使う
        hotel_fee: info.hotel_fee ?? (finBody.accommodation !== 0 ? finBody.accommodation : null),
        notes: info.notes ?? null,
        // 出店要項は後から追加した項目のため、既存データでは undefined のことがある
        guidelines_text: info.guidelines_text ?? null,
        guidelines_image_urls: info.guidelines_image_urls ?? [],
      }
      // 1-2. 搬入・搬出日時を YYYY-MM-DDTHH:MM 形式から日付・時・分に分割する
      /** 搬入日時の日付・時・分 */
      const carryIn = splitDateTime(info.carry_in_time)
      /** 搬出日時の日付・時・分 */
      const carryOut = splitDateTime(info.carry_out_time)
      /** 搬入・搬出の終了時刻の時・分 */
      const carryInEnd = splitEndTime(info.carry_in_end_time)
      const carryOutEnd = splitEndTime(info.carry_out_end_time)

      // 1-3. フォームと入力欄に反映する
      setForm(loadedForm)
      setCarryInDate(carryIn.date); setCarryInHour(carryIn.hour); setCarryInMin(carryIn.min)
      setCarryOutDate(carryOut.date); setCarryOutHour(carryOut.hour); setCarryOutMin(carryOut.min)
      setCarryInEndHour(carryInEnd.hour); setCarryInEndMin(carryInEnd.min)
      setCarryOutEndHour(carryOutEnd.hour); setCarryOutEndMin(carryOutEnd.min)

      // 1-4. 未保存の変更の判定に使うため、読み込み直後の値を写しておく
      /** 読み込み直後の入力欄の値一式 */
      const snapshot: EditSnapshot = { form: loadedForm, carryIn, carryOut, carryInEnd, carryOutEnd }
      setInitialSnapshot(dirtySnapshotJson(snapshot))
    }).catch(() => {
      // 読み込み失敗時にエラーメッセージを表示し、保存を止める
      setError('データの読み込みに失敗しました。ページを再読み込みしてください。')
      setLoadFailed(true)
    }).finally(() => setLoading(false))
  }, [id])

  /** 今の入力欄の値一式（読み込み直後の写しと同じ形） */
  const currentSnapshot: EditSnapshot = {
    form,
    carryIn: { date: carryInDate, hour: carryInHour, min: carryInMin },
    carryOut: { date: carryOutDate, hour: carryOutHour, min: carryOutMin },
    carryInEnd: { hour: carryInEndHour, min: carryInEndMin },
    carryOutEnd: { hour: carryOutEndHour, min: carryOutEndMin },
  }
  /** 読み込み直後から入力が変わっていて、まだ保存していないかどうか（戻るときの確認・注意表示・beforeunload に使う） */
  const isDirty: boolean = initialSnapshot !== null && dirtySnapshotJson(currentSnapshot) !== initialSnapshot

  // 2. 未保存の変更があることを管理画面（AdminLayout）に登録する。
  //    サイドメニューで別の画面へ移るときの確認と、再読み込み・タブを閉じるときのブラウザの確認（beforeunload）に使う
  useUnsavedChanges(isDirty)

  /**
   * フォームの特定フィールドを更新するヘルパー
   * @param key - 更新するフィールド名
   * @param value - 新しい値
   * @returns 戻り値なし。
   */
  const set = <K extends keyof EventAdminInfo>(key: K, value: EventAdminInfo[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }))
  }

  /**
   * 日付・時・分を結合して carry_in_time / carry_out_time に保存する値を返す
   * 3つすべて入力されている場合のみ YYYY-MM-DDTHH:MM 形式の文字列を返し、1つでも欠けていれば null を返す
   * @param date - YYYY-MM-DD 形式の日付文字列
   * @param hour - HH 形式の時文字列
   * @param min - MM 形式の分文字列
   * @returns YYYY-MM-DDTHH:MM 形式の文字列、または null
   */
  const combineDateTime = (date: string, hour: string, min: string): string | null => {
    if (date && hour && min) return `${date}T${hour}:${min}`
    return null
  }

  /**
   * 終了の時・分を結合して carry_in_end_time / carry_out_end_time に保存する値を返す
   * 時・分の両方が選ばれている場合のみ HH:MM 形式の文字列を返し、それ以外は null を返す
   * @param hour - HH 形式の時文字列
   * @param min - MM 形式の分文字列
   * @returns HH:MM 形式の文字列、または null
   */
  const combineEndTime = (hour: string, min: string): string | null => {
    if (hour && min) return `${hour}:${min}`
    return null
  }

  /**
   * 3. 保存ボタン押下時の処理
   * 管理情報を保存し、収支の出店料・宿泊費も同じ値にそろえてから確認画面へ戻る（手順は中のコメント 1〜4）
   * 途中で失敗したら画面に残り、文言を出す（管理情報だけ保存済みで収支は古いまま、ということもありうる）
   * @param e - フォームの送信イベント
   * @returns 戻り値なし。
   */
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    // 読み込みに失敗した画面では保存しない（空のフォームで既存の管理情報と収支を上書きしてしまうため）
    if (!id || loadFailed) return
    // 終了時刻の入力チェック（問題があれば保存せず、エラー表示に出す）
    const endError =
      validateEndTime('搬入', { date: carryInDate, hour: carryInHour, min: carryInMin }, { hour: carryInEndHour, min: carryInEndMin }, form.carry_in_time)
      ?? validateEndTime('搬出', { date: carryOutDate, hour: carryOutHour, min: carryOutMin }, { hour: carryOutEndHour, min: carryOutEndMin }, form.carry_out_time)
    if (endError) {
      setError(endError)
      return
    }
    setSaving(true)
    setError(null)
    try {
      // 1. 管理情報を保存する
      await api.events.saveAdminInfo(id, form)
      // 2. 収支の最新の内容を読み直す。
      //    画面を開いた時点の内容を使うと、その後に収支画面で保存した売上などを
      //    古い内容で上書きして消してしまうため、保存の直前に取り直す
      /** 保存直前の収支 */
      const latestFin = toFinanceBody(await api.events.getFinances(id))
      // 3. 収支の出店料・宿泊費だけを管理情報の値に置き換えて保存する（ほかの項目は最新の内容のまま）
      await api.events.saveFinances(id, {
        ...latestFin,
        booth_fee: form.booth_fee ?? 0,
        accommodation: form.hotel_fee ?? 0,
      })
      // 4. 確認画面へ戻る。確認画面では state.saved を見て「保存しました」を表示し、from で元の画面への「← 戻る」を保つ。
      //    replace にして編集画面の履歴を確認画面で置き換え、確認画面でブラウザの戻るを押すと一覧などの元の画面へ戻れるようにする
      navigate(viewPath, { replace: true, state: { from: viewFrom, saved: true } })
    } catch {
      // 保存失敗時にエラーメッセージを表示する
      setError('保存に失敗しました。もう一度お試しください。')
    } finally {
      setSaving(false)
    }
  }

  /** 出店要項の画像 URL 一覧（既存データで undefined のときは空配列として扱う） */
  const guidelineImages: string[] = form.guidelines_image_urls ?? []
  /** 出店要項画像の操作状態。保存ボタンの制御にも使う */
  const { fileInputRef, uploadProgress, uploadError, viewerIndex, uploading } = guidelineImageState

  /** テキスト・数値・日付・select・文章の入力欄の共通の見た目。横幅いっぱい */
  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '10px 14px',
    border: '1px solid #dddde8',
    borderRadius: 4,
    fontSize: 15,
    fontFamily: 'inherit',
    background: '#ffffff',
    boxSizing: 'border-box',
  }

  /** 入力欄の上の項目名の見た目 */
  const labelStyle: React.CSSProperties = {
    display: 'block',
    marginBottom: 6,
    fontSize: 13,
    letterSpacing: 1,
    color: 'var(--c-body)',
  }

  // 読み込みが終わるまでは案内だけ出す
  if (loading) return <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>

  return (
    <>
    {/* 読み込み・保存エラーを画面上部に表示する */}
    {error && (
      <p style={{ color: '#c0392b', background: '#fdf2f2', border: '1px solid #f5c6cb', borderRadius: 4, padding: '12px 16px', marginBottom: 16, fontSize: 14 }}>
        {error}
      </p>
    )}
    <div style={{ maxWidth: 580 }}>
      {/* 戻るリンク（確認画面へ）。上下に余白を持たせてスマホでもタップしやすくする。
          replace で編集画面の履歴を確認画面に置き換え、確認画面でブラウザの戻るを押すと元の画面（一覧など）へ戻れるようにする */}
      <div style={{ marginBottom: 12 }}>
        <Link
          to={viewPath}
          state={{ from: viewFrom }}
          replace
          onClick={(e) => {
            // 保存していない入力があるまま戻ると変更が消えるため、確認してから戻る（ほかの編集画面と同じ文言）
            if (!confirmLeaveIfDirty(isDirty)) e.preventDefault()
          }}
          style={{ display: 'inline-block', padding: '12px 0', fontSize: 13, color: 'var(--c-muted)', textDecoration: 'none' }}
        >
          &larr; 戻る
        </Link>
      </div>

      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, marginBottom: 4 }}>
        イベント管理情報
      </h2>
      {/* イベント名と開始日 */}
      {event && (
        <p style={{ fontSize: 14, color: 'var(--c-muted)', marginBottom: 28 }}>
          {event.name} &mdash; {event.start_date}
        </p>
      )}

      <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>

        {/* 搬入・搬出 */}
        <SectionBox label="搬入・搬出" hint="日付・時・分をすべて入力した場合のみ保存されます。終了時刻は任意です">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <EventAdminInfoDateTimeField
              id="carry-in-date"
              label="搬入日時"
              date={carryInDate}
              hour={carryInHour}
              minute={carryInMin}
              endHour={carryInEndHour}
              endMinute={carryInEndMin}
              hourLabel="搬入の時"
              minuteLabel="搬入の分"
              endHourLabel="搬入の終了の時"
              endMinuteLabel="搬入の終了の分"
              inputStyle={inputStyle}
              labelStyle={labelStyle}
              onDateChange={(value) => {
                setCarryInDate(value)
                set('carry_in_time', combineDateTime(value, carryInHour, carryInMin))
              }}
              onHourChange={(value) => {
                setCarryInHour(value)
                set('carry_in_time', combineDateTime(carryInDate, value, carryInMin))
              }}
              onMinuteChange={(value) => {
                setCarryInMin(value)
                set('carry_in_time', combineDateTime(carryInDate, carryInHour, value))
              }}
              onEndHourChange={(value) => {
                setCarryInEndHour(value)
                set('carry_in_end_time', combineEndTime(value, carryInEndMin))
              }}
              onEndMinuteChange={(value) => {
                setCarryInEndMin(value)
                set('carry_in_end_time', combineEndTime(carryInEndHour, value))
              }}
            />
            <EventAdminInfoDateTimeField
              id="carry-out-date"
              label="搬出日時"
              date={carryOutDate}
              hour={carryOutHour}
              minute={carryOutMin}
              endHour={carryOutEndHour}
              endMinute={carryOutEndMin}
              hourLabel="搬出の時"
              minuteLabel="搬出の分"
              endHourLabel="搬出の終了の時"
              endMinuteLabel="搬出の終了の分"
              inputStyle={inputStyle}
              labelStyle={labelStyle}
              onDateChange={(value) => {
                setCarryOutDate(value)
                set('carry_out_time', combineDateTime(value, carryOutHour, carryOutMin))
              }}
              onHourChange={(value) => {
                setCarryOutHour(value)
                set('carry_out_time', combineDateTime(carryOutDate, value, carryOutMin))
              }}
              onMinuteChange={(value) => {
                setCarryOutMin(value)
                set('carry_out_time', combineDateTime(carryOutDate, carryOutHour, value))
              }}
              onEndHourChange={(value) => {
                setCarryOutEndHour(value)
                set('carry_out_end_time', combineEndTime(value, carryOutEndMin))
              }}
              onEndMinuteChange={(value) => {
                setCarryOutEndMin(value)
                set('carry_out_end_time', combineEndTime(carryOutEndHour, value))
              }}
            />
          </div>
        </SectionBox>

        {/* 宿泊と出店料の入力欄は表示専用の子コンポーネントへ分離。state と更新処理は親に残す */}
        <EventAdminInfoStayBoothFields
          hotelName={form.hotel_name}
          hotelFee={form.hotel_fee}
          boothFee={form.booth_fee}
          boothSize={form.booth_size}
          boothFeePayMethod={form.booth_fee_pay_method}
          boothFeeDue={form.booth_fee_due}
          boothFeePaid={form.booth_fee_paid}
          inputStyle={inputStyle}
          labelStyle={labelStyle}
          onHotelNameChange={(value) => set('hotel_name', value)}
          onHotelFeeChange={(value) => set('hotel_fee', value)}
          onBoothFeeChange={(value) => set('booth_fee', value)}
          onBoothSizeChange={(value) => set('booth_size', value)}
          onBoothFeePayMethodChange={(value) => set('booth_fee_pay_method', value)}
          onBoothFeeDueChange={(value) => set('booth_fee_due', value)}
          onBoothFeePaidChange={(value) => set('booth_fee_paid', value)}
        />

        {/* 出店要項の表示部品へ、親フォームの値とhookが管理する画像操作状態を渡す */}
        <EventAdminInfoGuidelinesSection
          guidelinesText={form.guidelines_text}
          labelStyle={labelStyle}
          inputStyle={inputStyle}
          guidelineImages={guidelineImages}
          uploadProgress={uploadProgress}
          uploadError={uploadError}
          fileInputRef={fileInputRef}
          onAddImages={guidelineImageState.handleAddImages}
          onRemoveImage={guidelineImageState.handleRemoveImage}
          viewerIndex={viewerIndex}
          onChangeViewer={guidelineImageState.onChangeViewer}
          onCloseViewer={guidelineImageState.onCloseViewer}
          onGuidelinesTextChange={(value) => set('guidelines_text', value)}
        />

        {/* メモ欄と保存操作の表示を子へ分離し、入力値・保存処理・未保存判定は親で管理する */}
        <EventAdminInfoNotesAndActions
          notes={form.notes}
          onNotesChange={(value) => set('notes', value)}
          saving={saving}
          uploading={uploading}
          loadFailed={loadFailed}
          isDirty={isDirty}
        />
      </form>
    </div>

    </>
  )
}
