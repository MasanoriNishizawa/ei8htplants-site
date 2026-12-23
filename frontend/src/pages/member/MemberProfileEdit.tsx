import { useEffect, useId, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { memberErrorCode, memberErrorMessage } from '../../lib/member/memberErrors'
import { getMemberSession } from '../../lib/member/memberAuth'
import { api, type MemberProfile, type MemberProfileField } from '../../lib/api/api'
import { PREFECTURES } from '../../components/checkout/CheckoutShippingAddressFields'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberInputStyle, memberLabelStyle, memberPanelStyle, memberPrimaryButtonStyle, memberSectionTitleStyle, memberTextLinkStyle } from '../../components/member/memberStyles'

/** 入力フォームの値（会員情報の 8 項目。未入力は空文字） */
type ProfileForm = Record<MemberProfileField, string>

/** 入力欄の定義（項目名・最大の文字数・入力の種類・自動入力の種類） */
const FIELDS: { key: MemberProfileField; max: number; type?: string; autoComplete: string }[] = [
  { key: 'name', max: 100, autoComplete: 'name' },
  { key: 'name_kana', max: 100, autoComplete: 'off' },
  { key: 'phone', max: 30, type: 'tel', autoComplete: 'tel' },
  { key: 'postal_code', max: 10, autoComplete: 'postal-code' },
  { key: 'prefecture', max: 10, autoComplete: 'address-level1' },
  { key: 'city', max: 100, autoComplete: 'address-level2' },
  { key: 'address_line1', max: 200, autoComplete: 'address-line1' },
  { key: 'address_line2', max: 200, autoComplete: 'address-line2' },
]

/**
 * 会員情報から入力フォームの値を作る（null は空文字にする）
 * @param p - 会員情報
 * @returns 入力フォームの値
 */
function formOf(p: MemberProfile): ProfileForm {
  return {
    name: p.name ?? '', name_kana: p.name_kana ?? '', phone: p.phone ?? '', postal_code: p.postal_code ?? '',
    prefecture: p.prefecture ?? '', city: p.city ?? '', address_line1: p.address_line1 ?? '', address_line2: p.address_line2 ?? '',
  }
}

/**
 * 会員情報の入力・編集の画面（/member/profile）。メール確認のあとの最初の入力にも使う。
 * 入力した内容は、購入画面のお客様情報・お届け先にそのまま入る（項目名と長さは注文と同じ）
 * @returns 会員情報のフォーム
 */
export default function MemberProfileEdit() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // label と入力欄を結び付ける id の先頭部分
  const uid = useId()
  // 保存したらマイページへ移るため
  const navigate = useNavigate()
  // メール確認のあとに来たか（state.welcome）
  const location = useLocation()
  /** メール確認のあとの最初の入力か */
  const welcome = (location.state as { welcome?: boolean } | null)?.welcome === true
  // セッション・会員情報と、差し替え・読み直しの操作
  const { session, profile, setProfile, reloadProfile } = useMemberArea()
  // 編集を始めたときの会員のユーザー ID（保存の直前・応答が届いたときに、この会員のままかを確かめる）
  const [editUserId] = useState(() => session.userId)
  // 画面に付いているか（離れたあとに届いた応答を使わないため）
  const mountedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  // 入力フォームの値（表示したときの会員情報から作る）
  const [form, setForm] = useState<ProfileForm>(() => formOf(profile))
  // 保存中か
  const [saving, setSaving] = useState(false)
  // 失敗の文言・別の画面で更新されていたときのお知らせ
  const [errorMsg, setErrorMsg] = useState('')
  // 別の画面で更新されていたときのお知らせの文言
  const [conflictMsg, setConflictMsg] = useState('')

  /** 項目ごとの見出し（日英） */
  const labels: Record<MemberProfileField, string> = {
    name: t('お名前', 'Name'),
    name_kana: t('フリガナ', 'Name (kana)'),
    phone: t('電話番号', 'Phone'),
    postal_code: t('郵便番号', 'Postal code'),
    prefecture: t('都道府県', 'Prefecture'),
    city: t('市区町村', 'City'),
    address_line1: t('番地', 'Address line 1'),
    address_line2: t('建物名・部屋番号', 'Address line 2'),
  }

  /**
   * いまログインしている会員が、編集を始めたときの会員のままかを確かめる
   * @returns 同じ会員のセッション（違う・ログアウトしていれば null）
   */
  const sameMemberSession = async () => {
    /** 今のセッション */
    const now = await getMemberSession()
    return now && now.userId === editUserId ? now : null
  }

  /** 会員が変わっていたときに出す文言 */
  const memberChangedMessage = t(
    'ログイン中の会員が変わったため、保存しませんでした。マイページを開き直してください。',
    'The logged-in member has changed, so nothing was saved. Please reopen your account page.',
  )

  /**
   * 会員情報を保存する
   * 1. 保存の直前に、編集を始めたときの会員のままか確かめる（違えば保存しない）
   * 2. 8 項目すべてと、読み込んだときの updated_at（expected_updated_at）を、1. で確かめたセッションのトークンで送る（空文字は「消す」）
   * 3. 応答（成功・409・失敗）が届いた時点で、画面を離れていた・会員が変わっていたら、応答を捨てる
   * 4. 成功したら応答で会員情報を差し替え（対象の会員 ID も渡す。次の保存の expected_updated_at になる）、マイページへ移る
   * 5. 409 member_conflict（別の画面で先に更新された）なら、最新の内容を読み込み直して入力欄に入れ、知らせる
   * 6. それ以外の失敗は理由を出す（入力は残す）
   * @param e - フォームの送信イベント
   * @returns なし
   */
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setErrorMsg('')
    setConflictMsg('')
    try {
      // 1. 同じ会員か
      /** 保存の直前に確かめたセッション */
      const before = await sameMemberSession()
      if (!before) {
        if (mountedRef.current) setErrorMsg(memberChangedMessage)
        return
      }
      // 2. 保存（確かめたセッションのトークンで送る）
      /** 更新後の会員情報 */
      const updated = await api.members.update({ ...form, expected_updated_at: profile.updated_at }, before.accessToken)
      // 3. 届いた時点で同じ会員か
      if (!mountedRef.current || !(await sameMemberSession())) return
      // 4. 差し替えてマイページへ
      setProfile(editUserId, updated)
      navigate(MEMBER_PATHS.home, { state: { notice: 'profileSaved' } })
    } catch (err) {
      // 3. 届いた時点で同じ会員か（違えば、前の会員の失敗・409 は出さない）
      if (!mountedRef.current || !(await sameMemberSession())) return
      // 5. 別の画面で先に更新されていた
      if (memberErrorCode(err) === 'member_conflict') {
        /** 読み込み直した会員情報（会員が変わっていた・失敗なら null） */
        const latest = await reloadProfile(editUserId)
        if (!mountedRef.current) return
        if (latest) setForm(formOf(latest))
        setConflictMsg(memberErrorMessage(err, t))
        return
      }
      // 6. それ以外
      setErrorMsg(memberErrorMessage(err, t))
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <MemberPage
      title={t('会員情報', 'Member information')}
      lead={t('入力した内容は、ご購入のときにお客様情報・お届け先として入ります。', 'The information you enter will be filled in as your details and shipping address at checkout.')}
    >
      {/* メール確認のあとの最初のお知らせ */}
      {welcome && <MemberMessage kind="info">{t('会員登録が完了しました。お名前とご住所を入力してください（あとからでも入力できます）。', 'Your registration is complete. Please enter your name and address (you can also do this later).')}</MemberMessage>}
      {/* 別の画面で更新されていたときのお知らせ */}
      {conflictMsg && <MemberMessage kind="note">{conflictMsg}</MemberMessage>}
      <form onSubmit={submit} style={memberPanelStyle}>
        <h2 style={memberSectionTitleStyle}>{t('お客様情報・お届け先', 'Your details and address')}</h2>
        {FIELDS.map(({ key, max, type, autoComplete }) => (
          <div key={key} style={{ marginBottom: 20 }}>
            <label htmlFor={`${uid}-${key}`} style={memberLabelStyle}>{labels[key]}</label>
            {key === 'prefecture' ? (
              // 都道府県は選択式（購入画面と同じ一覧）
              <select id={`${uid}-${key}`} autoComplete={autoComplete} style={memberInputStyle}
                value={form.prefecture} onChange={(e) => setForm((f) => ({ ...f, prefecture: e.target.value }))}>
                <option value="">{t('選択してください', 'Select')}</option>
                {PREFECTURES.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            ) : (
              <input id={`${uid}-${key}`} type={type ?? 'text'} maxLength={max} autoComplete={autoComplete} style={memberInputStyle}
                value={form[key]} onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))} />
            )}
          </div>
        ))}
        {/* 失敗の文言 */}
        {errorMsg && <p role="alert" style={{ color: '#c0392b', fontSize: 14, margin: '0 0 8px' }}>{errorMsg}</p>}
        {/* 保存ボタン（保存中は押せない） */}
        <button type="submit" disabled={saving} style={memberPrimaryButtonStyle}>
          {saving ? t('保存中...', 'Saving...') : t('保存する', 'Save')}
        </button>
      </form>
      {/* マイページへ戻るリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to={MEMBER_PATHS.home} style={memberTextLinkStyle}>{t('マイページへ戻る', 'Back to my account')}</Link>
      </p>
    </MemberPage>
  )
}
