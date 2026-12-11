import { useState } from 'react'
import { api, type EventApplication, type EventApplicationBody } from '../../../lib/api/api'
import { failMessage } from '../shared/errorMessage'
import { MobileModalStyle, useMobileModal } from '../shared/useMobileModal'
import { confirmDiscard, useDirtyTracker, useEscapeToClose, useUnsavedChanges } from '../layout/UnsavedChanges'
import EventBrandSelector from '../events/EventBrandSelector'

/**
 * 登録・編集フォームの入力（数値・日付も入力欄の値のまま文字列で持つ。空文字は未入力）
 * name: イベント名 / start_date・end_date: 開始日・終了日 / time: 開催時間 / location: 会場 / address: 住所
 * booth_fee: 出店料（円） / booth_size: ブースサイズ / brands: ブランド（正式名） / official_url: 公式 URL
 * apply_deadline: 応募締切 / result_date: 結果発表日 / notes: メモ
 */
interface FormState {
  name: string; start_date: string; end_date: string; time: string; location: string; address: string
  booth_fee: string; booth_size: string; brands: string[]; official_url: string
  apply_deadline: string; result_date: string; notes: string
}

/** 新規登録のときのフォームの初期値（すべて未入力） */
const EMPTY: FormState = {
  name: '', start_date: '', end_date: '', time: '', location: '', address: '',
  booth_fee: '', booth_size: '', brands: [], official_url: '', apply_deadline: '', result_date: '', notes: '',
}

/** 入力欄の共通の見た目（横幅いっぱい） */
const inputStyle: React.CSSProperties = { padding: '10px 14px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 15, fontFamily: 'inherit', background: '#ffffff', width: '100%', boxSizing: 'border-box' }

/** 項目名ラベルの共通の見た目 */
const labelStyle: React.CSSProperties = { display: 'block', fontSize: 12, color: 'var(--c-muted)', marginBottom: 4, letterSpacing: 1 }

/**
 * 既存の応募からフォームの初期値を作る
 * @param app - 編集する応募（新規登録なら null）
 * @returns フォームの入力値
 */
function toForm(app: EventApplication | null): FormState {
  if (!app) return EMPTY
  return {
    name: app.name, start_date: app.start_date, end_date: app.end_date ?? '', time: app.time ?? '',
    location: app.location, address: app.address ?? '', booth_fee: app.booth_fee === null ? '' : String(app.booth_fee),
    booth_size: app.booth_size ?? '', brands: app.brands, official_url: app.official_url ?? '',
    apply_deadline: app.apply_deadline ?? '', result_date: app.result_date ?? '', notes: app.notes ?? '',
  }
}

/**
 * フォームの入力を API に送る形にする（空の項目は null）
 * @param f - フォームの入力
 * @returns 送る内容
 */
function toBody(f: FormState): EventApplicationBody {
  return {
    name: f.name.trim(),
    start_date: f.start_date,
    end_date: f.end_date || null,
    time: f.time || null,
    location: f.location.trim(),
    address: f.address || null,
    booth_fee: f.booth_fee === '' ? null : Number(f.booth_fee),
    booth_size: f.booth_size || null,
    brands: f.brands,
    official_url: f.official_url || null,
    apply_deadline: f.apply_deadline || null,
    result_date: f.result_date || null,
    notes: f.notes || null,
  }
}

/**
 * 応募の登録・編集のモーダル（スマホでも使える共通のモーダルの作法に従う）
 * 1. 開いたときの入力を基準にして、書きかけなら閉じる前に確認する
 * 2. 必須（イベント名・開始日・会場）と日付の前後を確かめてから保存する
 * 3. 失敗したらモーダルを開いたまま文言を出す
 * @param props.application - 編集する応募（新規登録なら null）
 * @param props.onClose - 閉じる（キャンセル・背景・Esc）
 * @param props.onSaved - 保存に成功したときの通知（親が一覧を読み直して閉じる）
 * @returns 登録・編集のモーダル
 */
export default function EventApplicationModal({ application, onClose, onSaved }: {
  application: EventApplication | null
  onClose: () => void
  onSaved: () => void
}) {
  /** 開いた瞬間の入力（変更の判定の基準。開いている間は変わらない） */
  const [initial] = useState<FormState>(() => toForm(application))
  /** 入力中の値 */
  const [form, setForm] = useState<FormState>(initial)
  /** 保存中なら true */
  const [saving, setSaving] = useState(false)
  /** 入力チェック・保存失敗の文言（空なら出さない） */
  const [error, setError] = useState('')
  /** 暗い背景の要素への参照（スマホの背景スクロール停止・フォーカスの閉じ込め） */
  const overlayRef = useMobileModal(true)
  // ブランドは選んだ順に意味が無いので、並べ替えて比べる
  const { isDirty } = useDirtyTracker({ ...form, brands: [...form.brands].sort() }, { ...initial, brands: [...initial.brands].sort() })
  // 書きかけをサイドメニュー・再読み込みの確認に登録する
  useUnsavedChanges(isDirty)

  /**
   * 閉じる（保存中は閉じず、書きかけなら確認する）
   * @returns 戻り値なし。
   */
  const close = () => {
    if (saving) return
    if (!confirmDiscard(isDirty)) return
    onClose()
  }
  // Esc キーでも閉じる
  useEscapeToClose(true, close)

  /**
   * 1 項目を更新する
   * @param key - 項目名
   * @param value - 新しい値
   * @returns 戻り値なし。
   */
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }))

  /**
   * 保存する。
   * 1. 必須項目と日付の前後を確かめる 2. 登録または更新を呼ぶ 3. 成功したら親へ知らせる、失敗したら文言を出す
   * @param e - フォームの送信イベント
   * @returns 戻り値なし。
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    // 1. 入力チェック
    if (!form.name.trim() || !form.start_date || !form.location.trim()) {
      setError('イベント名・開始日・会場は必須です')
      return
    }
    if (form.end_date && form.end_date < form.start_date) {
      setError('終了日は開始日以降にしてください')
      return
    }
    if (form.booth_fee !== '' && !(Number(form.booth_fee) >= 0)) {
      setError('出店料は 0 以上の数字で入力してください')
      return
    }
    setSaving(true)
    setError('')
    try {
      // 2. 登録または更新
      if (application) await api.eventApplications.update(application.id, toBody(form))
      else await api.eventApplications.create(toBody(form))
      // 3. 成功
      onSaved()
    } catch (err) {
      setError(failMessage('保存に失敗しました', err))
      setSaving(false)
    }
  }

  return (
    <div
      ref={overlayRef}
      className="admin-modal-overlay"
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 500, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      onClick={(e) => { if (e.target === e.currentTarget) close() }}
    >
      {/* スマホ幅だけ、上寄せ・スクロールにする CSS（PC は変わらない） */}
      <MobileModalStyle />
      {/* noValidate: ブラウザ標準の吹き出しではなく、画面内の文言で必須を知らせる */}
      <form
        className="admin-modal-box"
        onSubmit={submit}
        noValidate
        role="dialog"
        aria-modal="true"
        aria-label={application ? '応募を編集' : '応募を登録'}
        style={{ background: '#ffffff', borderRadius: 4, padding: 28, width: 560, maxWidth: '92vw', maxHeight: '90vh', overflowY: 'auto', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}
      >
        <h3 style={{ gridColumn: '1 / -1', fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 20, fontWeight: 300, margin: 0 }}>
          {application ? '応募を編集' : '応募を登録'}
        </h3>
        {error && (
          <p role="alert" style={{ gridColumn: '1 / -1', color: '#c0392b', fontSize: 13, margin: 0, padding: '8px 14px', background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0' }}>{error}</p>
        )}
        <div style={{ gridColumn: '1 / -1' }}>
          <label htmlFor="app-name" style={labelStyle}>イベント名（必須）</label>
          <input id="app-name" value={form.name} onChange={(e) => set('name', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-start" style={labelStyle}>開始日（必須）</label>
          <input id="app-start" type="date" value={form.start_date} onChange={(e) => set('start_date', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-end" style={labelStyle}>終了日</label>
          <input id="app-end" type="date" value={form.end_date} onChange={(e) => set('end_date', e.target.value)} style={inputStyle} />
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <label htmlFor="app-time" style={labelStyle}>時間</label>
          <input id="app-time" placeholder="例: 10:00〜17:00" value={form.time} onChange={(e) => set('time', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-location" style={labelStyle}>会場（必須）</label>
          <input id="app-location" value={form.location} onChange={(e) => set('location', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-address" style={labelStyle}>住所</label>
          <input id="app-address" value={form.address} onChange={(e) => set('address', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-fee" style={labelStyle}>出店料（円）</label>
          <input id="app-fee" type="number" inputMode="numeric" min={0} value={form.booth_fee} onChange={(e) => set('booth_fee', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-size" style={labelStyle}>ブースサイズ</label>
          <input id="app-size" placeholder="例: 3m×3m" value={form.booth_size} onChange={(e) => set('booth_size', e.target.value)} style={inputStyle} />
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <EventBrandSelector
            selectedBrands={form.brands}
            labelStyle={labelStyle}
            onToggle={(brand) => set('brands', form.brands.includes(brand) ? form.brands.filter((b) => b !== brand) : [...form.brands, brand])}
          />
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <label htmlFor="app-url" style={labelStyle}>公式 URL</label>
          <input id="app-url" type="url" value={form.official_url} onChange={(e) => set('official_url', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-deadline" style={labelStyle}>応募締切</label>
          <input id="app-deadline" type="date" value={form.apply_deadline} onChange={(e) => set('apply_deadline', e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label htmlFor="app-result" style={labelStyle}>結果発表日</label>
          <input id="app-result" type="date" value={form.result_date} onChange={(e) => set('result_date', e.target.value)} style={inputStyle} />
        </div>
        <div style={{ gridColumn: '1 / -1' }}>
          <label htmlFor="app-notes" style={labelStyle}>メモ</label>
          <textarea id="app-notes" rows={3} value={form.notes} onChange={(e) => set('notes', e.target.value)} style={{ ...inputStyle, resize: 'vertical' }} />
        </div>
        {/* キャンセル・保存（スマホでは画面下に貼り付く） */}
        <div className="admin-modal-actions" style={{ gridColumn: '1 / -1', display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" onClick={close} style={{ padding: '10px 20px', background: 'none', border: '1px solid #dddde8', borderRadius: 4, cursor: 'pointer', fontSize: 14 }}>キャンセル</button>
          <button type="submit" disabled={saving} style={{ padding: '10px 24px', background: 'var(--c-ink)', color: '#fff', border: 'none', borderRadius: 4, cursor: saving ? 'default' : 'pointer', fontSize: 14 }}>保存</button>
        </div>
      </form>
    </div>
  )
}
