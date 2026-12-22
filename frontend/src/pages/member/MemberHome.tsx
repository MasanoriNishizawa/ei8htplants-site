import { useEffect, useState } from 'react'
import { api, type MemberPoints } from '../../lib/api/api'
import { Link, useLocation } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import MemberPointHistory from '../../components/member/MemberPointHistory'
import { formatPoints, formatPointsDate } from '../../lib/points/pointsLabels'
import { memberPanelStyle, memberSecondaryButtonStyle, memberSectionTitleStyle } from '../../components/member/memberStyles'

/** マイページのメニューのリンクの見た目（白い枠の中の、下線つきの行） */
const menuLinkStyle: React.CSSProperties = {
  display: 'block', padding: '16px 4px', borderBottom: '1px solid #f0f0f0', color: 'var(--c-ink)', textDecoration: 'none', fontSize: 15, letterSpacing: '0.04em',
}

/**
 * マイページ（/member）。会員情報の概要と、会員情報の編集・購入履歴・会員証・退会への入口、ログアウトを出す
 * @returns マイページの画面
 */
export default function MemberHome() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 前の画面からのお知らせ（パスワードを変えた・会員情報を保存したなど）
  const location = useLocation()
  /** 前の画面から渡されたお知らせの種類 */
  const notice = (location.state as { notice?: string } | null)?.notice
  // セッション・会員情報・ログアウト
  const { session, profile, logout, logoutError } = useMemberArea()

  /** 読み込んだ会員と残高。遅れた他会員の応答は表示しない。 */
  const [points, setPoints] = useState<{ userId: string; value: MemberPoints | null; error: boolean } | null>(null)
  useEffect(() => {
    let cancelled = false
    setPoints(null)
    api.members.points(session.accessToken)
      .then((value) => { if (!cancelled) setPoints({ userId: session.userId, value, error: false }) })
      .catch(() => { if (!cancelled) setPoints({ userId: session.userId, value: null, error: true }) })
    return () => { cancelled = true }
  }, [session.userId, session.accessToken])

  /** 住所を 1 行にまとめた文字列（入力が無ければ空） */
  const address = [profile.postal_code ? `〒${profile.postal_code}` : '', profile.prefecture, profile.city, profile.address_line1, profile.address_line2]
    .filter(Boolean).join(' ')

  return (
    <MemberPage title={t('マイページ', 'My account')}>
      {/* 前の画面からのお知らせ */}
      {notice === 'passwordUpdated' && <MemberMessage kind="info">{t('パスワードを変更しました。', 'Your password has been changed.')}</MemberMessage>}
      {notice === 'profileSaved' && <MemberMessage kind="info">{t('会員情報を保存しました。', 'Your member information has been saved.')}</MemberMessage>}

      {/* 会員情報の概要 */}
      <section style={memberPanelStyle}>
        <h2 style={memberSectionTitleStyle}>{t('会員情報', 'Member information')}</h2>
        {/* 項目名と値の一覧（値が無ければ「未入力」） */}
        <dl style={{ margin: 0, fontSize: 15, lineHeight: 1.8, display: 'grid', gridTemplateColumns: 'minmax(96px, auto) 1fr', gap: '6px 16px' }}>
          <dt style={{ color: 'var(--c-muted)' }}>{t('メール', 'Email')}</dt>
          <dd style={{ margin: 0, wordBreak: 'break-all' }}>{profile.email ?? session.email ?? ''}</dd>
          <dt style={{ color: 'var(--c-muted)' }}>{t('お名前', 'Name')}</dt>
          <dd style={{ margin: 0 }}>{profile.name || t('未入力', 'Not set')}</dd>
          <dt style={{ color: 'var(--c-muted)' }}>{t('電話番号', 'Phone')}</dt>
          <dd style={{ margin: 0 }}>{profile.phone || t('未入力', 'Not set')}</dd>
          <dt style={{ color: 'var(--c-muted)' }}>{t('住所', 'Address')}</dt>
          <dd style={{ margin: 0 }}>{address || t('未入力', 'Not set')}</dd>
        </dl>
      </section>

      {/* ポイント。機能が無効のあいだは準備中の案内。取得失敗と 0 ポイントを区別する */}
      <section style={memberPanelStyle}>
        <h2 style={memberSectionTitleStyle}>{points?.value?.enabled ? t('ポイント', 'Points') : t('ポイント機能準備中', 'Points feature coming soon')}</h2>
        {points?.userId !== session.userId ? <p role="status">{t('読み込み中...', 'Loading...')}</p>
          : points.error ? <p role="alert">{t('ポイントを読み込めませんでした。', 'Could not load points.')}</p>
            : points.value && !points.value.enabled ? <p>{t('ポイントは現在準備中です。', 'Points are not available yet.')}</p>
              : points.value && (
                <>
                  {/* 残高と有効期限 */}
                  <dl style={{ margin: 0, fontSize: 15, lineHeight: 1.8, display: 'grid', gridTemplateColumns: 'minmax(96px, auto) 1fr', gap: '6px 16px' }}>
                    <dt style={{ color: 'var(--c-muted)' }}>{t('保有ポイント', 'Balance')}</dt>
                    <dd style={{ margin: 0 }}>{formatPoints(points.value.balance)}</dd>
                    <dt style={{ color: 'var(--c-muted)' }}>{t('有効期限', 'Expires')}</dt>
                    <dd style={{ margin: 0 }}>{points.value.expires_at && points.value.balance > 0 ? formatPointsDate(points.value.expires_at) : t('なし', 'None')}</dd>
                  </dl>
                  {/* 残高がマイナスのときの注意 */}
                  {points.value.balance < 0 && (
                    <p role="status" style={{ fontSize: 13, color: '#c0392b', margin: '12px 0 0', lineHeight: 1.8 }}>
                      {t('ポイントの残高がマイナスです（キャンセルなどで、すでに使われたポイントの付与を取り消したため）。残高がプラスに戻るまで、ポイントはご利用いただけません。ご不明な点はお問い合わせください。',
                        'Your points balance is negative (points that were already used had to be revoked, for example because of a cancellation). Points cannot be used until the balance is positive again. Please contact us if you have questions.')}
                    </p>
                  )}
                  {/* 履歴（20 件ずつ） */}
                  <MemberPointHistory userId={session.userId} accessToken={session.accessToken} />
                </>
              )}
      </section>

      {/* メニュー（会員情報の編集・購入履歴・会員証・退会） */}
      <nav aria-label={t('マイページのメニュー', 'Account menu')} style={{ ...memberPanelStyle, paddingTop: 8, paddingBottom: 8 }}>
        <Link to={MEMBER_PATHS.profile} style={menuLinkStyle}>{t('会員情報の編集', 'Edit member information')}</Link>
        <Link to={MEMBER_PATHS.orders} style={menuLinkStyle}>{t('購入履歴', 'Order history')}</Link>
        <Link to={MEMBER_PATHS.card} style={menuLinkStyle}>{t('会員証', 'Member card')}</Link>
        {/* 退会は最後に置き、文字を灰色にして目立たせない（最後の行は下線なし） */}
        <Link to={MEMBER_PATHS.withdraw} style={{ ...menuLinkStyle, borderBottom: 'none', color: 'var(--c-muted)', fontSize: 14 }}>{t('退会', 'Close account')}</Link>
      </nav>

      {/* ログアウト（この端末だけ） */}
      <p style={{ textAlign: 'center' }}>
        <button type="button" style={memberSecondaryButtonStyle} onClick={() => { void logout() }}>{t('ログアウト', 'Log out')}</button>
      </p>
      {/* ログアウトできなかったときの文言（ログイン画面へは移らない） */}
      {logoutError && <MemberMessage kind="error">{logoutError}</MemberMessage>}
    </MemberPage>
  )
}
