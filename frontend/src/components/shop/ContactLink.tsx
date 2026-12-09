import type { CSSProperties, ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useShopScope } from '../../lib/shop/shopScope'

/**
 * お問い合わせページへのリンク。ショップのスコープに合わせて遷移先を切り替える。
 * 1. 公式ショップ・ei8ht plants ブランドなら、サイト内リンク（Link）で開く
 * 2. ブランドの専用ドメインでは、公式サイトのお問い合わせへ新しいタブのリンク（a）で移る
 * @param props.style - リンクの見た目
 * @param props.children - リンクの文言
 * @returns お問い合わせへのリンク
 */
export default function ContactLink({ style, children }: { style?: CSSProperties; children: ReactNode }) {
  // 現在のショップのスコープ（お問い合わせの行き先を持つ）
  const scope = useShopScope()
  // 公式サイトへ移るときは、チェックアウトの入力が消えないよう新しいタブで開く
  if (scope.contactExternal) return <a href={scope.contactUrl} target="_blank" rel="noopener noreferrer" style={style}>{children}</a>
  return <Link to={scope.contactUrl} style={style}>{children}</Link>
}
