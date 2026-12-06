import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type Product, type Article, PRODUCT_CATEGORIES } from '../../lib/api/api'
import LoadError from '../../components/loadError/LoadError'
import { useApi } from '../../hooks/useApi'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import ShareButtons from '../../components/ShareButtons'
import { formatYen } from '../../lib/format'

/** 見出し用（明朝体）の書体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文用（ゴシック体）の書体 */
const SANS = "'Noto Sans JP', sans-serif"

/** セクションの小さな見出し（「Category」など）の見た目 */
const SECTION_LABEL: React.CSSProperties = {
  fontFamily: SANS, fontSize: 9, letterSpacing: '3px', textTransform: 'uppercase',
  color: 'var(--c-faint)', margin: '0 0 6px',
}

/**
 * ショップページ。ジャーナル記事・カテゴリー別商品一覧・フローティングカートボタンを提供する
 * @returns ショップの画面
 */
export default function Shop() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 5 件目以降の記事（バックログ）を開いているか
  const [backlogOpen, setBacklogOpen] = useState(false)
  // 選んでいるカテゴリー（null はすべて）
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  // カートの中身
  const { items } = useCart()
  // カートに入っている数量の合計（右下のカートボタン用）
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)

  // 商品と記事をまとめて取る。失敗は error に入り、「販売中の商品はありません」とは分けて案内する
  const { data, loading, error, reload } = useApi(
    () => Promise.all([api.products.list(), api.articles.list()]),
    [],
  )
  // 商品と記事（取得前・失敗時は空）
  const products: Product[] = data?.[0] ?? []
  /** まとめて取得した結果の2番目にある記事一覧 */
  const articles: Article[] = data?.[1] ?? []

  // 最初から出す最新の 4 記事
  const latestArticles = articles.slice(0, 4)
  // 「Backlog」ボタンで開く 5 件目以降の記事
  const backlogArticles = articles.slice(4)
  // カテゴリーで絞り込んだ商品
  const filteredProducts = activeCategory
    ? products.filter((p) => p.category === activeCategory)
    : products
  // 商品に実際に使われているカテゴリー（タブに出すのは、このうち PRODUCT_CATEGORIES にあるものを決まった順で）
  const usedCategories = Array.from(new Set(products.map((p) => p.category).filter(Boolean))) as string[]

  return (
    <>
      <PageMeta title="Shop" description="ei8ht plants オンラインストア" />

      <div style={{ background: 'var(--c-bg)', minHeight: '100vh' }}>
        <div style={{ maxWidth: 1200, margin: '0 auto', padding: 'clamp(32px, 5vw, 56px) clamp(16px, 3vw, 40px) 80px' }}>

          {/* 読み込み中・失敗・中身のどれか 1 つを出す */}
          {loading ? (
            <div role="status" style={{ textAlign: 'center', padding: '80px 0' }}>
              <p style={{ fontFamily: SANS, color: 'var(--c-faint)', fontSize: 11, letterSpacing: 3 }}>{t('読み込み中...', 'Loading...')}</p>
            </div>
          ) : error ? (
            <LoadError onRetry={reload} />
          ) : (
            <>
              {/* ── Journal ──（記事が 1 件以上あるときだけ） */}
              {articles.length > 0 && (
                <section style={{ marginBottom: 'clamp(40px, 6vw, 64px)' }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 20 }}>
                    <div>
                      <p style={SECTION_LABEL}>Journal</p>
                      <h2 style={{ fontFamily: SERIF, fontSize: 'clamp(20px, 2.5vw, 26px)', fontWeight: 300, fontStyle: 'italic', letterSpacing: '0.05em', margin: 0, color: 'var(--c-ink)' }}>
                        From the Blog
                      </h2>
                    </div>
                    <Link to="/official/journal" style={{ fontFamily: SANS, fontSize: 10, color: 'var(--c-muted)', textDecoration: 'none', letterSpacing: '2px', textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
                      All →
                    </Link>
                  </div>

                  {/* 最新4記事 */}
                  <div className="shop-journal-grid">
                    {latestArticles.map((a) => (
                      <ArticleCard key={a.id} article={a} />
                    ))}
                  </div>

                  {/* バックログ（5 件目以降。ボタンで開閉する） */}
                  {backlogArticles.length > 0 && (
                    <>
                      {backlogOpen && (
                        <div className="shop-journal-grid" style={{ marginTop: 12 }}>
                          {backlogArticles.map((a) => (
                            <ArticleCard key={a.id} article={a} />
                          ))}
                        </div>
                      )}
                      <div style={{ marginTop: 16, textAlign: 'center' }}>
                        <button
                          onClick={() => setBacklogOpen((v) => !v)}
                          style={{ fontFamily: SANS, fontSize: 10, letterSpacing: '2px', textTransform: 'uppercase', color: 'var(--c-muted)', background: 'none', border: '1px solid var(--c-border)', padding: '8px 24px', cursor: 'pointer' }}
                        >
                          {backlogOpen ? 'Close' : `Backlog +${backlogArticles.length}`}
                        </button>
                      </div>
                    </>
                  )}
                </section>
              )}

              <hr style={{ border: 'none', borderTop: '1px solid var(--c-border)', margin: '0 0 clamp(32px, 5vw, 48px)' }} />

              {/* ── Products ── */}
              <section>
                <div style={{ marginBottom: 16 }}>
                  <p style={SECTION_LABEL}>Online Store</p>
                  <h2 style={{ fontFamily: SERIF, fontSize: 'clamp(20px, 2.5vw, 26px)', fontWeight: 300, fontStyle: 'italic', letterSpacing: '0.05em', margin: 0, color: 'var(--c-ink)' }}>
                    All Items
                  </h2>
                </div>

                {/* カテゴリーフィルター（選んでいるタブに下線。横にスクロールできる） */}
                {usedCategories.length > 0 && (
                  <div style={{ display: 'flex', gap: 0, overflowX: 'auto', borderBottom: '1px solid var(--c-border)', marginBottom: 28, scrollbarWidth: 'none' }}>
                    <button
                      onClick={() => setActiveCategory(null)}
                      style={{ fontFamily: SANS, fontSize: 11, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === null ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === null ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                    >
                      {t('すべて', 'All')}
                    </button>
                    {PRODUCT_CATEGORIES.filter((c) => usedCategories.includes(c)).map((cat) => (
                      <button
                        key={cat}
                        onClick={() => setActiveCategory(cat)}
                        style={{ fontFamily: SANS, fontSize: 11, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === cat ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === cat ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}

                {/* 商品が無いときの案内（全体で 0 件か、このカテゴリーだけ 0 件かで文を変える） */}
                {filteredProducts.length === 0 ? (
                  <p style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-faint)', padding: '40px 0' }}>
                    {products.length === 0
                      ? t('現在販売中の商品はありません。', 'No products available.')
                      : t('このカテゴリーの商品はありません。', 'No products in this category.')}
                  </p>
                ) : (
                  <div className="shop-product-grid">
                    {filteredProducts.map((p) => (
                      <ProductCard key={p.id} product={p} />
                    ))}
                  </div>
                )}

                {/* ショップのページのシェアボタン */}
                <div style={{ marginTop: 48, paddingTop: 32, borderTop: '1px solid var(--c-border)' }}>
                  <ShareButtons url={`${window.location.origin}/official/shop`} text="ei8ht plants Shop" />
                </div>
              </section>
            </>
          )}
        </div>
      </div>

      {/* フローティングカート（カートに商品があるときだけ右下に固定して出す） */}
      {cartCount > 0 && (
        <div style={{ position: 'fixed', bottom: 28, right: 28, zIndex: 100 }}>
          <Link
            to="/official/checkout"
            style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--c-ink)', color: '#fffdf9', textDecoration: 'none', padding: '11px 22px', fontFamily: SANS, fontSize: 11, letterSpacing: '1px', boxShadow: '0 4px 20px rgba(0,0,0,0.18)' }}
          >
            Cart &nbsp;{cartCount}
          </Link>
        </div>
      )}
    </>
  )
}

/**
 * ショップページ内で使うコンパクトな記事カード
 * @param article - 表示する記事データ
 * @returns 記事ページへのリンク（マウスを乗せると画像が少し拡大する）
 */
function ArticleCard({ article }: { article: Article }) {
  return (
    <Link to={`/official/journal/${article.id}`} style={{ textDecoration: 'none', color: 'inherit', display: 'block' }}>
      <div
        onMouseEnter={(e) => {
          // 記事カード内の画像を取得し、ポインターが入ったときに少し拡大する
          const img = e.currentTarget.querySelector('img') as HTMLImageElement | null
          if (img) img.style.transform = 'scale(1.04)'
        }}
        onMouseLeave={(e) => {
          // 記事カード内の画像を取得し、ポインターが離れたときに元の倍率へ戻す
          const img = e.currentTarget.querySelector('img') as HTMLImageElement | null
          if (img) img.style.transform = 'scale(1)'
        }}
      >
        <div style={{ overflow: 'hidden', background: '#e8e3da', aspectRatio: '3/2', marginBottom: 10 }}>
          {article.image_urls[0] ? (
            <img src={article.image_urls[0]} alt={article.title} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
          ) : (
            <div style={{ width: '100%', height: '100%', background: '#e0dbd2' }} />
          )}
        </div>
        <p style={{ fontFamily: SERIF, fontSize: 'clamp(12px, 1.2vw, 14px)', color: 'var(--c-ink)', margin: 0, lineHeight: 1.5, letterSpacing: '0.02em' }}>
          {article.title}
        </p>
      </div>
    </Link>
  )
}

/**
 * 商品サムネイル・名前・価格を表示するカードコンポーネント
 * @param product - 表示する商品データ
 * @returns 商品ページへのリンク（マウスを乗せると画像が少し拡大する）
 */
function ProductCard({ product }: { product: Product }) {
  return (
    <Link to={`/official/shop/${product.id}`} style={{ textDecoration: 'none', color: 'inherit', display: 'block' }}>
      <div
        onMouseEnter={(e) => {
          // 商品カード内の画像を取得し、ポインターが入ったときに少し拡大する
          const img = e.currentTarget.querySelector('img') as HTMLImageElement | null
          if (img) img.style.transform = 'scale(1.04)'
        }}
        onMouseLeave={(e) => {
          // 商品カード内の画像を取得し、ポインターが離れたときに元の倍率へ戻す
          const img = e.currentTarget.querySelector('img') as HTMLImageElement | null
          if (img) img.style.transform = 'scale(1)'
        }}
      >
        <div style={{ overflow: 'hidden', background: '#e8e3da', aspectRatio: '1/1', marginBottom: 12, position: 'relative' }}>
          {product.image_urls[0] ? (
            <img src={product.image_urls[0]} alt={product.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
          ) : (
            <div style={{ width: '100%', height: '100%', background: '#e0dbd2' }} />
          )}
          {/* 在庫切れは画像を暗くして「SOLD OUT」を重ねる */}
          {product.stock === 0 && (
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(26,26,24,0.36)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <span style={{ fontFamily: SANS, fontSize: 9, letterSpacing: '3px', color: '#fffdf9', border: '1px solid rgba(255,253,249,0.6)', padding: '5px 14px' }}>SOLD OUT</span>
            </div>
          )}
        </div>
        <p style={{ fontFamily: SANS, fontSize: 9, letterSpacing: '2px', color: 'var(--c-faint)', margin: '0 0 5px', textTransform: 'uppercase' }}>
          ei8ht plants
        </p>
        <p style={{ fontFamily: SERIF, fontSize: 'clamp(13px, 1.3vw, 15px)', color: 'var(--c-ink)', margin: '0 0 5px', lineHeight: 1.5 }}>
          {product.name}
        </p>
        <p style={{ fontFamily: SANS, fontSize: 12, color: product.stock === 0 ? 'var(--c-faint)' : 'var(--c-muted)', margin: 0 }}>
          {formatYen(product.price)}
        </p>
      </div>
    </Link>
  )
}
