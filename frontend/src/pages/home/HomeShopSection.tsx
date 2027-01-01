import { Link } from 'react-router-dom'
import { formatYen } from '../../lib/format'
import type { Product } from '../../lib/api/api'
import { SERIF, SANS } from './homeTypography'
import { useT } from '../../lib/lang/lang'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'

/** ショップ枠の描画に必要な商品一覧 */
interface HomeShopSectionProps {
  /** 親で取得し、表示件数を絞った商品一覧 */
  products: Product[]
}

/** 商品配列を受け取り、公式HOMEのショップカードを描画する。
 * @param props - 表示対象の商品一覧
 * @returns ショップの見出しと商品カード
 */
export default function HomeShopSection({ products }: HomeShopSectionProps) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  return (
    <section style={{ maxWidth: 1200, margin: '0 auto', padding: 'clamp(56px, 8vw, 96px) clamp(24px, 4vw, 48px)' }}>
      {/* 見出し行: 左に見出し（明朝・立体）、右に一覧への下線リンク（index.css の .site-link）。画面に入るとふわっと表示する */}
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 32, gap: 16, flexWrap: 'wrap' }} data-reveal>
        <h2 style={{ fontFamily: SERIF, fontSize: 'var(--brand-type-subheading)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0, color: 'var(--c-ink)' }}>
          {t('ショップの新着', 'New in the shop')}
        </h2>
        <Link to="/official/shop" className="site-link">
          {t('すべての商品', 'View all')}
        </Link>
      </div>
      {/* 商品カードの並び（画面に入るとふわっと表示する） */}
      <div className="home-shop-grid" data-reveal>
        {products.map((p) => (
          // ホバー・キーボード選択で画像を拡大する（index.css の .home-shop-card / .home-zoom-img）
          <Link key={p.id} to={`/official/shop/${p.id}`} className="home-shop-card" style={{ textDecoration: 'none', color: 'inherit', display: 'block' }}>
            <div>
              <div style={{ position: 'relative', aspectRatio: '1/1', background: 'var(--c-border)', overflow: 'hidden', marginBottom: 16 }}>
                {p.image_urls[0] ? (
                  <img loading="lazy" decoding="async" {...thumbProps(p.image_urls[0], THUMB_SIZES.productCard)} alt={p.name} className="home-zoom-img" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                ) : (
                  <div style={{ width: '100%', height: '100%', background: 'var(--c-placeholder, var(--c-border))' }} />
                )}
                {p.stock === 0 && (
                  <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontFamily: SANS, fontSize: 'var(--brand-type-meta)', letterSpacing: '4px', color: '#ffffff', border: '1px solid rgba(255,255,255,0.6)', padding: '8px 16px' }}>SOLD OUT</span>
                  </div>
                )}
              </div>
              <p style={{ fontFamily: SERIF, fontSize: 'var(--brand-type-body)', color: 'var(--c-ink)', margin: '0 0 8px', lineHeight: 1.5 }}>{p.name}</p>
              {/* 金額: 売り切れの商品は出さない（画像の上の「SOLD OUT」だけにする） */}
              {p.stock > 0 && <p style={{ fontFamily: SANS, fontSize: 'var(--brand-type-body-small)', color: 'var(--c-body)', margin: 0 }}>{formatYen(p.price)}</p>}
            </div>
          </Link>
        ))}
      </div>
    </section>
  )
}
