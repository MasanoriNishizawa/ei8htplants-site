import { useEffect, useState } from 'react'
import { api, type MemberPoints } from '../../lib/api/api'
import { Link, useLocation } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { useMemberArea } from './MemberArea'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import MemberPointHistory from '../../components/member/MemberPointHistory'
import { formatPoints, formatPointsDate } from '../../lib/points/pointsLabels'

/** メニューのタイル 1 枚分の定義（リンク先・日本語と英語の名前） */
interface MenuTile {
  /** リンク先 */
  to: string
  /** 日本語の名前 */
  ja: string
  /** 英語の名前（表示言語が英語のとき） */
  en: string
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

  /** メニューのタイル（会員情報の編集・購入履歴・会員証） */
  const tiles: MenuTile[] = [
    { to: MEMBER_PATHS.profile, ja: '会員情報の編集', en: 'Edit member information' },
    { to: MEMBER_PATHS.orders, ja: '購入履歴', en: 'Order history' },
    { to: MEMBER_PATHS.card, ja: '会員証', en: 'Member card' },
  ]

  return (
    <MemberPage title={t('マイページ', 'My account')} greeting={profile.name ? t(`${profile.name} 様`, profile.name) : undefined}>
      {/* 前の画面からのお知らせ */}
      {notice === 'passwordUpdated' && <MemberMessage kind="info">{t('パスワードを変更しました。', 'Your password has been changed.')}</MemberMessage>}
      {notice === 'profileSaved' && <MemberMessage kind="info">{t('会員情報を保存しました。', 'Your member information has been saved.')}</MemberMessage>}

      {/* ポイント。機能が無効のあいだは準備中の案内。取得失敗と 0 ポイントを区別する */}
      <section className="member-section">
        <div className="member-section-head">
          <h2 className="member-section-title">{points?.value?.enabled ? t('ポイント', 'Points') : t('ポイント機能準備中', 'Points feature coming soon')}</h2>
        </div>
        {points?.userId !== session.userId ? <p role="status" className="member-quiet">{t('読み込み中...', 'Loading...')}</p>
          : points.error ? <p role="alert" className="member-quiet">{t('ポイントを読み込めませんでした。', 'Could not load points.')}</p>
            : points.value && !points.value.enabled ? <p className="member-quiet">{t('ポイントは現在準備中です。', 'Points are not available yet.')}</p>
              : points.value && (
                <>
                  {/* 残高と有効期限: 深い緑のカードに大きな数字 */}
                  <div className="member-points-card">
                    <dl>
                      <dt>{t('保有ポイント', 'Balance')}</dt>
                      <dd className="member-points-balance" style={{ margin: '6px 0 0' }}>{formatPoints(points.value.balance)}</dd>
                    </dl>
                    <dl className="member-points-expiry">
                      <dt>{t('有効期限', 'Expires')}</dt>
                      <dd>{points.value.expires_at && points.value.balance > 0 ? formatPointsDate(points.value.expires_at) : t('なし', 'None')}</dd>
                    </dl>
                  </div>
                  {/* 残高がマイナスのときの注意 */}
                  {points.value.balance < 0 && (
                    <p role="status" style={{ fontSize: 13, color: '#a8332a', margin: '12px 0 0', lineHeight: 1.8 }}>
                      {t('ポイントの残高がマイナスです（キャンセルなどで、すでに使われたポイントの付与を取り消したため）。残高がプラスに戻るまで、ポイントはご利用いただけません。ご不明な点はお問い合わせください。',
                        'Your points balance is negative (points that were already used had to be revoked, for example because of a cancellation). Points cannot be used until the balance is positive again. Please contact us if you have questions.')}
                    </p>
                  )}
                  {/* 履歴（20 件ずつ） */}
                  <MemberPointHistory userId={session.userId} accessToken={session.accessToken} />
                </>
              )}
      </section>

      {/* メニュー（会員情報の編集・購入履歴・会員証）: 大きめのタイルを格子状に並べる */}
      <nav aria-label={t('マイページのメニュー', 'Account menu')}>
        <div className="member-tiles">
          {tiles.map((tile) => (
            <Link key={tile.to} to={tile.to} className="member-tile">
              <span className="member-tile-name">
                <span>{t(tile.ja, tile.en)}</span>
              </span>
            </Link>
          ))}
        </div>
        {/* 退会は最後に置き、薄い文字リンクにして目立たせない */}
        <div className="member-foot" style={{ margin: '0 0 8px' }}>
          <Link to={MEMBER_PATHS.withdraw} className="member-quiet-link">{t('退会', 'Close account')}</Link>
        </div>
      </nav>

      {/* 会員情報の概要（罫線つきの一覧） */}
      <section className="member-section" style={{ marginTop: 56 }}>
        <div className="member-section-head">
          <h2 className="member-section-title">{t('会員情報', 'Member information')}</h2>
        </div>
        {/* 項目名と値の一覧（値が無ければ「未入力」） */}
        <dl className="member-dl">
          <dt>{t('メール', 'Email')}</dt>
          <dd>{profile.email ?? session.email ?? ''}</dd>
          <dt>{t('お名前', 'Name')}</dt>
          <dd>{profile.name || t('未入力', 'Not set')}</dd>
          <dt>{t('電話番号', 'Phone')}</dt>
          <dd>{profile.phone || t('未入力', 'Not set')}</dd>
          <dt>{t('住所', 'Address')}</dt>
          <dd>{address || t('未入力', 'Not set')}</dd>
        </dl>
      </section>

      {/* ログアウト（この端末だけ）。控えめな副ボタン */}
      <p className="member-foot">
        <button type="button" className="member-btn-sub" onClick={() => { void logout() }}>{t('ログアウト', 'Log out')}</button>
      </p>
      {/* ログアウトできなかったときの文言（ログイン画面へは移らない） */}
      {logoutError && <MemberMessage kind="error">{logoutError}</MemberMessage>}

    </MemberPage>
  )
}
