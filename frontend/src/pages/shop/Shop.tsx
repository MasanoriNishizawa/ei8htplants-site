import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, type Product, type Article, PRODUCT_CATEGORIES } from '../../lib/api/api'
import LoadError from '../../components/loadError/LoadError'
import { useApi } from '../../hooks/useApi'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import ShareButtons from '../../components/ShareButtons'
import { formatYen } from '../../lib/format'
import { useFavorites } from '../../hooks/useFavorites'
import FavoriteButton from '../../components/shop/FavoriteButton'
import { useShopScope } from '../../lib/shop/shopScope'
import { trackEcommerce } from '../../lib/analytics'
import { toEcommerceItem, trackFavoriteToggle } from '../../lib/shop/ecommerceItems'

/** 並び替えの種類（recommended は API が返す並び＝おすすめ順） */
type SortKey = 'recommended' | 'newest' | 'priceAsc' | 'priceDesc'
/** 並び替えの選択肢（URL の ?sort= の値・日本語・英語） */
const SORT_OPTIONS: { key: SortKey; ja: string; en: string }[] = [
  { key: 'recommended', ja: 'おすすめ順', en: 'Recommended' },
  { key: 'newest', ja: '新着順', en: 'Newest' },
  { key: 'priceAsc', ja: '価格の安い順', en: 'Price: Low to High' },
  { key: 'priceDesc', ja: '価格の高い順', en: 'Price: High to Low' },
]
/** 「残りわずか」とみなす在庫数の上限（1 以上この数以下） */
const LOW_STOCK_MAX = 3

/** 見出し用（明朝体）の書体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文用（ゴシック体）の書体 */
const SANS = "'Noto Sans JP', sans-serif"

/** セクションの見出し（h2）の見た目: 明朝体・立体（斜体にしない）。英語の小さなラベルは付けない */
const SECTION_TITLE: React.CSSProperties = {
  fontFamily: SERIF, fontSize: 'clamp(20px, 2.5vw, 26px)', fontWeight: 400, letterSpacing: '0.04em', margin: 0, color: 'var(--c-ink)',
}

/**
 * ショップページ。ジャーナル記事・カテゴリー別商品一覧・フローティングカートボタンを提供する
 * @returns ショップの画面
 */
export default function Shop() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // どのブランドのショップとして動いているか（商品の絞り込みと各リンクの行き先）
  const scope = useShopScope()
  // 5 件目以降の記事（バックログ）を開いているか
  const [backlogOpen, setBacklogOpen] = useState(false)
  // 選んでいるカテゴリー（null はすべて）
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  // 並び替え・在庫あり・お気に入りの選択は URL クエリに持つ（戻る操作や共有で保たれる）
  const [searchParams, setSearchParams] = useSearchParams()
  /** 今の並び替え（不正な値はおすすめ順） */
  const sortParam = searchParams.get('sort')
  const sort: SortKey = SORT_OPTIONS.some((o) => o.key === sortParam) ? (sortParam as SortKey) : 'recommended'
  /** 在庫ありのみ表示するか */
  const inStockOnly = searchParams.get('instock') === '1'
  /** お気に入りだけ表示するか */
  const favOnly = searchParams.get('fav') === '1'
  // お気に入り（端末内）
  const { isFavorite, toggle: toggleFavorite } = useFavorites()
  /**
   * URL クエリを 1 項目更新する（履歴は積まず置き換える）。既定値・false のときは項目を消す。
   * 1. 今のクエリを複製する（ほかの項目を残すため）
   * 2. value が null なら項目を消し、それ以外なら値を設定する
   * 3. 履歴を積まない置き換えで URL を更新する
   * @param key - クエリの名前
   * @param value - 設定する値（null で削除）
   * @returns 戻り値なし（URL が更新され、画面が描き直される）
   */
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams)
    if (value === null) next.delete(key)
    else next.set(key, value)
    setSearchParams(next, { replace: true })
  }
  // カートの中身
  const { items } = useCart()
  // カートに入っている数量の合計（右下のカートボタン用）
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)

  // 商品と記事をまとめて取る。失敗は error に入り、「販売中の商品はありません」とは分けて案内する。
  // 3 番目には「どのブランドの一覧を取った結果か」を入れる（useApi は取り直しの間も前の結果を持っているので、
  // ブランド別ショップを移った直後に、前のブランドの一覧で計測しないための目印）
  const { data, loading, error, reload } = useApi(
    () => {
      /** 取り始めたときのブランド（公式ショップは null） */
      const fetchedBrand = scope.brand
      // ブランド別ショップではそのブランドの商品だけを取り、ジャーナル記事は取らない（公式ショップ専用）
      return Promise.all([api.products.list(false, fetchedBrand ?? undefined), scope.showJournal ? api.articles.list() : Promise.resolve<Article[]>([])])
        .then(([list, arts]) => [list, arts, fetchedBrand] as const)
    },
    [scope.brand, scope.showJournal],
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
  const categoryProducts = activeCategory
    ? products.filter((p) => p.category === activeCategory)
    : products
  // 画面に出す商品。
  // 1. 在庫ありのみ・お気に入りだけの指定で絞り込む（filter は新しい配列を返すので、下の sort で元の配列は変わらない）
  // 2. 並び替えの指定に従って並べる（おすすめ順は API が返した順のまま。新着順は created_at の降順で、未設定（null）は末尾）
  const filteredProducts = (() => {
    /** 絞り込み後の商品 */
    const list = categoryProducts.filter((p) => (!inStockOnly || p.stock > 0) && (!favOnly || isFavorite(p.id)))
    if (sort === 'newest') list.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    else if (sort === 'priceAsc') list.sort((a, b) => a.price - b.price)
    else if (sort === 'priceDesc') list.sort((a, b) => b.price - a.price)
    return list
  })()
  // 商品に実際に使われているカテゴリー（タブに出すのは、このうち PRODUCT_CATEGORIES にあるものを決まった順で）
  const usedCategories = Array.from(new Set(products.map((p) => p.category).filter(Boolean))) as string[]

  // 一覧の閲覧（view_item_list）を送った一覧の目印（ブランド別ショップのブランド。公式ショップは 'all'）。
  // 並び替え・絞り込み（?sort= など）や再描画では送り直さず、同じ一覧につき 1 回だけ送るため
  const itemListSentRef = useRef<string | null>(null)
  // 商品を取り終え、画面に商品が 1 件以上出たら、画面に出した商品（filteredProducts。並びも画面のまま）で一覧の閲覧を GA4 に送る。
  // 取得前・失敗・表示が 0 件のときは送らず印も付けない（あとで商品が表示された段階で 1 回送る）。
  // 計測の失敗は trackEcommerce の中で握りつぶす（画面を止めない）
  useEffect(() => {
    // この一覧の目印
    const listKey = scope.brand ?? 'all'
    // 1. 取得前・失敗・送信済み・表示が 0 件なら何もしない
    if (!data || error || itemListSentRef.current === listKey || filteredProducts.length === 0) return
    // 1-2. 手元の一覧が、今のブランドの一覧を取った結果でなければ（ブランド別ショップを移った直後で、前の一覧が残っている）
    //      送らず印も付けない（今のブランドの一覧が届いた描画で送る）
    if (data[2] !== scope.brand) return
    // 2. 送った印を先に付けてから送る（一覧は数量 1・value は送らない）
    itemListSentRef.current = listKey
    trackEcommerce('view_item_list', { items: filteredProducts.map((p) => toEcommerceItem(p, 1, scope.brand)) })
    // filteredProducts は描画のたびに作り直す配列なので、描画のたびに確かめる（送るのは印で 1 回に限る）
  })

  return (
    <>
      <PageMeta title="Shop" description={`${scope.shopName} オンラインストア`} />

      <div style={{ background: 'var(--c-bg)', minHeight: '100vh' }}>
        <div style={{ maxWidth: 1200, margin: '0 auto', padding: 'clamp(32px, 5vw, 56px) clamp(16px, 3vw, 40px) 80px' }}>

          {/* 読み込み中・失敗・中身のどれか 1 つを出す */}
          {loading ? (
            <div role="status" style={{ textAlign: 'center', padding: '80px 0' }}>
              <p style={{ fontFamily: SANS, color: 'var(--c-muted)', fontSize: 12, letterSpacing: 3 }}>{t('読み込み中...', 'Loading...')}</p>
            </div>
          ) : error ? (
            <LoadError onRetry={reload} />
          ) : (
            <>
              {/* ── Journal ──（記事が 1 件以上あるときだけ） */}
              {articles.length > 0 && (
                <section style={{ marginBottom: 'clamp(40px, 6vw, 64px)' }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 20 }}>
                    <h2 style={SECTION_TITLE}>
                      {t('ジャーナル', 'From the journal')}
                    </h2>
                    {/* 記事の一覧への下線リンク（index.css の .site-link） */}
                    <Link to="/official/journal" className="site-link">
                      {t('記事一覧', 'All articles')} <span aria-hidden="true">→</span>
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
                          style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '2px', textTransform: 'uppercase', color: 'var(--c-muted)', background: 'none', border: '1px solid var(--c-border)', padding: '8px 24px', cursor: 'pointer' }}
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
                  <h2 style={SECTION_TITLE}>
                    {t('すべての商品', 'All items')}
                  </h2>
                </div>

                {/* カテゴリーフィルター（選んでいるタブに下線。横にスクロールできる） */}
                {usedCategories.length > 0 && (
                  <div style={{ display: 'flex', gap: 0, overflowX: 'auto', borderBottom: '1px solid var(--c-border)', marginBottom: 28, scrollbarWidth: 'none' }}>
                    <button
                      onClick={() => setActiveCategory(null)}
                      style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === null ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === null ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                    >
                      {t('すべて', 'All')}
                    </button>
                    {PRODUCT_CATEGORIES.filter((c) => usedCategories.includes(c)).map((cat) => (
                      <button
                        key={cat}
                        onClick={() => setActiveCategory(cat)}
                        style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === cat ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === cat ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}

                {/* 並び替えと絞り込み（選択は URL クエリに反映） */}
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px 20px', marginBottom: 24, fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {t('並び替え', 'Sort')}
                    <select
                      value={sort}
                      onChange={(e) => setParam('sort', e.target.value === 'recommended' ? null : e.target.value)}
                      style={{ fontFamily: SANS, fontSize: 12, padding: '6px 8px', border: '1px solid var(--c-border)', background: 'transparent', color: 'var(--c-ink)' }}
                    >
                      {SORT_OPTIONS.map((o) => <option key={o.key} value={o.key}>{t(o.ja, o.en)}</option>)}
                    </select>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={inStockOnly} onChange={(e) => setParam('instock', e.target.checked ? '1' : null)} />
                    {t('在庫ありのみ表示', 'In stock only')}
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                    <input type="checkbox" checked={favOnly} onChange={(e) => setParam('fav', e.target.checked ? '1' : null)} />
                    {t('お気に入りだけ表示', 'Favorites only')}
                  </label>
                </div>

                {/* 商品が無いときの案内（全体で 0 件か、このカテゴリーだけ 0 件かで文を変える） */}
                {filteredProducts.length === 0 ? (
                  <p style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)', padding: '40px 0' }}>
                    {products.length === 0
                      ? t('現在販売中の商品はありません。', 'No products available.')
                      : (inStockOnly || favOnly)
                        ? t('条件に合う商品はありません。', 'No products match the filters.')
                        : t('このカテゴリーの商品はありません。', 'No products in this category.')}
                  </p>
                ) : (
                  <div className="shop-product-grid">
                    {filteredProducts.map((p) => (
                      <ProductCard key={p.id} product={p} favorite={isFavorite(p.id)} onToggleFavorite={() => {
                        // 1. 押す前に付いていたかを控える（付いていなければ今回は「付けた」）
                        const wasFavorite = isFavorite(p.id)
                        // 2. 付け外しを保存し、押したときだけ GA4 に送る
                        toggleFavorite(p.id)
                        trackFavoriteToggle(p, !wasFavorite, scope.brand)
                      }} />
                    ))}
                  </div>
                )}

                {/* ショップのページのシェアボタン */}
                <div style={{ marginTop: 48, paddingTop: 32, borderTop: '1px solid var(--c-border)' }}>
                  <ShareButtons url={`${window.location.origin}${scope.shopPath}`} text={scope.shareLabel} />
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
            to={scope.cartPath}
            style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--c-ink)', color: '#fffdf9', textDecoration: 'none', padding: '11px 22px', fontFamily: SANS, fontSize: 12, letterSpacing: '1px', boxShadow: '0 4px 20px rgba(0,0,0,0.18)' }}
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
            <img loading="lazy" decoding="async" src={article.image_urls[0]} alt={article.title} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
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
 * @param favorite - お気に入りに入っているか
 * @param onToggleFavorite - ハートを押したときの処理
 * @returns 商品ページへのリンク（マウスを乗せると画像が少し拡大する）
 */
function ProductCard({ product, favorite, onToggleFavorite }: { product: Product; favorite: boolean; onToggleFavorite: () => void }) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 商品ページへのリンクの行き先を決めるショップのスコープ
  const scope = useShopScope()
  return (
    // 外側の枠: ハートボタンをリンクの外（兄弟）に置くための基準（リンクの中にボタンを入れ子にしない）
    <div style={{ position: 'relative' }}>
    <Link to={`${scope.shopPath}/${product.id}`} style={{ textDecoration: 'none', color: 'inherit', display: 'block' }}>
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
            <img loading="lazy" decoding="async" src={product.image_urls[0]} alt={product.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
          ) : (
            <div style={{ width: '100%', height: '100%', background: '#e0dbd2' }} />
          )}
          {/* 在庫がわずか（1 〜 LOW_STOCK_MAX）のとき画像の左下に「残りわずか」を出す */}
          {product.stock > 0 && product.stock <= LOW_STOCK_MAX && (
            <span style={{ position: 'absolute', left: 8, bottom: 8, fontFamily: SANS, fontSize: 12, letterSpacing: '1px', color: '#fffdf9', background: 'rgba(192,57,43,0.9)', padding: '3px 10px' }}>
              {t('残りわずか', 'Low stock')}
            </span>
          )}
          {/* 在庫切れは画像を暗くして「SOLD OUT」を重ねる */}
          {product.stock === 0 && (
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(26,26,24,0.36)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <span style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', color: '#fffdf9', border: '1px solid rgba(255,253,249,0.6)', padding: '5px 14px' }}>SOLD OUT</span>
            </div>
          )}
        </div>
        <p style={{ fontFamily: SERIF, fontSize: 'clamp(15px, 1.4vw, 16px)', color: 'var(--c-ink)', margin: '0 0 5px', lineHeight: 1.5 }}>
          {product.name}
        </p>
        <p style={{ fontFamily: SANS, fontSize: 14, color: product.stock === 0 ? 'var(--c-muted)' : 'var(--c-body)', margin: 0 }}>
          {formatYen(product.price)}
        </p>
      </div>
    </Link>
    {/* お気に入りのハート: リンクの兄弟として、カード（=画像の先頭）の右上に重ねる */}
    <div style={{ position: 'absolute', top: 8, right: 8, zIndex: 1 }}>
      <FavoriteButton active={favorite} onToggle={onToggleFavorite} productName={product.name} />
    </div>
    </div>
  )
}
