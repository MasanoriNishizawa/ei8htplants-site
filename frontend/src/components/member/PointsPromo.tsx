import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../../lib/api/api'
import { useT } from '../../lib/lang/lang'
import { MEMBERS_ENABLED, MEMBER_PATHS } from '../../lib/member/memberConfig'
import { useMemberSession } from '../../lib/member/memberAuth'

/** PointsPromo の文言の種類 */
export type PointsPromoVariant = 'short' | 'checkout' | 'afterOrder' | 'benefits'

/** PointsPromo の引数 */
interface PointsPromoProps {
  /** 文言の種類（short: 1 行の案内 / checkout: 購入画面 / afterOrder: 注文完了後 / benefits: 会員登録画面の特典の説明） */
  variant: PointsPromoVariant
  /** true なら、ログイン状態を確認せずに出す（呼び出し側が未ログインと分かっているとき。既定は false = 未ログインのときだけ出す） */
  skipSessionCheck?: boolean
  /** 外側の段落に足すスタイル（余白などの調整用） */
  style?: CSSProperties
}

/**
 * 付与率（1 = 0.01%）を、画面に出す百分率の文字列にする（100 -> "1"、150 -> "1.5"、25 -> "0.25"）。
 * @param rateBp - 付与率（1 = 0.01%）
 * @returns 百分率の文字列（末尾の 0 は付けない）
 */
export function formatRatePercent(rateBp: number): string {
  return String(Math.round(rateBp) / 100)
}

/**
 * ポイント機能の公開の状態を読み、案内を出してよいときだけ付与率（rate_bp）を返すフック。
 * 1. 呼び出し側が有効（active）で、会員機能が公開されているときだけ GET /api/points/status を呼ぶ
 * 2. スイッチ OFF・取得失敗（503・429・通信断）・付与率が 0 以下・数値でないときは null（案内を出さない）
 * @param active - false なら読まない
 * @returns 付与率。出さないときは null
 */
function usePointsPublicRate(active: boolean): number | null {
  // 読み込んだ付与率（出さないときは null）
  const [rateBp, setRateBp] = useState<number | null>(null)
  useEffect(() => {
    if (!active || !MEMBERS_ENABLED) { setRateBp(null); return }
    // 画面を離れたあとの結果を使わないための印
    let cancelled = false
    ;(async () => {
      try {
        const r = await api.pointsPublic.status()
        const ok = r.enabled === true && typeof r.rate_bp === 'number' && Number.isFinite(r.rate_bp) && r.rate_bp > 0
        if (!cancelled) setRateBp(ok ? r.rate_bp : null)
      } catch {
        if (!cancelled) setRateBp(null)
      }
    })()
    return () => { cancelled = true }
  }, [active])
  return rateBp
}

/** 案内の文字（小さめ・灰色。購入画面の会員の案内と同じ） */
const baseStyle: CSSProperties = { fontSize: 13, lineHeight: 1.9, color: 'var(--c-body)', margin: 0 }

/** 案内の中のリンク（濃い文字・下線） */
const linkStyle: CSSProperties = { color: 'var(--c-ink)', textDecoration: 'underline', textUnderlineOffset: 3 }

/**
 * 「会員登録するとポイントが貯まる」の案内（公開サイトの各所で使い回す）。
 * 表示条件: 会員機能が公開されている・（既定では）未ログイン・ポイント機能のスイッチが ON・付与率が 1 以上。
 * どれかを満たさない・取得に失敗したときは何も出さない（購入や表示を壊さない）。付与率は API の値から計算して出す。
 * ログイン確認（useMemberSession）は、確認が要るときだけ別の部品で行う（確認を省くときは会員の仕組みを呼ばない）
 * @param props - 文言の種類・ログイン確認の省略・スタイル
 * @returns 案内の段落。出さないときは null
 */
export default function PointsPromo(props: PointsPromoProps) {
  // 会員機能が公開されていなければ何もしない（MEMBERS_ENABLED はビルド時に決まる定数なので、フックの呼び出し順は変わらない）
  if (!MEMBERS_ENABLED) return null
  return props.skipSessionCheck ? <PointsPromoBody {...props} signedOut /> : <PointsPromoWithSession {...props} />
}

/**
 * ログイン状態を確認し、未ログインのときだけ案内の本体を出す。
 * @param props - PointsPromo と同じ引数
 * @returns 案内。出さないときは null
 */
function PointsPromoWithSession(props: PointsPromoProps) {
  // ログイン状態
  const memberState = useMemberSession(true)
  return <PointsPromoBody {...props} signedOut={memberState.status === 'signedOut'} />
}

/**
 * 案内の本体。未ログインと分かっているときだけ付与率を読み、文を出す。
 * @param props - PointsPromo と同じ引数に、未ログインかどうか（signedOut）を足したもの
 * @returns 案内。出さないときは null
 */
function PointsPromoBody({ variant, style, signedOut }: PointsPromoProps & { signedOut: boolean }) {
  const t = useT()
  // 未ログインのときだけ付与率を読む
  const rateBp = usePointsPublicRate(signedOut)
  if (!signedOut || rateBp === null) return null
  // 付与率の百分率
  const pct = formatRatePercent(rateBp)
  return (
    <p data-testid="points-promo" style={{ ...baseStyle, ...style }}>
      {variant === 'short' && t(
        <><Link to={MEMBER_PATHS.register} style={linkStyle}>会員登録</Link>すると、お買い物のたびにポイントが貯まります（商品代金の {pct}%）。</>,
        <><Link to={MEMBER_PATHS.register} style={linkStyle}>Create an account</Link> to earn points on every purchase ({pct}% of the item total).</>,
      )}
      {variant === 'checkout' && t(
        <><Link to={MEMBER_PATHS.register} style={linkStyle}>会員登録</Link>すると、お買い物のたびにポイントが貯まります（商品代金の {pct}%）。すでに会員の方は<Link to={MEMBER_PATHS.login} style={linkStyle}>ログイン</Link>してください。</>,
        <>Members earn points on every purchase ({pct}% of the item total). <Link to={MEMBER_PATHS.register} style={linkStyle}>Create an account</Link> or <Link to={MEMBER_PATHS.login} style={linkStyle}>log in</Link> to start earning.</>,
      )}
      {variant === 'afterOrder' && t(
        <><Link to={MEMBER_PATHS.register} style={linkStyle}>会員登録</Link>していただくと、次回以降のお買い物でポイントが貯まります（商品代金の {pct}%）。</>,
        <><Link to={MEMBER_PATHS.register} style={linkStyle}>Create an account</Link> to earn points on your next purchases ({pct}% of the item total).</>,
      )}
      {variant === 'benefits' && t(
        `会員になると、お買い物のたびにポイントが貯まります（商品代金の ${pct}%・送料を除く）。貯まったポイントは 1 ポイント 1 円として、100 ポイントから 100 ポイント単位で使えます。有効期限は最後のご購入から 1 年です。`,
        `Members earn points on every purchase (${pct}% of the item total, excluding shipping). 1 point is worth 1 yen, and points can be used from 100 points in units of 100. Points expire one year after your last purchase.`,
      )}
    </p>
  )
}
