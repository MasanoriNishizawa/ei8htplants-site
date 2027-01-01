import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { api, type Product, type Article, type ProductBrand, PRODUCT_BRANDS, PRODUCT_CATEGORIES } from '../../lib/api/api'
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
import { BRAND_QUERY_KEY, brandsFromQuery, SHOP_BRAND_LABELS } from '../../lib/shop/shopBrands'
import { saveShopListQuery } from '../../lib/shop/shopListQuery'
import { trackEcommerce } from '../../lib/analytics'
import { toEcommerceItem, trackFavoriteToggle } from '../../lib/shop/ecommerceItems'
import { SERIF, SANS } from '../home/homeTypography'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'
import { soldOutLast } from '../../lib/shop/stockOrder'

/** 並び替えの種類（recommended は API が返す並び＝おすすめ順） */
type SortKey = 'recommended' | 'newest' | 'priceAsc' | 'priceDesc'
/** 並び替えの選択肢（URL の ?sort= の値・日本語・英語） */
const SORT_OPTIONS: { key: SortKey; ja: string; en: string }[] = [
  { key: 'recommended', ja: 'おすすめ順', en: 'Recommended' },
  { key: 'newest', ja: '新着順', en: 'Newest' },
  { key: 'priceAsc', ja: '価格の安い順', en: 'Price: Low to High' },
  { key: 'priceDesc', ja: '価格の高い順', en: 'Price: High to Low' },
]

/** セクションの見出し（h2）の見た目: 明朝体・立体（斜体にしない）。英語の小さなラベルは付けない */
const SECTION_TITLE: React.CSSProperties = {
  fontFamily: SERIF, fontSize: 'clamp(20px, 2.5vw, 26px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0, color: 'var(--c-ink)',
}

/** ブランドの「選択を解除」ボタンの見た目: 枠・背景なしの下線の文字だけ。押せる高さは 40px */
const CLEAR_BUTTON: React.CSSProperties = {
  fontFamily: SANS, fontSize: 12, color: 'var(--c-ink)', background: 'none', border: 'none', padding: 0, minHeight: 40, textDecoration: 'underline', textUnderlineOffset: 4, cursor: 'pointer',
}

/**
 * ショップページ。商品一覧（公式ショップではブランドのチェックボックスで絞り込める）・ジャーナル記事・フローティングカートボタンを提供する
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
  /** ブランドのチェックボックスを出すか（公式ショップだけ。ブランド別ショップは 1 ブランドの商品しか無い） */
  const showBrandFilter = scope.brand === null
  /** チェックが入っているブランド（空なら全ブランド。ブランド別ショップでは ?brand= を見ない） */
  const selectedBrands: ProductBrand[] = showBrandFilter ? brandsFromQuery(searchParams) : []
  /** 計測で商品に付けるブランド（1 つだけ選んでいればそのブランド。0・2 つ以上なら null で、商品の 1 つ目のブランドになる） */
  const trackingBrand: ProductBrand | null = selectedBrands.length === 1 ? selectedBrands[0] : scope.brand
  // お気に入り（端末内）
  const { isFavorite, toggle: toggleFavorite } = useFavorites()
  /**
   * URL クエリを 1 項目更新する（履歴は積まず置き換える）。既定値・false のときは項目を消す。
   * 1. 今のクエリを複製する（ほかの項目を残すため）
   * 2. value が null なら項目を消し、それ以外なら値を設定する
   * 3. 履歴を積まない置き換えで URL を更新する
   * @param key - クエリの名前
   * @param value - 設定する値（null で削除）
   * @returns なし（URL が更新され、画面が描き直される）
   */
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(searchParams)
    if (value === null) next.delete(key)
    else next.set(key, value)
    setSearchParams(next, { replace: true })
  }
  /**
   * 選んでいるブランドを URL に反映する（?brand= を選んだ数だけ繰り返す。履歴は積まず、ほかの項目は残す）
   * 1. 今のクエリを複製し、brand をすべて消す
   * 2. 選んだブランドを 1 つずつ足す（空なら ?brand= が消えて全商品になる）
   * 3. 履歴を積まない置き換えで URL を更新する
   * @param brands - 選んだ状態にするブランド
   * @returns なし（URL が更新され、画面が描き直される）
   */
  const setBrands = (brands: ProductBrand[]) => {
    const next = new URLSearchParams(searchParams)
    next.delete(BRAND_QUERY_KEY)
    brands.forEach((b) => next.append(BRAND_QUERY_KEY, b))
    setSearchParams(next, { replace: true })
  }
  /**
   * ブランド 1 つのチェックを切り替える（並びは PRODUCT_BRANDS の順にそろえ、選んだ順で URL が変わらないようにする）
   * @param brand - 切り替えるブランド
   * @param checked - チェックを入れるなら true、外すなら false
   * @returns なし
   */
  const toggleBrand = (brand: ProductBrand, checked: boolean) => {
    setBrands(PRODUCT_BRANDS.filter((b) => (b === brand ? checked : selectedBrands.includes(b))))
  }
  // 一覧の条件（URL のクエリ）が変わるたびに保存する（商品ページ・カートなどの「ショップに戻る」で同じ条件に戻すため。公式ショップだけ）
  const listSearch = searchParams.toString()
  useEffect(() => { saveShopListQuery(scope, listSearch) }, [scope, listSearch])
  // カートの中身
  const { items } = useCart()
  // カートに入っている数量の合計（右下のカートボタン用）
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)

  // 商品を取る。商品の取得の失敗は error に入り、「販売中の商品はありません」とは分けて案内する。
  // 一覧の loading・error・reload は商品の取得だけで決める（記事の取得が遅い・失敗しても商品は待たされない）。
  // 2 番目には「どのブランドの一覧を取った結果か」を入れる（useApi は取り直しの間も前の結果を持っているので、
  // ブランド別ショップを移った直後に、前のブランドの一覧で計測しないための目印）
  const { data, loading, error, reload } = useApi(
    () => {
      /** 取り始めたときのブランド（公式ショップは null） */
      const fetchedBrand = scope.brand
      return api.products.list(false, fetchedBrand ?? undefined).then((list) => [list, fetchedBrand] as const)
    },
    [scope.brand],
  )
  // ジャーナル記事は商品とは別に取る（公式ショップ専用。ブランド別ショップでは取らない）。
  // 取得中・失敗・0 件のときはジャーナルを出さないだけで、商品の表示には影響しない
  const { data: articleData } = useApi(() => api.articles.list(), [], { enabled: scope.showJournal })
  // 商品（取得前・失敗時は空）
  const products: Product[] = data?.[0] ?? []
  /** 取れた記事の一覧（公式ショップ以外・取得中・失敗時は空） */
  const articles: Article[] = scope.showJournal ? articleData ?? [] : []

  // 最初から出す最新の 4 記事
  const latestArticles = articles.slice(0, 4)
  // 「Backlog」ボタンで開く 5 件目以降の記事
  const backlogArticles = articles.slice(4)
  // ブランドで絞り込んだ商品（選んだブランドのどれか 1 つに入っていれば残す。何も選んでいなければ全商品）
  const brandProducts = selectedBrands.length > 0
    ? products.filter((p) => (p.brands ?? []).some((b) => selectedBrands.includes(b)))
    : products
  // 絞り込んだ商品に実際に使われているカテゴリー（タブに出すのは、このうち PRODUCT_CATEGORIES にあるものを決まった順で）
  const usedCategories = Array.from(new Set(brandProducts.map((p) => p.category).filter(Boolean))) as string[]
  // カテゴリーのタブの列を出すか（ブランドの選択で列ごと消えて下の商品が動かないよう、絞り込む前の商品で決める）
  const showCategoryTabs = products.some((p) => p.category)
  // ブランドを変えて、選択中のカテゴリーの商品が無くなったら「すべて」に戻す（描画中の更新なので、古い選択のままの画面は出ない）
  if (data && activeCategory !== null && !usedCategories.includes(activeCategory)) setActiveCategory(null)
  // さらにカテゴリーで絞り込んだ商品
  const categoryProducts = activeCategory
    ? brandProducts.filter((p) => p.category === activeCategory)
    : brandProducts
  /**
   * 画面に出す商品（絞り込みと並び替えを済ませた一覧）
   * 1. 在庫ありのみ・お気に入りだけの指定で絞り込む（filter は新しい配列を返すので、下の sort で元の配列は変わらない）
   * 2. 並び替えの指定に従って並べる（おすすめ順は API が返した順のまま。新着順は created_at の降順で、未設定（null）は末尾）
   * 3. どの並び順でも、売り切れの商品は後ろへ回す（買える商品を先に見せるため）
   * @returns 絞り込み・並び替え後の商品の配列
   */
  const filteredProducts = (() => {
    /** 絞り込み後の商品 */
    const list = categoryProducts.filter((p) => (!inStockOnly || p.stock > 0) && (!favOnly || isFavorite(p.id)))
    if (sort === 'newest') list.sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''))
    else if (sort === 'priceAsc') list.sort((a, b) => a.price - b.price)
    else if (sort === 'priceDesc') list.sort((a, b) => b.price - a.price)
    return soldOutLast(list)
  })()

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
    if (data[1] !== scope.brand) return
    // 2. 送った印を先に付けてから送る（一覧は数量 1・value は送らない。ブランドは trackingBrand の決まりで付ける）
    itemListSentRef.current = listKey
    trackEcommerce('view_item_list', { items: filteredProducts.map((p) => toEcommerceItem(p, 1, trackingBrand)) })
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
              {/* ── Products ── */}
              <section>
                <div style={{ marginBottom: 16 }}>
                  <h2 style={SECTION_TITLE}>
                    {/* 公式ショップは絞り込み中でも合う「商品一覧」、ブランド別ショップは今までの見出し */}
                    {showBrandFilter ? t('商品一覧', 'Products') : t('すべての商品', 'All items')}
                  </h2>
                </div>

                {/* ブランドの絞り込み（公式ショップだけ。複数選べる。選択は URL の ?brand= に反映） */}
                {showBrandFilter && (
                  <div role="group" aria-labelledby="shop-brand-filter-label" style={{ marginBottom: 16, fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)' }}>
                    {/* 上の行: 「ブランド」と「選択を解除」。解除ボタンが出ても下の商品が動かないよう、ボタンと同じ高さをいつも取っておく */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 24, minHeight: 40 }}>
                      <span id="shop-brand-filter-label">{t('ブランド', 'Brand')}</span>
                      {selectedBrands.length > 0 && (
                        <button type="button" onClick={() => setBrands([])} style={CLEAR_BUTTON}>{t('選択を解除', 'Clear selection')}</button>
                      )}
                    </div>
                    {/* 下の行: チェックボックス（スマホでは折り返す。押せる高さは 40px。商品が 0 件のブランドも出す） */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 24px' }}>
                      {PRODUCT_BRANDS.map((brand) => (
                        <label key={brand} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, cursor: 'pointer' }}>
                          <input type="checkbox" checked={selectedBrands.includes(brand)} onChange={(e) => toggleBrand(brand, e.target.checked)} />
                          {SHOP_BRAND_LABELS[brand]}
                        </label>
                      ))}
                    </div>
                  </div>
                )}

                {/* カテゴリーフィルター（選んでいるタブに下線。横にスクロールできる） */}
                {showCategoryTabs && (
                  <div style={{ display: 'flex', gap: 0, overflowX: 'auto', borderBottom: '1px solid var(--c-border)', marginBottom: 32, scrollbarWidth: 'none' }}>
                    <button
                      onClick={() => setActiveCategory(null)}
                      style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '8px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === null ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === null ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                    >
                      {t('すべて', 'All')}
                    </button>
                    {PRODUCT_CATEGORIES.filter((c) => usedCategories.includes(c)).map((cat) => (
                      <button
                        key={cat}
                        onClick={() => setActiveCategory(cat)}
                        style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '1.5px', whiteSpace: 'nowrap', padding: '8px 16px', background: 'none', border: 'none', cursor: 'pointer', color: activeCategory === cat ? 'var(--c-ink)' : 'var(--c-faint)', borderBottom: activeCategory === cat ? '2px solid var(--c-ink)' : '2px solid transparent', marginBottom: -1 }}
                      >
                        {cat}
                      </button>
                    ))}
                  </div>
                )}

                {/* 並び替えと絞り込み（選択は URL クエリに反映） */}
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '16px 24px', marginBottom: 24, fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {t('並び替え', 'Sort')}
                    <select
                      value={sort}
                      onChange={(e) => setParam('sort', e.target.value === 'recommended' ? null : e.target.value)}
                      style={{ fontFamily: SANS, fontSize: 12, padding: '8px 8px', border: '1px solid var(--c-border)', background: 'transparent', color: 'var(--c-ink)' }}
                    >
                      {SORT_OPTIONS.map((o) => <option key={o.key} value={o.key}>{t(o.ja, o.en)}</option>)}
                    </select>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                    <input type="checkbox" checked={inStockOnly} onChange={(e) => setParam('instock', e.target.checked ? '1' : null)} />
                    {t('在庫ありのみ表示', 'In stock only')}
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                    <input type="checkbox" checked={favOnly} onChange={(e) => setParam('fav', e.target.checked ? '1' : null)} />
                    {t('お気に入りだけ表示', 'Favorites only')}
                  </label>
                </div>

                {/* 商品が無いときの案内（全体で 0 件か、条件に合わないか、このカテゴリーだけ 0 件かで文を変える。ブランドを選んでいれば解除ボタンも出す） */}
                {filteredProducts.length === 0 ? (
                  <div style={{ padding: '40px 0' }}>
                    <p style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)', margin: 0 }}>
                      {products.length === 0
                        ? t('現在販売中の商品はありません。', 'No products available.')
                        : (inStockOnly || favOnly || selectedBrands.length > 0)
                          ? t('条件に合う商品はありません。', 'No products match the filters.')
                          : t('このカテゴリーの商品はありません。', 'No products in this category.')}
                    </p>
                    {/* ブランドの選択だけを解除する（在庫あり・お気に入りのチェックは残す） */}
                    {products.length > 0 && selectedBrands.length > 0 && (
                      <button type="button" onClick={() => setBrands([])} style={CLEAR_BUTTON}>{t('選択を解除', 'Clear selection')}</button>
                    )}
                  </div>
                ) : (
                  <div className="shop-product-grid">
                    {filteredProducts.map((p) => (
                      <ProductCard key={p.id} product={p} favorite={isFavorite(p.id)} onToggleFavorite={() => {
                        // 1. 付け外しを保存し、付けたか外したかを受け取る（最新の保存内容で決まるので、別タブで先に変えた直後でも正しい）
                        const added = toggleFavorite(p.id)
                        // 2. 押したときだけ GA4 に送る
                        trackFavoriteToggle(p, added, trackingBrand)
                      }} />
                    ))}
                  </div>
                )}
              </section>

              {/* ── Journal ──（記事が 1 件以上あるときだけ。商品を先に見せるため、商品一覧の下に罫線で区切って置く） */}
              {articles.length > 0 && (
                <section style={{ marginTop: 'clamp(40px, 6vw, 64px)', paddingTop: 'clamp(32px, 5vw, 48px)', borderTop: '1px solid var(--c-border)' }}>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', flexWrap: 'wrap', gap: 16, marginBottom: 24 }}>
                    <h2 style={SECTION_TITLE}>
                      {t('ジャーナル', 'From the journal')}
                    </h2>
                    {/* 記事の一覧への下線リンク（index.css の .site-link） */}
                    <Link to="/official/journal" className="site-link">
                      {t('記事一覧', 'All articles')}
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
                        <div className="shop-journal-grid" style={{ marginTop: 16 }}>
                          {backlogArticles.map((a) => (
                            <ArticleCard key={a.id} article={a} />
                          ))}
                        </div>
                      )}
                      <div style={{ marginTop: 16, textAlign: 'center' }}>
                        <button
                          onClick={() => setBacklogOpen((v) => !v)}
                          style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '0.04em', color: 'var(--c-muted)', background: 'none', border: '1px solid var(--c-border)', padding: '8px 24px', cursor: 'pointer' }}
                        >
                          {backlogOpen ? 'Close' : `Backlog +${backlogArticles.length}`}
                        </button>
                      </div>
                    </>
                  )}
                </section>
              )}

              {/* ショップのページのシェアボタン */}
              <div style={{ marginTop: 48, paddingTop: 32, borderTop: '1px solid var(--c-border)' }}>
                <ShareButtons url={`${window.location.origin}${scope.shopPath}`} text={scope.shareLabel} />
              </div>
            </>
          )}
        </div>
      </div>

      {/* フローティングカート（カートに商品があるときだけ右下に固定して出す） */}
      {cartCount > 0 && (
        <div style={{ position: 'fixed', bottom: 28, right: 28, zIndex: 100 }}>
          <Link
            to={scope.cartPath}
            style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'var(--c-accent, var(--c-ink))', color: '#FFFFFF', textDecoration: 'none', padding: '8px 24px', fontFamily: SANS, fontSize: 12, letterSpacing: '1px', boxShadow: '0 4px 20px rgba(0,0,0,0.18)' }}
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
        <div style={{ overflow: 'hidden', background: '#e8e3da', aspectRatio: '3/2', marginBottom: 8 }}>
          {article.image_urls[0] ? (
            <img loading="lazy" decoding="async" {...thumbProps(article.image_urls[0], THUMB_SIZES.articleCard)} alt={article.title} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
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
        <div style={{ overflow: 'hidden', background: '#e8e3da', aspectRatio: '1/1', marginBottom: 16, position: 'relative' }}>
          {product.image_urls[0] ? (
            <img loading="lazy" decoding="async" {...thumbProps(product.image_urls[0], THUMB_SIZES.productCard)} alt={product.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }} />
          ) : (
            <div style={{ width: '100%', height: '100%', background: '#e0dbd2' }} />
          )}
          {/* 在庫切れは画像を暗くして「SOLD OUT」を重ねる */}
          {product.stock === 0 && (
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(26,26,24,0.36)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <span style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', color: '#fffdf9', border: '1px solid rgba(255,253,249,0.6)', padding: '8px 16px' }}>SOLD OUT</span>
            </div>
          )}
        </div>
        <p style={{ fontFamily: SERIF, fontSize: 'clamp(15px, 1.4vw, 16px)', color: 'var(--c-ink)', margin: '0 0 8px', lineHeight: 1.5 }}>
          {product.name}
        </p>
        {/* 金額: 売り切れの商品は公開サイトに金額を出さない（在庫があるときだけ出す） */}
        {product.stock > 0 && (
          <p style={{ fontFamily: SANS, fontSize: 14, color: 'var(--c-body)', margin: 0 }}>
            {formatYen(product.price)}
          </p>
        )}
      </div>
    </Link>
    {/* お気に入りのハート: リンクの兄弟として、カード（=画像の先頭）の右上に重ねる */}
    <div style={{ position: 'absolute', top: 8, right: 8, zIndex: 1 }}>
      <FavoriteButton active={favorite} onToggle={onToggleFavorite} productName={product.name} />
    </div>
    </div>
  )
}
