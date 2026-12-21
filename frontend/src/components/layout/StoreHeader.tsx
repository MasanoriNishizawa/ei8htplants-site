import { Link, NavLink, useLocation } from 'react-router-dom'
import { useCart } from '../../lib/cart/cart'
import { TEXT_LOGO } from '../../lib/brand/brands'
import { useLang } from '../../lib/lang/lang'
import { MEMBERS_ENABLED, MEMBER_PATHS } from '../../lib/member/memberConfig'

/** ヘッダーの文字に使うゴシック体 */
const SANS = "'Noto Sans JP', sans-serif"

/**
 * ナビの文字リンクの見た目（公式サイトのヘッダー Header.tsx と同じ 14px・太さ 500・大文字。選択中は濃い文字と下線）
 * @param isActive - 今いるページなら true
 * @returns リンクに当てるインラインスタイル
 */
const navItemStyle = (isActive: boolean): React.CSSProperties => ({
  fontFamily: SANS, fontSize: 'var(--brand-type-navigation)', fontWeight: 500, letterSpacing: '0.1em',
  textDecoration: 'none', textTransform: 'uppercase', whiteSpace: 'nowrap',
  color: isActive ? 'var(--c-ink)' : 'var(--c-muted)',
  borderBottom: isActive ? '1px solid var(--c-ink)' : '1px solid transparent',
  padding: '4px 0',
})

/**
 * ショップ・ジャーナル・チェックアウト用のコンパクトなヘッダー（ロゴ・Shop / Journal のリンク・カートの点数・言語の切り替え）。
 * 狭い画面では「Official Site」と会員の入口「Account」を隠し（ロゴもトップへのリンクなので。Account はフッターからも入れる）、
 * ロゴが潰れないようにする（index.css の .store-header-*）
 * @returns ヘッダーの要素
 */
export default function StoreHeader() {
  // カートの中身
  const { items } = useCart()
  // カートに入っている商品の点数の合計（数量の合計）
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)
  // 今のページのパス
  const { pathname } = useLocation()
  // カート・チェックアウト・注文完了ページではカートボタンをリンクではなくテキスト表示にする（カートページ自体が現在地のため）
  const isCheckout = pathname === '/official/cart' || pathname === '/official/checkout' || pathname === '/official/order/complete'
  // 今の表示言語と切り替え関数（公開サイトのヘッダーと同じ）
  const { lang, toggle: toggleLang } = useLang()

  return (
    // 画面上端に固定した高さ 64px のバー。公式サイトのヘッダーと同じエクリュの地・下の細い線（StoreLayout の main の paddingTop と合わせる）
    <header style={{
      position: 'fixed', top: 0, left: 0, width: '100%',
      background: 'var(--c-bg)',
      borderBottom: '1px solid var(--c-border)',
      zIndex: 1000,
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      padding: '0 clamp(16px, 4vw, 48px)', boxSizing: 'border-box', height: 64,
    }}>
      {/* 左: ロゴ（トップページへ）+ Shop / Journal の切り替え */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 'clamp(12px, 3vw, 20px)', minWidth: 0 }}>
        {/* ロゴは縮めない（右側の部品が増えても潰れないように） */}
        <Link to="/" style={{ display: 'flex', alignItems: 'center', textDecoration: 'none', flexShrink: 0 }}>
          <img
            src={TEXT_LOGO}
            alt="ei8ht plants"
            style={{ height: 26, width: 'auto', objectFit: 'contain' }}
          />
        </Link>
        {/* ショップとジャーナルの切り替え（表示中のほうに下線） */}
        <nav style={{ display: 'flex', gap: 'clamp(14px, 3vw, 28px)', alignItems: 'center' }}>
          {[{ to: '/official/shop', label: 'Shop' }, { to: '/official/journal', label: 'Journal' }].map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              style={({ isActive }) => navItemStyle(isActive)}
            >
              {label}
            </NavLink>
          ))}
        </nav>
      </div>

      {/* 右: ブランドサイトへ戻る + 言語の切り替え + カート */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 'clamp(8px, 2.5vw, 20px)', flexShrink: 0 }}>
        {/* 公式サイト（トップページ）へ戻る文字リンク。ほかのナビ項目と同じ見た目（狭い画面では index.css で隠す。ロゴからも戻れる） */}
        <Link
          to="/"
          className="store-header-official"
          style={navItemStyle(false)}
        >
          Official Site
        </Link>
        {/* 会員の入口（会員機能の公開フラグがあるときだけ。ほかのナビ項目と同じ見た目。/member 以下を開いている間は選択中の見た目）。
            狭い画面ではロゴ・ナビ・カートと重ならないよう index.css で隠す（フッターの「More」の列の Account から入れる） */}
        {MEMBERS_ENABLED && (
          <NavLink to={MEMBER_PATHS.home} className="store-header-account" style={({ isActive }) => navItemStyle(isActive || pathname.startsWith(`${MEMBER_PATHS.home}/`))}>
            Account
          </NavLink>
        )}
        {/* 言語切り替えボタン（公開サイトのヘッダーと同じ見た目・動き） */}
        <button
          type="button"
          className="header-lang-btn"
          onClick={toggleLang}
          aria-label={lang === 'ja' ? 'Switch to English' : '日本語に切り替える'}
        >
          {lang === 'ja' ? 'EN' : 'JA'}
        </button>
        {/* カートに商品があるときだけ、カートページへのリンクを出す */}
        {!isCheckout && cartCount > 0 && (
          <Link
            to="/official/cart"
            style={{ fontFamily: SANS, fontSize: 'var(--brand-type-meta)', letterSpacing: '1px', textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 6, background: 'var(--c-ink)', color: '#f8f7f3', padding: '7px clamp(10px, 2.5vw, 16px)', whiteSpace: 'nowrap' }}
          >
            Cart &nbsp;<span style={{ fontVariantNumeric: 'tabular-nums' }}>{cartCount}</span>
          </Link>
        )}
        {/* チェックアウト中は点数だけを文字で出す */}
        {isCheckout && cartCount > 0 && (
          <span style={{ fontFamily: SANS, fontSize: 'var(--brand-type-meta)', letterSpacing: '1px', color: 'var(--c-muted)', whiteSpace: 'nowrap' }}>
            {cartCount} item{cartCount > 1 ? 's' : ''}
          </span>
        )}
      </div>
    </header>
  )
}
