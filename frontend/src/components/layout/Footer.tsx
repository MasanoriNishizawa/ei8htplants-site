import { Link, useLocation } from 'react-router-dom'
import { useT } from '../../lib/lang/lang'
import { BRAND, BRANDS, TEXT_LOGO } from '../../lib/brand/brands'
import { BRAND_SITE_URLS } from '../../lib/brand/siteHost'
import { MEMBERS_ENABLED, MEMBER_PATHS } from '../../lib/member/memberConfig'

/** 特定商取引法のリンクを出すページのパス（ショップ・カート・チェックアウト・注文完了とその下の階層） */
const SHOP_PATHS = ['/official/shop', '/official/cart', '/official/checkout', '/official/order', '/ei8htplants/shop', '/habitatoides/shop', '/hue/shop']

/** 「Pages」の列に並べるサイト内のリンク（ヘッダーのナビと同じ並び＋ホーム。to: パス、label: 表示名） */
const NAV_LINKS = [
  { to: '/', label: 'Home' },
  { to: '/official/brands', label: 'Brands' },
  { to: '/official/events', label: 'Events' },
  { to: '/official/shop', label: 'Shop' },
  { to: '/official/stockists', label: 'Stockists' },
  { to: '/official/concept', label: 'Concept' },
  { to: '/official/contact', label: 'Contact' },
]

/**
 * 「More」の列に並べる、ヘッダーのナビから外したページへのリンク（ページ自体は残している）。
 * 会員機能の公開フラグがあるときだけ、最後に会員の入口（Account）を足す
 * （狭い画面ではショップのヘッダーの Account を隠すので、ここから入れるようにする）
 */
const MORE_LINKS = [
  { to: '/official/gallery', label: 'Gallery' },
  { to: '/official/collaborations', label: 'Collaborations' },
  { to: '/official/media', label: 'Media' },
  { to: '/official/journal', label: 'Journal' },
  ...(MEMBERS_ENABLED ? [{ to: MEMBER_PATHS.home, label: 'Account' }] : []),
]

/** 「Brand」の列に並べるブランドページへのリンク */
const BRAND_LINKS = [
  { href: BRAND_SITE_URLS.ei8htplants, label: BRAND.ei8htPlants.name },
  { href: BRAND_SITE_URLS['habitat-oides'], label: BRAND.habitatOides.name },
  { href: BRAND_SITE_URLS.hue, label: BRAND.hue.name },
]

/** ロゴの下に並べる、3 ブランドの Instagram のアカウントへのリンク */
const IG_LINKS = BRANDS.map((b) => ({ href: b.instagramUrl, label: b.instagramHandle }))

/** フッターの各リンク（Instagram・メニュー・ブランド）の文字の見た目（13px・大文字・補足色。補足色は読める濃さ） */
const linkStyle: React.CSSProperties = {
  fontSize: 'var(--brand-type-caption)', letterSpacing: '0.08em', textDecoration: 'none',
  color: 'var(--c-muted)', transition: 'color 0.2s', textTransform: 'uppercase',
  fontWeight: 400, lineHeight: 1.6,
}

/** 列の見出し（Pages・More・Brands）の文字の見た目（12px・補足色） */
const columnHeadingStyle: React.CSSProperties = {
  fontSize: 'var(--brand-type-meta)', letterSpacing: '0.12em', color: 'var(--c-muted)',
  textTransform: 'uppercase', margin: '0 0 16px', fontWeight: 500,
}

/**
 * サイト共通フッター。プライバシーポリシーのリンクは全ページ、特定商取引法リンクはショップ系ページのみ表示する
 * @returns フッターの要素
 */
export default function Footer() {
  // 今のページのパス（特定商取引法のリンクを出すかの判定に使う）
  const { pathname } = useLocation()
  // フッターに表示する文言を現在の言語へ変換する関数
  const t = useT()
  // ショップ・チェックアウト・注文完了ページのみ特定商取引法リンクを表示
  const showLegal = SHOP_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))

  return (
    // marginTop: 'auto' で、中身が短いページでもフッターを画面の下端に寄せる
    <footer style={{ background: 'var(--c-bg)', borderTop: '1px solid var(--c-border)', marginTop: 'auto' }}>
      {/* 横幅を制限し、画面幅に応じた余白を設けるフッター内部のラッパー */}
      <div style={{ maxWidth: 1200, margin: '0 auto', padding: 'clamp(48px, 7vw, 80px) clamp(20px, 4vw, 48px) 40px' }}>

        {/* 上段: 左にロゴと Instagram、右に Pages・Brand のリンクの列 */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '48px 64px', marginBottom: 56 }}>
          {/* ロゴ（トップへ）と Instagram のリンク */}
          <div style={{ minWidth: 180 }}>
            <Link to="/">
              <img loading="lazy" decoding="async" src={TEXT_LOGO} alt="ei8ht plants" style={{ height: 22, display: 'block', marginBottom: 24, opacity: 0.85 }} />
            </Link>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {IG_LINKS.map(({ href, label }) => (
                <a key={href} href={href} target="_blank" rel="noopener noreferrer"
                  style={{ ...linkStyle, fontSize: 'var(--brand-type-meta)', textTransform: 'none' }}
                  onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                  onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
                >
                  {label}
                </a>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', gap: '40px 56px', flexWrap: 'wrap' }}>
            {/* Pages: サイト内のページへのリンク */}
            <div>
              <p style={columnHeadingStyle}>Pages</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {NAV_LINKS.map(({ to, label }) => (
                  <Link key={to} to={to} style={linkStyle}
                    onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                    onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
                  >
                    {label}
                  </Link>
                ))}
              </div>
            </div>

            {/* More: ヘッダーのナビから外したページ（Gallery・Collaborations・Media・Journal。会員機能の公開時は Account も）へのリンク */}
            <div>
              <p style={columnHeadingStyle}>More</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {MORE_LINKS.map(({ to, label }) => (
                  <Link key={to} to={to} style={linkStyle}
                    onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                    onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
                  >
                    {label}
                  </Link>
                ))}
              </div>
            </div>

            {/* Brands: ブランドページへのリンク */}
            <div>
              <p style={columnHeadingStyle}>Brands</p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {BRAND_LINKS.map(({ href, label }) => (
                  <a key={href} href={href} target="_blank" rel="noopener noreferrer" style={linkStyle}
                    onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                    onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
                  >
                    {label}
                  </a>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* 下段: 商標の注記と、プライバシーポリシー・特定商取引法・著作権表示 */}
        <div style={{ borderTop: '1px solid var(--c-border)', paddingTop: 28, display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
          <p style={{ fontSize: 'var(--brand-type-meta)', color: 'var(--c-muted)', margin: 0, letterSpacing: '0.02em', lineHeight: 1.7 }}>
            {t('※「HABITATSTYLE / ハビタットスタイル」は Shabomaniac! (およびTHE SUCCULENTIST)の登録商標です。', '※ "HABITATSTYLE" is a registered trademark of Shabomaniac! (and THE SUCCULENTIST).')}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 24px' }}>
            {/* プライバシーポリシーは全ページに表示する（アクセス解析の利用を知らせるため） */}
            <Link to="/official/privacy" style={{ ...linkStyle, fontSize: 'var(--brand-type-meta)' }}
              onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
              onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
            >
              {t('プライバシーポリシー', 'Privacy Policy')}
            </Link>
            {/* 会員規約は会員機能が有効なときだけ（公開前にリンクだけ出ないように） */}
            {MEMBERS_ENABLED && (
              <Link to="/official/member-terms" style={{ ...linkStyle, fontSize: 'var(--brand-type-meta)' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
              >
                {t('会員規約', 'Member Terms')}
              </Link>
            )}
            {/* 特定商取引法はショップ系のページだけ */}
            {showLegal && (
              <Link to="/official/legal" style={{ ...linkStyle, fontSize: 'var(--brand-type-meta)' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
              >
                {t('特定商取引法', 'Legal Notice')}
              </Link>
            )}
            {/* 送料表もショップ系のページだけ（購入前に送料を確かめられるようにする） */}
            {showLegal && (
              <Link to="/official/shipping" style={{ ...linkStyle, fontSize: 'var(--brand-type-meta)' }}
                onMouseEnter={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-ink)' }}
                onMouseLeave={(e) => { (e.currentTarget as HTMLAnchorElement).style.color = 'var(--c-muted)' }}
              >
                {t('送料表', 'Shipping Rates')}
              </Link>
            )}
            <span style={{ fontSize: 'var(--brand-type-meta)', color: 'var(--c-muted)', letterSpacing: '0.02em' }}>
              &copy; {new Date().getFullYear()} ei8ht plants
            </span>
          </div>
        </div>

      </div>
    </footer>
  )
}
