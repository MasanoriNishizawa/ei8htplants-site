import { useEffect, useRef, useState } from 'react'
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom'
import LoadError from '../../components/loadError/LoadError'
import { useApi } from '../../hooks/useApi'
import { useShopScope } from '../../lib/shop/shopScope'
import { shopListPath } from '../../lib/shop/shopListQuery'
import { productBrandText } from '../../lib/shop/shopBrands'
import { api, type Product } from '../../lib/api/api'
import { parseBlocks, blocksToText } from '../../lib/blocks'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import PageMeta from '../../components/PageMeta'
import ShareButtons from '../../components/ShareButtons'
import { formatYen } from '../../lib/format'
import { useFavorites } from '../../hooks/useFavorites'
import FavoriteButton from '../../components/shop/FavoriteButton'
import RestockForm from '../../components/shop/RestockForm'
import ImageLightbox from '../../components/ImageLightbox'
import PointsPromo from '../../components/member/PointsPromo'
import { trackEcommerce } from '../../lib/analytics'
import { toEcommerceItem, trackAddToCart, trackFavoriteToggle } from '../../lib/shop/ecommerceItems'
import { SERIF, SANS } from '../home/homeTypography'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'

/** ページの背景色（公式サイト共通のエクリュ。.site-theme の外で開いたときは今までの生成り） */
const BG = 'var(--c-bg, #faf9f7)'
/**
 * 商品詳細ページ。ブロックコンテンツ・購入ボックス・フローティングカートボタンを提供する
 * @returns 商品詳細の画面（読み込み中・失敗・見つからないときはそれぞれの案内）
 */
export default function ShopProduct() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // URL の商品 id（/shop/:id）
  const { id } = useParams<{ id: string }>()
  // 選んでいる数量
  const [qty, setQty] = useState(1)
  // 「カートに追加しました」を一時的に出しているあいだ true
  const [added, setAdded] = useState(false)
  // カートへの追加と、カートの中身
  const { add, items } = useCart()
  // お気に入り（端末内）
  const { isFavorite, toggle: toggleFavorite } = useFavorites()
  // 「すぐに購入する」で購入手続きへ移るため
  const navigate = useNavigate()
  // どのブランドのショップとして動いているか（ブランド外の商品の扱いと各リンクの行き先）
  const scope = useShopScope()

  // URL のクエリ（?preview=1 は管理画面の「プレビュー」から開いたことを表す）
  const [searchParams] = useSearchParams()
  // 管理者のプレビューとして開いているか（true のときだけ、ログイン中ならトークンを付けて商品を取る）
  const preview = searchParams.get('preview') === '1'
  // 写真まとめで拡大表示している写真の位置（null なら閉じている）
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null)

  // URL の id で商品を取る。別の商品へ移ったら読み込み中に戻り、前の商品の応答が後から届いても捨てる（useApi）。
  // ページの先頭へのスクロールは App.tsx の ScrollToTop が行う
  const { data, loading, error, reload } = useApi(
    (): Promise<Product> => api.products.get(id ?? '', preview),
    [id, preview],
    { enabled: !!id },
  )
  // 表示する商品（見つからなければ null）
  // ブランド別ショップでは、そのブランドに属さない商品は「見つかりません」として扱う
  const product = data && (!scope.brand || (data.brands ?? []).includes(scope.brand)) ? data : null

  // 別の商品へ移ったら数量を 1 に戻す
  useEffect(() => { setQty(1) }, [id])

  // 商品の閲覧（view_item）を最後に送った商品の ID（同じ商品で取り直し・再描画しても送り直さないため）
  const viewItemSentRef = useRef<string | null>(null)
  // 商品を取り終えたら、商品の閲覧を GA4 に送る。商品の ID が変わったときだけ 1 回送る。
  // 非公開の商品（管理者のプレビュー）は送らない。計測の失敗は trackEcommerce の中で握りつぶす（画面を止めない）
  useEffect(() => {
    // 1. 取得前・見つからない・非公開・送信済みの商品なら何もしない
    if (!product || product.is_published === false) return
    if (viewItemSentRef.current === product.id) return
    // 2. 送った印を先に付けてから送る
    viewItemSentRef.current = product.id
    trackEcommerce('view_item', { items: [toEcommerceItem(product, 1, scope.brand)], value: product.price })
  }, [product, scope.brand])

  // 「カートに追加しました」を 1.6 秒後に戻す（画面を離れたらタイマーを止める）
  useEffect(() => {
    if (!added) return
    /** 追加完了表示を元に戻すまでのタイマー */
    const timer = setTimeout(() => setAdded(false), 1600)
    return () => clearTimeout(timer)
  }, [added])

  // この商品がカートに入っている数と、カート全体の点数（フローティングのカートボタン用）
  const cartQty = items.find((i) => i.product.id === id)?.quantity ?? 0
  /** 全商品の数量を合算したフローティングカート用の件数 */
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)

  /**
   * 選んだ数量をカートに入れ、「追加しました」を少しのあいだ出す
   * @returns なし
   */
  const handleAdd = () => {
    // 非公開の商品（管理者のプレビュー）はカートに入れない
    if (!product || product.is_published === false) return
    // 1. カートに入れる（在庫数が上限）
    add(product, qty)
    setAdded(true)
    // 2. 実際に増えた数が 1 以上のときだけ、カートへの追加を GA4 に送る（cartQty は追加する前のカートの数。
    //    state の更新関数の外で呼ぶ。失敗しても画面の操作は止めない）
    trackAddToCart(product, qty, cartQty, scope.brand)
  }

  /**
   * 選んだ数量をカートに入れて、そのまま購入手続きへ進む
   * @returns なし
   */
  const handleBuyNow = () => {
    // 非公開の商品（管理者のプレビュー）は購入手続きへ進めない
    if (!product || product.is_published === false) return
    // 1. カートに入れる（在庫数が上限）
    add(product, qty)
    // 2. 実際に増えた数が 1 以上のときだけ、カートへの追加を GA4 に送る（cartQty は追加する前のカートの数。
    //    失敗しても購入手続きへの移動は止めない）
    trackAddToCart(product, qty, cartQty, scope.brand)
    // 3. 購入手続きへ移る
    navigate(scope.checkoutPath)
  }

  // 読み込み中
  if (loading) {
    return (
      <div role="status" style={{ background: BG, minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ fontFamily: SANS, color: 'var(--c-muted)', fontSize: 13, letterSpacing: 2 }}>{t('読み込み中...', 'Loading...')}</p>
      </div>
    )
  }

  // 404 以外の失敗（通信の失敗など）は「見つかりません」ではなく再読み込みを案内する
  if (error && !error.message.startsWith('404')) return <LoadError onRetry={reload} />

  // 商品が無い（404・URL に id が無い）ときは「見つかりません」とショップへのリンク
  if (!product) {
    return (
      <div style={{ background: BG, minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
        <p style={{ fontFamily: SERIF, fontSize: 18, color: 'var(--c-muted)', fontWeight: 500 }}>{t('商品が見つかりません。', 'Product not found.')}</p>
        <Link to={shopListPath(scope)} className="site-link">{t('ショップに戻る', 'Back to Shop')}</Link>
      </div>
    )
  }

  // あと何点カートに入れられるか（在庫 − すでにカートにある数）
  const maxQty = product.stock - cartQty
  // 売り切れか
  const soldOut = product.stock === 0

  // 商品説明のブロック
  const allBlocks = parseBlocks(product.description)
  // 最初の画像ブロックを大きな写真に使う（無ければ商品の 1 枚目の画像）
  const heroImgIdx = allBlocks.findIndex((b) => b.type === 'image' && !!b.url)
  /** 商品説明内で先頭に見つかった画像ブロック */
  const heroBlock = allBlocks[heroImgIdx]
  /** 説明内の画像を優先し、無い場合は商品の代表画像を使うヒーロー画像 URL */
  // ヒーロー画像の比率: 画像ブロックが「正方形」の指定なら 1/1、それ以外（未指定・商品の代表画像）は従来の 16/10 を使う
  const heroUrl: string | null = heroBlock?.type === 'image' ? heroBlock.url : (product.image_urls[0] ?? null)

  // 写真まとめに並べる全写真: 商品の画像 → 説明文内の画像の順に集め、同じ URL は 1 枚にする
  const allPhotos: string[] = Array.from(new Set([
    ...product.image_urls,
    ...allBlocks.flatMap((b) => (b.type === 'image' && b.url ? [b.url] : [])),
  ].filter((u) => !!u)))
  // 名前の上に出す文字: ブランド別ショップは店名、公式ショップは商品のブランド名（ブランドが無い商品だけ店名で代える）
  const brandText = scope.brand ? scope.shopName : (productBrandText(product.brands) || scope.shopName)
  // 非公開の商品を表示している（管理者のプレビュー）か
  const unpublished = product.is_published === false

  return (
    <>
      <PageMeta title={`${product.name} | Shop`} description={blocksToText(allBlocks) || product.name} ogImage={product.image_urls[0]} />

      <div style={{ background: BG, minHeight: '100vh' }}>

        {/* 非公開の商品を管理者が見ているときだけ、画面上部に出すプレビューの帯 */}
        {unpublished && (
          <div role="status" data-testid="preview-banner" style={{ background: '#c0392b', color: '#fff', textAlign: 'center', padding: '8px 16px', fontFamily: SANS, fontSize: 12, letterSpacing: 1 }}>
            {t('プレビュー（非公開の商品です。お客様には表示されません）', 'Preview (this product is unpublished and not visible to customers)')}
          </div>
        )}

        {/* パンくず（ショップ一覧 / 商品名） */}
        <div style={{ borderBottom: '1px solid var(--c-border)' }}>
          <div style={{ maxWidth: 1200, margin: '0 auto', padding: '16px clamp(24px, 4vw, 48px)', display: 'flex', alignItems: 'center', gap: 8, fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)' }}>
            <Link to={shopListPath(scope)} style={{ color: 'var(--c-muted)', textDecoration: 'none' }}>Shop</Link>
            <span aria-hidden="true">/</span>
            <span style={{ color: 'var(--c-body)' }}>{product.name}</span>
          </div>
        </div>

        {/* 商品ページの本文。PC は左に写真と説明、右に名前・価格・購入の 2 列。スマホは写真 → 購入 → 説明の順に 1 列（index.css の .shop-product-layout） */}
        <article className="shop-product-layout">

          {/* 左上（スマホは先頭）: メイン画像（最初の画像ブロック、または商品の 1 枚目の画像） */}
          <div className="shop-product-media">
            {heroUrl ? (
              <div style={{ background: 'var(--c-placeholder, #f0ede8)', overflow: 'hidden', aspectRatio: heroBlock?.type === 'image' && heroBlock.shape === 'square' ? '1/1' : '16/10' }}>
                <img fetchPriority="high" {...thumbProps(heroUrl, THUMB_SIZES.productMain)} alt={product.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
              </div>
            ) : (
              // 写真の無い商品: 同じ比率の無地の枠を置き、右の列とのつり合いを保つ
              <div aria-hidden="true" style={{ background: 'var(--c-placeholder, #f0ede8)', aspectRatio: '16/10' }} />
            )}
          </div>

          {/* 右（スマホは写真の次）: 購入ボックス。名前・ブランド・価格はここに 1 回だけ出す。PC ではスクロールしても上に留まる */}
          <aside className="shop-product-buy" aria-label={t('購入', 'Purchase')}>
            <p style={{ fontFamily: SANS, fontSize: 'var(--brand-type-meta)', letterSpacing: '0.1em', color: 'var(--c-muted)', margin: '0 0 8px' }}>
              {brandText}
            </p>
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(24px, 3vw, 34px)', fontWeight: 'var(--font-heading-weight)', color: 'var(--c-ink)', margin: '0 0 24px', lineHeight: 1.5, letterSpacing: 'var(--font-heading-tracking)' }}>
              {product.name}
            </h1>

            {/* 価格・税の注記・在庫の状態・お気に入り */}
            <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '8px 16px', marginBottom: 8 }}>
              {/* 金額と税の注記: 売り切れのときは出さない（「売り切れ」の表示だけにする） */}
              {!soldOut && <span style={{ fontFamily: SERIF, fontSize: 28, color: 'var(--c-ink)' }}>{formatYen(product.price)}</span>}
              {!soldOut && <span style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)' }}>{t('税込・送料別', 'Tax incl. · Shipping extra')}</span>}
              {soldOut && <span style={{ fontFamily: SANS, fontSize: 13, color: '#b0362a' }}>{t('売り切れ', 'Sold out')}</span>}
              {/* お気に入りのハート（右端） */}
              <span style={{ marginLeft: 'auto', alignSelf: 'center' }}>
                <FavoriteButton active={isFavorite(product.id)} onToggle={() => {
                  // 1. 保存し、付けたか外したかを受け取る（最新の保存内容で決まるので、別タブで先に変えた直後でも正しい）
                  // 2. 押したときだけ GA4 に送る。管理画面のプレビュー（?preview=1）では、閲覧・カートと同じく送らない
                  const added = toggleFavorite(product.id)
                  if (!preview) trackFavoriteToggle(product, added, scope.brand)
                }} productName={product.name} size={36} />
              </span>
            </div>

            {/* 未ログインのときだけ、会員登録するとポイントが貯まる案内（ポイント機能が ON のときのみ） */}
            <PointsPromo variant="short" style={{ fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', margin: '0 0 8px' }} />
            {/* 在庫の残り（カートに入れている数も添える） */}
            <p style={{ fontFamily: SANS, fontSize: 13, color: soldOut ? '#b0362a' : 'var(--c-muted)', margin: '0 0 32px' }}>
              {soldOut
                ? t('現在売り切れです', 'Out of stock')
                : t(`残り ${product.stock} 点${cartQty > 0 ? `（カート: ${cartQty}）` : ''}`,
                    `${product.stock} left${cartQty > 0 ? ` (in cart: ${cartQty})` : ''}`)}
            </p>

            {/* 在庫があり、まだカートに入れられるときだけ数量とボタンを出す */}
            {/* 非公開のプレビューでは購入の操作を出さない */}
            {!soldOut && maxQty > 0 && !unpublished && (
              <>
                {/* 数量（1 〜 maxQty の範囲で増減） */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 24 }}>
                  <span style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-body)', letterSpacing: 1 }}>{t('数量', 'Qty')}</span>
                  <div style={{ display: 'flex', alignItems: 'center', border: '1px solid var(--c-border)', background: 'var(--c-surface)' }}>
                    <button type="button" aria-label={t('数量を減らす', 'Decrease quantity')} onClick={() => setQty((q) => Math.max(1, q - 1))} style={{ width: 40, height: 40, border: 'none', background: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--c-ink)' }}>−</button>
                    <span aria-live="polite" style={{ width: 36, textAlign: 'center', fontFamily: SERIF, fontSize: 16, color: 'var(--c-ink)' }}>{qty}</span>
                    <button type="button" aria-label={t('数量を増やす', 'Increase quantity')} onClick={() => setQty((q) => Math.min(maxQty, q + 1))} style={{ width: 40, height: 40, border: 'none', background: 'none', fontSize: 18, cursor: 'pointer', color: 'var(--c-ink)' }}>+</button>
                  </div>
                </div>

                {/* カートに入れる（塗りの角ボタン。追加直後は少しのあいだ押せない）・すぐに購入する（枠線の角ボタン） */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <button
                    onClick={handleAdd}
                    disabled={added}
                    style={{
                      width: '100%', padding: '16px 0', border: '1px solid var(--c-accent, var(--c-ink))',
                      background: added ? '#5B6A6B' : 'var(--c-accent, var(--c-ink))', color: '#FFFFFF',
                      fontFamily: SANS, fontSize: 14, letterSpacing: '0.1em',
                      cursor: added ? 'default' : 'pointer', transition: 'background 0.2s',
                    }}
                  >
                    {added ? t('カートに追加しました', 'Added to Cart') : t('カートに入れる', 'Add to Cart')}
                  </button>
                  <button
                    onClick={handleBuyNow}
                    style={{
                      width: '100%', padding: '16px 0',
                      border: '1px solid var(--c-ink)', background: 'transparent', color: 'var(--c-ink)',
                      fontFamily: SANS, fontSize: 14, letterSpacing: '0.1em', cursor: 'pointer',
                    }}
                  >
                    {t('すぐに購入する', 'Buy Now')}
                  </button>
                </div>
              </>
            )}

            {/* 売り切れのときは再入荷通知フォームを出す */}
            {soldOut && <RestockForm productId={product.id} />}

            {/* 配送説明（文は削らない） */}
            <div style={{ marginTop: 24, paddingTop: 24, borderTop: '1px solid var(--c-border)' }}>
              <p style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)', margin: 0, lineHeight: 1.8 }}>
                {/* 商品の発送サイズ（サイズが入っている商品だけ） */}
                {typeof product.shipping_size === 'number' && (
                  <>{t(`発送サイズ: ${product.shipping_size}`, `Package size: ${product.shipping_size}`)}<br /></>
                )}
                {t(
                  <>※ 送料は発送サイズとお届け先の都道府県により異なります<br />※ 発送完了時にメールでお知らせします</>,
                  <>※ Shipping varies by package size and destination prefecture<br />※ You will be notified by email when your order ships</>
                )}
                {' '}
                {/* 送料表（サイズ・都道府県別の金額）へのリンク */}
                <Link to="/official/shipping" style={{ color: 'var(--c-body)' }}>{t('送料表を見る', 'View shipping rates')}</Link>
              </p>
            </div>

            {/* 共有ボタン（非公開のプレビューでは出さない） */}
            {!unpublished && (
              <div style={{ marginTop: 24 }}>
                <ShareButtons url={`${window.location.origin}${scope.shopPath}/${id}`} text={`${product.name} | ${scope.shareLabel}`} />
              </div>
            )}
          </aside>

          {/* 左下（スマホは購入ボックスの次）: 説明のブロックと、そのほかの写真 */}
          <div className="shop-product-body">
            {allBlocks.map((block, i) => {
              if (block.type === 'image') {
                // 大きな写真に使った画像は本文では繰り返さない。URL の無い画像ブロックも出さない
                if (i === heroImgIdx) return null
                return block.url ? (
                  <div key={i} style={{ marginBottom: 32, background: 'var(--c-placeholder, #f0ede8)', overflow: 'hidden', aspectRatio: block.shape === 'square' ? '1/1' : '4/3' }}>
                    <img loading="lazy" decoding="async" {...thumbProps(block.url, THUMB_SIZES.productMain)} alt={t(`${product.name} の写真`, `Photo of ${product.name}`)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  </div>
                ) : null
              }
              if (block.type === 'heading') return (
                <h2 key={i} style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 'var(--font-heading-weight)', color: 'var(--c-ink)', margin: '0 0 16px', letterSpacing: 'var(--font-heading-tracking)', lineHeight: 1.6 }}>
                  {block.value}
                </h2>
              )
              if (block.type === 'text') return (
                <p key={i} style={{ fontFamily: SANS, fontSize: 16, color: 'var(--c-body)', lineHeight: 1.8, margin: '0 0 32px', whiteSpace: 'pre-wrap' }}>
                  {block.value}
                </p>
              )
              return null
            })}

            {/* ブロックなし・複数画像の場合グリッド表示（2 枚目以降。1 枚目は上の大きな写真に使っている） */}
            {allBlocks.length === 0 && product.image_urls.length > 1 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 16, marginBottom: 16 }}>
                {product.image_urls.slice(1).map((url, i) => (
                  <div key={i} style={{ background: 'var(--c-placeholder, #f0ede8)', overflow: 'hidden', aspectRatio: '1/1' }}>
                    <img loading="lazy" decoding="async" {...thumbProps(url, THUMB_SIZES.productCard)} alt={t(`${product.name} の写真 ${i + 2}`, `Photo ${i + 2} of ${product.name}`)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  </div>
                ))}
              </div>
            )}

            {/* 写真まとめ: 商品の写真を小さく並べ、押すと拡大表示する（2 枚以上あるときだけ） */}
            {allPhotos.length >= 2 && (
              <section aria-label={t('写真まとめ', 'All photos')} data-testid="photo-summary" style={{ marginTop: 32 }}>
                <h2 style={{ fontFamily: SANS, fontSize: 13, fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', color: 'var(--c-muted)', margin: '0 0 16px' }}>
                  {t('写真まとめ', 'All photos')}
                </h2>
                {/* サムネイルを並べるグリッド（幅 96px 以上で折り返す） */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 8 }}>
                  {allPhotos.map((url, i) => (
                    <button
                      key={url}
                      type="button"
                      onClick={() => setLightboxIndex(i)}
                      aria-label={t(`${product.name} の写真 ${i + 1} を拡大`, `Enlarge photo ${i + 1} of ${product.name}`)}
                      style={{ padding: 0, border: 'none', background: 'var(--c-placeholder, #f0ede8)', overflow: 'hidden', aspectRatio: '1/1', cursor: 'zoom-in' }}
                    >
                      <img loading="lazy" decoding="async" {...thumbProps(url, THUMB_SIZES.small)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </article>

        {/* ショップ一覧に戻る下線リンク */}
        <div style={{ maxWidth: 1200, margin: '0 auto', padding: '0 clamp(24px, 4vw, 48px) 80px' }}>
          <Link to={shopListPath(scope)} className="site-link">
            {t('← Shop 一覧に戻る', '← Back to Shop')}
          </Link>
        </div>

        {/* 拡大表示（写真まとめのサムネイルを押したとき） */}
        {lightboxIndex !== null && (
          <ImageLightbox
            images={allPhotos}
            index={lightboxIndex}
            onClose={() => setLightboxIndex(null)}
            onChange={setLightboxIndex}
            alt={t(`${product.name} の写真`, `Photo of ${product.name}`)}
          />
        )}

        {/* フローティングカートボタン（カートに商品があるときだけ右下に固定して出す） */}
        {cartCount > 0 && (
          <div style={{ position: 'fixed', bottom: 32, right: 32, zIndex: 100 }}>
            <Link
              to={scope.cartPath}
              style={{
                display: 'flex', alignItems: 'center', gap: 16,
                background: 'var(--c-accent, #1c1c1c)', color: '#FFFFFF', textDecoration: 'none',
                padding: '16px 32px', fontFamily: SANS, fontSize: 13, letterSpacing: '1px',
                boxShadow: '0 4px 20px rgba(0,0,0,0.18)',
              }}
            >
              {t(`カート (${cartCount})`, `Cart (${cartCount})`)}
            </Link>
          </div>
        )}
      </div>
    </>
  )
}
