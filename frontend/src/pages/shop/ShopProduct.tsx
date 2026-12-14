import { useEffect, useState } from 'react'
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom'
import LoadError from '../../components/loadError/LoadError'
import { useApi } from '../../hooks/useApi'
import { useShopScope } from '../../lib/shop/shopScope'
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

/** 「残りわずか」とみなす在庫数の上限（一覧と同じ） */
const LOW_STOCK_MAX = 3


/** ページの背景色（生成り） */
const BG = '#faf9f7'
/** 見出し用（明朝体）の書体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文用（ゴシック体）の書体 */
const SANS = "'Noto Sans JP', sans-serif"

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
   *  選んだ数量をカートに入れ、「追加しました」を少しのあいだ出す
   * @returns 戻り値なし。
   */
  const handleAdd = () => {
    // 非公開の商品（管理者のプレビュー）はカートに入れない
    if (!product || product.is_published === false) return
    add(product, qty)
    setAdded(true)
  }

  /**
   *  選んだ数量をカートに入れて、そのまま購入手続きへ進む
   * @returns 戻り値なし。
   */
  const handleBuyNow = () => {
    // 非公開の商品（管理者のプレビュー）は購入手続きへ進めない
    if (!product || product.is_published === false) return
    add(product, qty)
    navigate(scope.checkoutPath)
  }

  // 読み込み中
  if (loading) {
    return (
      <div role="status" style={{ background: BG, minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ fontFamily: SANS, color: '#aaa', fontSize: 13, letterSpacing: 2 }}>{t('読み込み中...', 'Loading...')}</p>
      </div>
    )
  }

  // 404 以外の失敗（通信の失敗など）は「見つかりません」ではなく再読み込みを案内する
  if (error && !error.message.startsWith('404')) return <LoadError onRetry={reload} />

  // 商品が無い（404・URL に id が無い）ときは「見つかりません」とショップへのリンク
  if (!product) {
    return (
      <div style={{ background: BG, minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
        <p style={{ fontFamily: SERIF, fontSize: 18, color: '#999', fontWeight: 300 }}>{t('商品が見つかりません。', 'Product not found.')}</p>
        <Link to={scope.shopPath} style={{ fontFamily: SANS, color: '#1c1c1c', fontSize: 13, letterSpacing: 1 }}>{t('ショップに戻る', 'Back to Shop')}</Link>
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
  // 非公開の商品を表示している（管理者のプレビュー）か
  const unpublished = product.is_published === false

  return (
    <>
      <PageMeta title={`${product.name} | Shop`} description={blocksToText(allBlocks) || product.name} ogImage={product.image_urls[0]} />

      <div style={{ background: BG, minHeight: '100vh' }}>

        {/* 非公開の商品を管理者が見ているときだけ、画面上部に出すプレビューの帯 */}
        {unpublished && (
          <div role="status" data-testid="preview-banner" style={{ background: '#c0392b', color: '#fff', textAlign: 'center', padding: '10px 16px', fontFamily: SANS, fontSize: 12, letterSpacing: 1 }}>
            {t('プレビュー（非公開の商品です。お客様には表示されません）', 'Preview (this product is unpublished and not visible to customers)')}
          </div>
        )}

        {/* パンくず */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 720, margin: '0 auto', padding: '14px 24px', display: 'flex', alignItems: 'center', gap: 8, fontFamily: SANS, fontSize: 12, color: '#aaa' }}>
        <Link to={scope.shopPath} style={{ color: '#aaa', textDecoration: 'none' }}>Shop</Link>
            <span>/</span>
            <span style={{ color: '#717171' }}>{product.name}</span>
          </div>
        </div>

        {/* 商品ページの本文（タイトル・価格・写真・説明・購入ボックス） */}
        <article style={{ maxWidth: 720, margin: '0 auto', padding: '56px 24px 0' }}>

          {/* ブランドラベル・タイトル */}
          <header style={{ marginBottom: 40 }}>
            <p style={{ fontFamily: SANS, fontSize: 10, letterSpacing: '3px', color: '#aaa', margin: '0 0 14px', textTransform: 'uppercase' }}>
              ei8ht plants
            </p>
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(24px, 3.5vw, 36px)', fontWeight: 400, color: '#1c1c1c', margin: 0, lineHeight: 1.6, letterSpacing: '0.04em' }}>
              {product.name}
            </h1>
          </header>

          {/* 価格（タイトル直下に小さく表示） */}
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 40, paddingBottom: 24, borderBottom: '1px solid #e8e3da' }}>
            <span style={{ fontFamily: SERIF, fontSize: 22, color: '#1c1c1c' }}>{formatYen(product.price)}</span>
            <span style={{ fontFamily: SANS, fontSize: 11, color: '#aaa' }}>{t('税込・送料別', 'Tax incl. · Shipping extra')}</span>
            {soldOut && <span style={{ fontFamily: SANS, fontSize: 12, color: '#c0392b', marginLeft: 8 }}>{t('売り切れ', 'Sold out')}</span>}
            {!soldOut && product.stock <= LOW_STOCK_MAX && <span style={{ fontFamily: SANS, fontSize: 12, color: '#c0392b', marginLeft: 8 }}>{t('残りわずか', 'Low stock')}</span>}
            {/* お気に入りのハート（右端） */}
            <span style={{ marginLeft: 'auto' }}>
              <FavoriteButton active={isFavorite(product.id)} onToggle={() => toggleFavorite(product.id)} productName={product.name} size={36} />
            </span>
          </div>

          {/* メイン画像（最初のimageブロック、またはimage_urls[0]） */}
          {heroUrl && (
            <div style={{ marginBottom: 40, background: '#f0ede8', overflow: 'hidden', aspectRatio: heroBlock?.type === 'image' && heroBlock.shape === 'square' ? '1/1' : '16/10' }}>
              <img fetchPriority="high" src={heroUrl} alt={product.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
            </div>
          )}

          {/* 本文ブロック */}
          <div style={{ marginBottom: 48 }}>
            {allBlocks.map((block, i) => {
              if (block.type === 'image') {
                // 大きな写真に使った画像は本文では繰り返さない。URL の無い画像ブロックも出さない
                if (i === heroImgIdx) return null
                return block.url ? (
                  <div key={i} style={{ marginBottom: 32, background: '#f0ede8', overflow: 'hidden', aspectRatio: block.shape === 'square' ? '1/1' : '4/3' }}>
                    <img loading="lazy" decoding="async" src={block.url} alt={t(`${product.name} の写真`, `Photo of ${product.name}`)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  </div>
                ) : null
              }
              if (block.type === 'heading') return (
                <h2 key={i} style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 400, color: '#1c1c1c', margin: '0 0 16px', letterSpacing: '0.04em', lineHeight: 1.6 }}>
                  {block.value}
                </h2>
              )
              if (block.type === 'text') return (
                <p key={i} style={{ fontFamily: SANS, fontSize: 15, color: '#3a3a3a', lineHeight: 2.2, margin: '0 0 28px', whiteSpace: 'pre-wrap' }}>
                  {block.value}
                </p>
              )
              return null
            })}

            {/* ブロックなし・複数画像の場合グリッド表示（2 枚目以降。1 枚目は上の大きな写真に使っている） */}
            {allBlocks.length === 0 && product.image_urls.length > 1 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 12, marginBottom: 12 }}>
                {product.image_urls.slice(1).map((url, i) => (
                  <div key={i} style={{ background: '#f0ede8', overflow: 'hidden', aspectRatio: '1/1' }}>
                    <img loading="lazy" decoding="async" src={url} alt={t(`${product.name} の写真 ${i + 2}`, `Photo ${i + 2} of ${product.name}`)} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 購入ボックス */}
          <div style={{ border: '1px solid #e8e3da', background: '#fff', padding: '36px 32px', marginBottom: 80 }}>
            <p style={{ fontFamily: SANS, fontSize: 10, letterSpacing: '3px', color: '#aaa', margin: '0 0 10px', textTransform: 'uppercase' }}>
              ei8ht plants
            </p>
            <p style={{ fontFamily: SERIF, fontSize: 20, fontWeight: 400, color: '#1c1c1c', margin: '0 0 20px', letterSpacing: '0.04em' }}>
              {product.name}
            </p>

            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: 8 }}>
              <span style={{ fontFamily: SERIF, fontSize: 28, color: '#1c1c1c' }}>{formatYen(product.price)}</span>
              <span style={{ fontFamily: SANS, fontSize: 12, color: '#aaa' }}>{t('税込・送料別', 'Tax incl. · Shipping extra')}</span>
            </div>

            {/* 在庫の残り（カートに入れている数も添える） */}
            <p style={{ fontFamily: SANS, fontSize: 12, color: soldOut ? '#c0392b' : '#aaa', margin: '0 0 28px' }}>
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 20 }}>
                  <span style={{ fontFamily: SANS, fontSize: 12, color: '#717171', letterSpacing: 1 }}>{t('数量', 'Qty')}</span>
                  <div style={{ display: 'flex', alignItems: 'center', border: '1px solid #ddd', background: '#fff' }}>
                    <button type="button" aria-label={t('数量を減らす', 'Decrease quantity')} onClick={() => setQty((q) => Math.max(1, q - 1))} style={{ width: 40, height: 40, border: 'none', background: 'none', fontSize: 18, cursor: 'pointer', color: '#1c1c1c' }}>−</button>
                    <span aria-live="polite" style={{ width: 36, textAlign: 'center', fontFamily: SERIF, fontSize: 16, color: '#1c1c1c' }}>{qty}</span>
                    <button type="button" aria-label={t('数量を増やす', 'Increase quantity')} onClick={() => setQty((q) => Math.min(maxQty, q + 1))} style={{ width: 40, height: 40, border: 'none', background: 'none', fontSize: 18, cursor: 'pointer', color: '#1c1c1c' }}>+</button>
                  </div>
                </div>

                {/* カートに入れる（追加直後は少しのあいだ押せない）・すぐに購入する */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <button
                    onClick={handleAdd}
                    disabled={added}
                    style={{
                      width: '100%', padding: '15px 0', border: 'none',
                      background: added ? '#a0a098' : '#1c1c1c', color: '#fff',
                      fontFamily: SANS, fontSize: 13, letterSpacing: '2px',
                      cursor: added ? 'default' : 'pointer', transition: 'background 0.2s',
                    }}
                  >
                    {added ? t('カートに追加しました', 'Added to Cart') : t('カートに入れる', 'Add to Cart')}
                  </button>
                  <button
                    onClick={handleBuyNow}
                    style={{
                      width: '100%', padding: '14px 0',
                      border: '1px solid #1c1c1c', background: 'transparent', color: '#1c1c1c',
                      fontFamily: SANS, fontSize: 13, letterSpacing: '2px', cursor: 'pointer',
                    }}
                  >
                    {t('すぐに購入する', 'Buy Now')}
                  </button>
                </div>
              </>
            )}

            {/* 売り切れのときは再入荷通知フォームを出す */}
            {soldOut && <RestockForm productId={product.id} />}

            {/* 配送説明 */}
            <div style={{ marginTop: 24, paddingTop: 20, borderTop: '1px solid #e8e3da' }}>
              <p style={{ fontFamily: SANS, fontSize: 12, color: '#aaa', margin: 0, lineHeight: 2 }}>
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
                <Link to="/official/shipping" style={{ color: '#717171' }}>{t('送料表を見る', 'View shipping rates')}</Link>
              </p>
            </div>
          </div>
        </article>

        {/* シェアボタンとショップに戻るリンク */}
        <div style={{ maxWidth: 720, margin: '0 auto', padding: '0 24px 80px' }}>
          {/* 共有ボタン（非公開のプレビューでは出さない） */}
          {!unpublished && (
            <div style={{ marginBottom: 24 }}>
              <ShareButtons url={`${window.location.origin}${scope.shopPath}/${id}`} text={`${product.name} | ${scope.shareLabel}`} />
            </div>
          )}
          <Link to={scope.shopPath} style={{ fontFamily: SANS, fontSize: 13, color: '#aaa', textDecoration: 'none', letterSpacing: 1 }}>
            {t('← Shop 一覧に戻る', '← Back to Shop')}
          </Link>
        </div>

        {/* 写真まとめ: 商品の写真を小さく並べ、押すと拡大表示する（2 枚以上あるときだけ） */}
        {allPhotos.length >= 2 && (
          <section aria-label={t('写真まとめ', 'All photos')} data-testid="photo-summary" style={{ maxWidth: 720, margin: '0 auto', padding: '0 24px 80px' }}>
            <p style={{ fontFamily: SANS, fontSize: 10, letterSpacing: '3px', color: '#aaa', margin: '0 0 14px', textTransform: 'uppercase' }}>
              {t('写真まとめ', 'All photos')}
            </p>
            {/* サムネイルを並べるグリッド（幅 96px 以上で折り返す） */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 8 }}>
              {allPhotos.map((url, i) => (
                <button
                  key={url}
                  type="button"
                  onClick={() => setLightboxIndex(i)}
                  aria-label={t(`${product.name} の写真 ${i + 1} を拡大`, `Enlarge photo ${i + 1} of ${product.name}`)}
                  style={{ padding: 0, border: 'none', background: '#f0ede8', overflow: 'hidden', aspectRatio: '1/1', cursor: 'zoom-in' }}
                >
                  <img loading="lazy" decoding="async" src={url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                </button>
              ))}
            </div>
          </section>
        )}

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
                display: 'flex', alignItems: 'center', gap: 12,
                background: '#1c1c1c', color: '#fff', textDecoration: 'none',
                padding: '14px 28px', fontFamily: SANS, fontSize: 13, letterSpacing: '1px',
                boxShadow: '0 4px 20px rgba(0,0,0,0.18)',
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M6 2L3 6v14a2 2 0 002 2h14a2 2 0 002-2V6l-3-4zM3 6h18M16 10a4 4 0 01-8 0" />
              </svg>
              {t(`カート (${cartCount})`, `Cart (${cartCount})`)}
            </Link>
          </div>
        )}
      </div>
    </>
  )
}
