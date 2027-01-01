import { useParams, Link } from 'react-router-dom'
import { api, type Article, type Product } from '../../lib/api/api'
import { parseBlocks, blocksToText } from '../../lib/blocks'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import { parseLocalDate } from '../../lib/localDate'
import PageMeta from '../../components/PageMeta'
import ShareButtons from '../../components/ShareButtons'
import LoadError from '../../components/loadError/LoadError'
import { useApi } from '../../hooks/useApi'
import { formatYen } from '../../lib/format'
import { trackAddToCart } from '../../lib/shop/ecommerceItems'
import { SERIF, SANS } from '../home/homeTypography'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'

/**
 * 日付の文字列を英語形式の日付ラベルに変換する（日付だけの文字列は現地の日付として読む）
 * @param s - 日付の文字列（YYYY-MM-DD または ISO 形式）
 * @returns 「May 1, 2026」の形（日付が無ければ空文字）
 */
function fmtDate(s: string | null): string {
  if (!s) return ''
  return parseLocalDate(s).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
}

/**
 * 記事詳細ページ。ブロックコンテンツのレンダリング・関連商品表示・シェアボタンを提供する
 * @returns 記事詳細の画面（読み込み中・失敗・見つからないときはそれぞれの案内）
 */
export default function JournalArticle() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // URL の記事 id（/journal/:id）
  const { id } = useParams<{ id: string }>()
  // カートへの追加と、カートの中身（右下のカートボタン用）
  const { add, items } = useCart()

  /**
   * 記事で紹介した商品を 1 点カートに入れ、実際に増えたときだけ GA4 にカートへの追加を送る
   * 1. 追加する前に、その商品がカートに入っている数を読む（実際に増えた数の計算に使う）
   * 2. カートに 1 点入れる（在庫数が上限）
   * 3. 増えた数が 1 以上なら add_to_cart を送る（state の更新関数の外で呼ぶ。失敗しても操作は止めない）
   * @param p - カートに入れる商品
   * @returns なし
   */
  const handleAddLinked = (p: Product) => {
    // 1. 追加する前のカートの数
    const inCart = items.find((i) => i.product.id === p.id)?.quantity ?? 0
    // 2. カートに入れる
    add(p)
    // 3. 計測（ジャーナルはブランド別ショップではないので、ブランドは商品の 1 つ目）
    trackAddToCart(p, 1, inCart, null)
  }

  // 記事を取得し、関連商品 ID があれば全商品リストから絞り込んで併せて返す。
  // 別の記事へ移ったら読み込み中に戻り、前の記事の応答が後から届いても捨てる（useApi）。
  // ページの先頭へのスクロールは App.tsx の ScrollToTop が行う
  const { data, loading, error, reload } = useApi(
    async (): Promise<{ article: Article; linkedProducts: Product[] }> => {
      // 1. 記事を取る
      const a = await api.articles.get(id ?? '')
      // 2. 関連商品が無ければそのまま返す
      if (!a.product_ids || a.product_ids.length === 0) return { article: a, linkedProducts: [] }
      // 3. 全商品から関連商品を絞り込む。関連商品が取れなくても記事は表示する
      const all = await api.products.list().catch(() => [] as Product[])
      return { article: a, linkedProducts: all.filter((p) => a.product_ids.includes(p.id)) }
    },
    [id],
    { enabled: !!id },
  )
  // 表示する記事（見つからなければ null）と、記事で紹介した商品
  const article = data?.article ?? null
  // 記事に関連付けられた商品（記事未取得なら空）
  const linkedProducts = data?.linkedProducts ?? []

  // 読み込み中
  if (loading) {
    return (
      <div role="status" style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ fontFamily: SANS, color: '#b4ada4', fontSize: 12, letterSpacing: 3 }}>{t('読み込み中...', 'Loading...')}</p>
      </div>
    )
  }

  // 404 以外の失敗（通信の失敗など）は「見つかりません」ではなく再読み込みを案内する
  if (error && !error.message.startsWith('404')) return <LoadError onRetry={reload} />

  // 記事が無い（404・URL に id が無い）ときは「見つかりません」と一覧へのリンク
  if (!article) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
        <p style={{ fontFamily: SERIF, fontSize: 20, color: '#8c8478', fontWeight: 500 }}>{t('記事が見つかりません。', 'Article not found.')}</p>
        <Link to="/official/journal" style={{ fontFamily: SANS, color: '#1a1a18', fontSize: 12, letterSpacing: '0.04em' }}>← Journal</Link>
      </div>
    )
  }

  // 本文のブロック
  const allBlocks = parseBlocks(article.content)
  // 最初の画像ブロックを見出しの大きな写真に使う（無ければ記事の 1 枚目の画像）
  const heroImgIdx = allBlocks.findIndex((b) => b.type === 'image' && !!b.url)
  /** 見出し画像に使う最初の画像ブロック（無ければ undefined） */
  const heroBlock = allBlocks[heroImgIdx]
  /** ブロック画像を優先し、無い場合は記事の代表画像を使うヒーロー画像 URL */
  const heroUrl: string | null = heroBlock?.type === 'image' ? heroBlock.url : (article.image_urls[0] ?? null)
  // カートに入っている数量の合計（右下のカートボタン用）
  const cartCount = items.reduce((s, i) => s + i.quantity, 0)

  return (
    <>
      <PageMeta title={`${article.title} | Journal`} description={blocksToText(allBlocks) || article.title} ogImage={heroUrl ?? undefined} />

      {/* ヘッダービジュアル — フルブリード */}
      <div style={{ background: '#1a1a18', position: 'relative', overflow: 'hidden' }}>
        {/* 大きな写真（無ければ高さだけの暗い帯） */}
        {heroUrl && (
          <img
            fetchPriority="high"
            {...thumbProps(heroUrl, THUMB_SIZES.cover)}
            alt={article.title}
            style={{ width: '100%', height: 'clamp(320px, 55vw, 600px)', objectFit: 'cover', display: 'block', opacity: 0.72 }}
          />
        )}
        {!heroUrl && <div style={{ height: 'clamp(200px, 30vw, 320px)' }} />}

        {/* オーバーレイテキスト（タグ・タイトル・公開日）。写真があるときは写真の下端に重ね、下から暗くして読みやすくする */}
        <div style={{
          position: heroUrl ? 'absolute' : 'relative',
          bottom: 0, left: 0, right: 0,
          padding: 'clamp(24px, 4vw, 64px)',
          background: heroUrl ? 'linear-gradient(to top, rgba(20,20,18,0.86) 0%, rgba(20,20,18,0.3) 70%, transparent 100%)' : 'transparent',
        }}>
          <div style={{ maxWidth: 800, margin: '0 auto' }}>
            {article.tags.length > 0 && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
                {article.tags.map((tag) => (
                  <span key={tag} style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '0.04em', color: '#c8c0b4', border: '1px solid rgba(200,192,180,0.4)', padding: '8px 16px' }}>
                    {tag}
                  </span>
                ))}
              </div>
            )}
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(28px, 5vw, 56px)', fontWeight: 'var(--font-heading-weight)', color: heroUrl ? '#fffdf9' : '#1a1a18', margin: '0 0 16px', lineHeight: 1.25, letterSpacing: 'var(--font-heading-tracking)' }}>
              {article.title}
            </h1>
            {article.published_at && (
              <p style={{ fontFamily: SANS, fontSize: 12, color: heroUrl ? 'rgba(255,253,249,0.55)' : '#b4ada4', margin: 0, letterSpacing: '1.5px' }}>
                {fmtDate(article.published_at)}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* パンくず */}
      <div style={{ background: 'var(--c-surface)', borderBottom: '1px solid var(--c-border)' }}>
        <div style={{ maxWidth: 800, margin: '0 auto', padding: '16px 24px', display: 'flex', alignItems: 'center', gap: 8, fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', letterSpacing: '1px' }}>
          <Link to="/official/journal" style={{ color: 'var(--c-muted)', textDecoration: 'none', letterSpacing: '0.04em', fontSize: 12 }}>Journal</Link>
          <span style={{ color: 'var(--c-muted)' }}>/</span>
          <span style={{ color: 'var(--c-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{article.title}</span>
        </div>
      </div>

      {/* 本文 */}
      <article style={{ maxWidth: 740, margin: '0 auto', padding: 'clamp(40px, 6vw, 72px) 24px clamp(64px, 8vw, 104px)' }}>

        {/* 本文ブロック */}
        <div>
          {allBlocks.map((block, i) => {
            if (block.type === 'image') {
              // 大きな写真に使った画像は本文では繰り返さない。URL の無い画像ブロックも出さない
              if (i === heroImgIdx) return null
              return block.url ? (
                <figure key={i} style={{ margin: '48px -24px', background: '#e8e3da', overflow: 'hidden' }}>
                  <img loading="lazy" decoding="async" {...thumbProps(block.url, THUMB_SIZES.full)} alt={article.title} style={{ width: '100%', display: 'block', maxHeight: 520, objectFit: 'cover' }} />
                </figure>
              ) : null
            }
            if (block.type === 'heading') return (
              <h2 key={i} style={{ fontFamily: SERIF, fontSize: 'clamp(22px, 2.4vw, 28px)', fontWeight: 'var(--font-heading-weight)', color: 'var(--c-ink)', margin: '48px 0 24px', letterSpacing: 'var(--font-heading-tracking)', lineHeight: 1.5 }}>
                {block.value}
              </h2>
            )
            if (block.type === 'text') return (
              <p key={i} style={{ fontFamily: SANS, fontSize: 15, color: 'var(--c-body)', lineHeight: 2.4, margin: '0 0 32px', whiteSpace: 'pre-wrap', letterSpacing: '0.02em' }}>
                {block.value}
              </p>
            )
            return null
          })}

          {/* 本文が空の古い記事は、2 枚目以降の画像を 2 列で並べる（1 枚目は上の大きな写真に使っている） */}
          {allBlocks.length === 0 && article.image_urls.length > 1 && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 16, marginTop: 32 }}>
              {article.image_urls.slice(1).map((url, i) => (
                <div key={i} style={{ background: '#e8e3da', overflow: 'hidden', aspectRatio: '1/1' }}>
                  <img loading="lazy" decoding="async" {...thumbProps(url, THUMB_SIZES.productCard)} alt={`${article.title} ${i + 2}`} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 関連商品 */}
        {linkedProducts.length > 0 && (
          <div style={{ borderTop: '1px solid var(--c-border)', marginTop: 64, paddingTop: 56 }}>
            <h2 style={{ fontFamily: SERIF, fontSize: 'clamp(22px, 2.2vw, 26px)', fontWeight: 'var(--font-heading-weight)', color: 'var(--c-ink)', margin: '0 0 40px' }}>
              {t('記事で紹介した商品', 'Featured Products')}
            </h2>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 32 }}>
              {linkedProducts.map((p) => (
                <div key={p.id}>
                  <Link to={`/official/shop/${p.id}`} style={{ display: 'block', overflow: 'hidden', aspectRatio: '1/1', background: '#e8e3da', marginBottom: 16 }}>
                    {p.image_urls[0] ? (
                      <img loading="lazy" decoding="async" {...thumbProps(p.image_urls[0], THUMB_SIZES.productCard)} alt={p.name} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.5s ease' }}
                        onMouseEnter={(e) => { (e.currentTarget as HTMLImageElement).style.transform = 'scale(1.04)' }}
                        onMouseLeave={(e) => { (e.currentTarget as HTMLImageElement).style.transform = 'scale(1)' }}
                      />
                    ) : (
                      <div style={{ width: '100%', height: '100%', background: '#e8e3da' }} />
                    )}
                  </Link>
                  <Link to={`/official/shop/${p.id}`} style={{ textDecoration: 'none', color: 'inherit' }}>
                    <p style={{ fontFamily: SERIF, fontSize: 15, fontWeight: 500, color: 'var(--c-ink)', margin: '0 0 8px', lineHeight: 1.5 }}>{p.name}</p>
                  </Link>
                  {/* 金額と税の注記: 売り切れの商品は出さない（下の「売り切れ」の表示だけにする） */}
                  {p.stock > 0 && (
                    <p style={{ fontFamily: SANS, fontSize: 13, color: 'var(--c-muted)', margin: '0 0 16px' }}>
                      {formatYen(p.price)}
                      <span style={{ fontSize: 12, color: 'var(--c-muted)', marginLeft: 8 }}>{t('税込・送料別', 'Tax incl. · Shipping extra')}</span>
                    </p>
                  )}
                  {/* 在庫があればカートに入れるボタン、無ければ「売り切れ」 */}
                  {p.stock > 0 ? (
                    <button
                      onClick={() => handleAddLinked(p)}
                      style={{ padding: '8px 16px', background: 'var(--c-accent, var(--c-ink))', color: '#FFFFFF', border: 'none', fontFamily: SANS, fontSize: 12, letterSpacing: '0.04em', cursor: 'pointer' }}
                    >
                      {t('カートに入れる', 'Add to Cart')}
                    </button>
                  ) : (
                    <p style={{ fontFamily: SANS, fontSize: 12, color: '#c04040', margin: 0, letterSpacing: 1 }}>{t('売り切れ', 'Sold out')}</p>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* シェアボタンと一覧へ戻るリンク */}
        <div style={{ borderTop: '1px solid var(--c-border)', paddingTop: 40, marginTop: linkedProducts.length > 0 ? 56 : 24 }}>
          <div style={{ marginBottom: 24 }}>
            <ShareButtons url={`${window.location.origin}/official/journal/${id}`} text={article.title} />
          </div>
          <Link to="/official/journal" style={{ fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', textDecoration: 'none', letterSpacing: '0.04em' }}>
            ← Back to Journal
          </Link>
        </div>
      </article>

      {/* フローティングカートボタン（カートに商品があるときだけ右下に固定して出す） */}
      {cartCount > 0 && (
        <div style={{ position: 'fixed', bottom: 32, right: 32, zIndex: 100 }}>
          <Link
            to="/official/cart"
            style={{ display: 'flex', alignItems: 'center', gap: 16, background: 'var(--c-accent, var(--c-ink))', color: '#FFFFFF', textDecoration: 'none', padding: '16px 24px', fontFamily: SANS, fontSize: 12, letterSpacing: '1px', boxShadow: '0 4px 24px rgba(0,0,0,0.2)' }}
          >
            {t(`カート (${cartCount})`, `Cart (${cartCount})`)}
          </Link>
        </div>
      )}
    </>
  )
}
