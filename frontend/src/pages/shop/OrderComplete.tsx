import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import ContactLink from '../../components/shop/ContactLink'
import PointsPromo from '../../components/member/PointsPromo'
import { useShopScope } from '../../lib/shop/shopScope'
import { MEMBERS_ENABLED } from '../../lib/member/memberConfig'
import { useMemberSession } from '../../lib/member/memberAuth'

/** 注文のときのログイン状態のうち、ゲストを表す値（購入画面の GUEST_IDENTITY と同じ。会員ならその会員のユーザー ID） */
const GUEST_IDENTITY = 'guest'

/** 購入画面から router state で渡される値 */
interface OrderCompleteState {
  /** 注文の id（UUID） */
  orderId?: string
  /** 注文者の名前（購入画面で注文した人と、今の人が同じときだけ渡される） */
  customerName?: string
  /** 確認メールの送り先 */
  customerEmail?: string
  /** 注文のときのログイン状態（'guest' か会員のユーザー ID。会員機能があるときだけ渡される） */
  orderIdentity?: string
  /** 付与したポイント（会員が購入し、付与があったときだけ） */
  pointsAwarded?: number
}

/** 見出しに使う明朝体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文に使うゴシック体 */
const SANS = "'Noto Sans JP', sans-serif"

/**
 * 決済完了後に表示される注文確認ページ。router state から注文番号・顧客名・メールを受け取る
 * （再読み込みや直接開いたときは state が無いので、名前・番号・メールを省いた案内になる）。
 * 個人情報を履歴に残さないため、次のようにする:
 * 1. 表示した時点で、state の氏名・メール・注文のときのログイン状態を画面の中の state に移す
 * 2. すぐに history.replaceState で、履歴の state から氏名・メール・ログイン状態を消す（注文 ID だけ残す）。
 *    ほかの画面へ移ってから「戻る」で戻ったときは、氏名・メールを出さない完了の案内になる
 * 3. 会員機能があるときは、会員のログイン状態を見て、注文のときと違う（確認中も含む）なら氏名・メールを隠す。
 *    一度違ったら、そのあと同じ状態に戻っても出さない
 * @returns 注文確認の画面
 */
export default function OrderComplete() {
  // どのブランドのショップとして動いているか（戻り先・お問い合わせの行き先）
  const scope = useShopScope()
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // Checkout から navigate で渡された値
  const location = useLocation()
  /** 渡された値（無ければ null） */
  const state = location.state as OrderCompleteState | null
  // 注文の id（UUID）
  const orderId: string | undefined = state?.orderId
  // 1. 表示した時点の氏名・メール・注文のときのログイン状態（画面の中だけに持つ。履歴の state からはすぐ消す）
  const [personal] = useState<{ name?: string; email?: string; identity?: string; points?: number }>(() => ({
    name: state?.customerName, email: state?.customerEmail, identity: state?.orderIdentity, points: state?.pointsAwarded,
  }))
  // 会員のログイン状態（会員機能が無ければ見ない）
  const memberState = useMemberSession(MEMBERS_ENABLED)
  // 注文のときと違うログイン状態になったことがあるか（true になったら、そのあとは氏名・メールを出さない）
  const [identityMismatch, setIdentityMismatch] = useState(false)

  // 2. 履歴の state から氏名・メール・ログイン状態を消す（注文 ID だけ残す。React Router の履歴の印（key・idx）はそのまま）
  useEffect(() => {
    // 消すものが無ければ何もしない
    if (!state || (state.customerName === undefined && state.customerEmail === undefined && state.orderIdentity === undefined && state.pointsAwarded === undefined)) return
    try {
      /** 今の履歴の state（React Router は usr に画面の state を入れている） */
      const current = (window.history.state ?? {}) as Record<string, unknown>
      window.history.replaceState({ ...current, usr: orderId ? { orderId } : null }, '')
    } catch {
      // 置き換えられない環境では何もしない（画面の表示には影響しない）
    }
    // 表示したときの 1 回だけ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 今のログイン状態（会員機能が無い・確認中・確認に失敗したなら null。null の間は氏名・メールを出さない） */
  const currentIdentity = !MEMBERS_ENABLED || memberState.status === 'loading' || memberState.status === 'error'
    ? null
    : memberState.status === 'signedIn' && memberState.session ? memberState.session.userId : GUEST_IDENTITY

  // 3. ログイン状態の確認が終わって、注文のときと違えば、そのあとは氏名・メールを出さない
  useEffect(() => {
    if (!MEMBERS_ENABLED || currentIdentity === null) return
    if (personal.identity === undefined || currentIdentity !== personal.identity) setIdentityMismatch(true)
  }, [currentIdentity, personal.identity])

  /** 氏名・メールを出してよいか（会員機能があれば、確認が済んで注文のときと同じログイン状態で、違ったことが無いときだけ） */
  const showPersonal = !MEMBERS_ENABLED || (currentIdentity !== null && !identityMismatch && currentIdentity === personal.identity)
  // 注文者の名前（出さないときは undefined）
  const customerName: string | undefined = showPersonal ? personal.name : undefined
  // 確認メールの送り先（出さないときは undefined）
  const customerEmail: string | undefined = showPersonal ? personal.email : undefined
  // 付与したポイント（注文のときと同じログイン状態のときだけ出す。無い・0 なら出さない）
  const pointsAwarded: number | undefined = showPersonal && personal.points && personal.points > 0 ? personal.points : undefined
  // 画面に出す注文番号（UUID の最初の区切りを大文字にしたもの）
  const orderNo = orderId ? orderId.split('-')[0].toUpperCase() : null

  return (
    <>
      <PageMeta title={t('ご注文ありがとうございます', 'Thank You for Your Order')} description={t('ご注文を受け付けました。', 'Your order has been received.')} />
      <div style={{ background: '#faf9f7', minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '60px 24px' }}>
        <div style={{ maxWidth: 520, width: '100%', textAlign: 'center' }}>

          {/* 丸い枠のチェックマーク */}
          <div style={{ width: 64, height: 64, border: '1px solid #c8c0b0', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 36px' }}>
            <svg width="24" height="17" viewBox="0 0 24 17" fill="none">
              <path d="M1 8.5L8.5 16L23 1" stroke="#717171" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>

          <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', color: 'var(--c-muted)', margin: '0 0 16px', textTransform: 'uppercase' }}>
            Order Confirmed
          </p>
          <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(24px, 4vw, 32px)', fontWeight: 300, letterSpacing: '0.06em', margin: '0 0 28px', color: '#1c1c1c', lineHeight: 1.4 }}>
            {customerName
              ? t(`${customerName} 様、ご注文ありがとうございます`, `Thank you for your order, ${customerName}`)
              : t('ご注文ありがとうございます', 'Thank you for your order')}
          </h1>

          {/* 注文番号と確認メール・発送の案内 */}
          <div style={{ background: '#fff', border: '1px solid #e8e3da', padding: '28px 32px', marginBottom: 36, textAlign: 'left' }}>
            {orderNo && (
              <div style={{ marginBottom: 16, paddingBottom: 16, borderBottom: '1px solid #f0ece6' }}>
                <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '1.5px', color: 'var(--c-muted)', margin: '0 0 6px', textTransform: 'uppercase' }}>{t('注文番号', 'Order Number')}</p>
                <p style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 20, color: '#1c1c1c', margin: 0, letterSpacing: '0.1em' }}>{orderNo}</p>
              </div>
            )}
            <p style={{ fontFamily: SANS, fontSize: 14, color: '#3a3a3a', lineHeight: 2, margin: '0 0 12px' }}>
              {t('ご注文を受け付けました。', 'Your order has been received.')}
              {customerEmail && (
                t(
                  <><br /><span style={{ color: '#717171' }}>{customerEmail}</span> に確認メールをお送りします。</>,
                  <><br />A confirmation email will be sent to <span style={{ color: '#717171' }}>{customerEmail}</span>.</>
                )
              )}
              {!customerEmail && t(
                <><br />ご登録いただいたメールアドレスに確認メールをお送りします。</>,
                <><br />A confirmation email will be sent to your registered email address.</>
              )}
            </p>
            {/* ポイントを付与したときの一文 */}
            {pointsAwarded !== undefined && (
              <p style={{ fontFamily: SANS, fontSize: 14, color: '#3a3a3a', lineHeight: 2, margin: '0 0 12px' }}>
                {t(`${pointsAwarded.toLocaleString('ja-JP')} ポイントを付与しました。`, `${pointsAwarded.toLocaleString('en-US')} points have been added to your account.`)}
              </p>
            )}
            {/* ゲストで購入した（未ログインの）人に、会員登録するとポイントが貯まる案内（付与を受けた会員には出さない） */}
            {pointsAwarded === undefined && <PointsPromo variant="afterOrder" style={{ fontFamily: SANS, fontSize: 14, color: '#3a3a3a', lineHeight: 2, margin: '0 0 12px' }} />}
            <p style={{ fontFamily: SANS, fontSize: 13, color: '#717171', lineHeight: 2, margin: 0 }}>
              {t(
                <>発送が完了しましたら、改めてメールでお知らせいたします。<br />ご不明な点は <ContactLink style={{ color: '#717171' }}>お問い合わせフォーム</ContactLink> よりご連絡ください。</>,
                <>We will notify you by email once your order has shipped.<br />If you have any questions, please <ContactLink style={{ color: '#717171' }}>contact us</ContactLink>.</>
              )}
            </p>
          </div>

          {/* ショップ・トップへ戻るボタン */}
          <div style={{ display: 'flex', gap: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
            <Link
              to={scope.shopPath}
              style={{
                padding: '13px 32px', background: '#1c1c1c', color: '#fff',
                textDecoration: 'none', fontFamily: SANS, fontSize: 13, letterSpacing: '2px',
              }}
            >
              {t('ショップに戻る', 'Back to Shop')}
            </Link>
            {/* トップへ。ブランドのスコープは専用ドメインの正規 URL へ直接移動し、それ以外はサイト内リンク */}
            {scope.homeExternal ? (
              <a
                href={scope.homePath}
                style={{
                padding: '13px 32px', border: '1px solid #e8e3da', color: '#717171',
                textDecoration: 'none', fontFamily: SANS, fontSize: 13, letterSpacing: '2px',
                background: '#fff',
              }}
              >
                {t('トップへ', 'Home')}
              </a>
            ) : (
              <Link
                to={scope.homePath}
                style={{
                padding: '13px 32px', border: '1px solid #e8e3da', color: '#717171',
                textDecoration: 'none', fontFamily: SANS, fontSize: 13, letterSpacing: '2px',
                background: '#fff',
              }}
              >
                {t('トップへ', 'Home')}
              </Link>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
