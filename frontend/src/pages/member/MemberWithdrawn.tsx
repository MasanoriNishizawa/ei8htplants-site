import { Link, useLocation } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { MEMBER_PATHS } from '../../lib/member/memberConfig'
import { MemberMessage, MemberPage } from '../../components/member/MemberUi'
import { memberTextLinkStyle } from '../../components/member/memberStyles'

/**
 * 退会の完了の案内（/member/withdrawn）。表示だけを行い、ログアウトはしない（ログアウトは退会の画面で 1 回だけ行う）。
 * 退会の手続きから来たとき（state.withdrawn が true）だけ完了の案内を出し、直接開いたときは別の案内を出す
 * @returns 完了の案内（または直接開いたときの案内）とリンク
 */
export default function MemberWithdrawn() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 退会の画面から渡された印
  const location = useLocation()
  /** 退会の手続きから来たか */
  const fromWithdraw = (location.state as { withdrawn?: boolean } | null)?.withdrawn === true

  if (!fromWithdraw) {
    // 直接開いたとき（退会はしていない）
    return (
      <MemberPage title={t('退会', 'Close account')}>
        <MemberMessage kind="note">
          {t('このページは、退会の手続きが済んだあとに表示されます。退会するときは、マイページの「退会」からお手続きください。', 'This page is shown after you close your account. To close your account, please use "Close account" on your account page.')}
        </MemberMessage>
        {/* マイページへのリンク */}
        <p style={{ textAlign: 'center' }}>
          <Link to={MEMBER_PATHS.home} style={memberTextLinkStyle}>{t('マイページへ', 'Go to my account')}</Link>
        </p>
      </MemberPage>
    )
  }

  return (
    <MemberPage title={t('退会しました', 'Your account has been closed')}>
      <MemberMessage kind="info">
        {t('退会の手続きが完了しました。これまでご利用いただき、ありがとうございました。', 'Your account has been closed. Thank you for being a member.')}
      </MemberMessage>
      {/* トップへのリンク */}
      <p style={{ textAlign: 'center' }}>
        <Link to="/" style={memberTextLinkStyle}>{t('トップページへ', 'Back to home')}</Link>
      </p>
    </MemberPage>
  )
}
