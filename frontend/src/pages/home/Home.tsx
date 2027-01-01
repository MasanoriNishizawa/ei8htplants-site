import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import EventPreview from '../../components/EventPreview'
import { api, type Event, type Product, type Article } from '../../lib/api/api'
import { parseBlocks } from '../../lib/blocks'
import PageMeta from '../../components/PageMeta'
import { useT } from '../../lib/lang/lang'
import { parseLocalDate } from '../../lib/localDate'
import { TEXT_LOGO } from '../../lib/brand/brands'
import HomeBrandShowcase from './HomeBrandShowcase'
import HomeSocialSection from './HomeSocialSection'
import HomeShopSection from './HomeShopSection'
import { SERIF, SANS } from './homeTypography'
import { usePageImageAssets } from '../../lib/pageImages/usePageImageAssets'
import { usePageImageEditMode } from '../../lib/pageImages/pageImageEdit'
import { OFFICIAL_HERO_SLOT } from '../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../components/PageImageSlotTarget'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'
import { soldOutLast } from '../../lib/shop/stockOrder'

/**
 * 記事コンテンツからテキストブロックを抽出し、指定文字数で切り詰めた抜粋を返す
 * @param content - ブロック JSON または生テキスト
 * @param max - 抜粋の最大文字数（デフォルト 90）
 * @returns 抜粋（max を超えたら末尾に「…」を付ける）
 */
function articleExcerpt(content: string | null, max = 90): string {
  if (!content) return ''
  // 1. 本文をブロックに分け、テキストのブロックだけをつなぐ（見出し・画像は除く）
  const blocks = parseBlocks(content)
  /** 抜粋に使うテキストブロックの本文をつないだ文字列 */
  const text = blocks.flatMap((b) => (b.type === 'text' ? [b.value] : [])).join(' ')
  // 2. テキストのブロックが無ければ、元の文字列から「## 見出し」の行を除き、改行を空白にして使う
  const src = text || content.replace(/^## .+$/gm, '').replace(/\n+/g, ' ').trim()
  // 3. 長ければ切り詰める
  return src.length > max ? src.slice(0, max) + '…' : src
}

/**
 * 日付の文字列を英語形式の短い日付ラベルに変換する（日付だけの文字列は現地の日付として読む）
 * @param s - 日付の文字列（YYYY-MM-DD または ISO 形式）
 * @returns 「May 1, 2026」の形（日付が無ければ空文字）
 */
function fmtDate(s: string | null): string {
  if (!s) return ''
  return parseLocalDate(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}

/** セクションのあいだの横線 */
const divider: React.CSSProperties = {
  border: 'none', borderTop: '1px solid var(--c-border)', margin: 0,
}

/** 各セクション（次のイベント・新着・ジャーナル）の外枠: 最大幅 1200px・画面幅に応じた上下左右の余白 */
const sectionStyle: React.CSSProperties = {
  maxWidth: 1200, margin: '0 auto', padding: 'clamp(56px, 8vw, 96px) clamp(24px, 4vw, 48px)',
}

/** セクションの見出し行: 左に見出し、右に一覧への下線リンクを下揃えで並べる */
const sectionHeadStyle: React.CSSProperties = {
  display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 32, gap: 16, flexWrap: 'wrap',
}

/** セクションの見出し（h2）: 明朝体・立体（斜体にしない）・中見出しの大きさ */
const sectionTitleStyle: React.CSSProperties = {
  fontFamily: SERIF, fontSize: 'var(--brand-type-subheading)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0, color: 'var(--c-ink)',
}

/**
 * ホームページ。大きな写真と 1 行のキャッチ・3 ブランドのカード・次回イベント・ショップの新着・ジャーナル・Instagram を表示する。
 * ヒーローの写真（official-hero）は、管理画面「ページ画像の編集」で保存した URL → プロジェクト内の画像（localSrc）の順で出す。
 * 管理画面のプレビュー（編集モード）では、ヒーローのフェードインと写真の拡大を止め（最初から終わった状態）、写真の上に枠を重ねる。
 * @returns トップページの画面
 */
export default function Home() {
  // 次回のイベント（無ければ null。セクションごと出さない）
  const [nextEvent, setNextEvent] = useState<Event | null>(null)
  // ショップの新着（最大 6 件。3 列で 2 行）
  const [products, setProducts] = useState<Product[]>([])
  // ジャーナルの新着 3 件
  const [articles, setArticles] = useState<Article[]>([])
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // ヒーローのフェードインを始めたら true（編集モードでは動かさないよう、最初から true）
  const [loaded, setLoaded] = useState(editMode)
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面で保存した画像 URL（編集モードなら草稿）から、枠ごとの表示画像を返す関数（prefix=official- の一括取得）
  const { resolve } = usePageImageAssets('official')
  // ヒーローの写真の URL（保存した URL → localSrc の順）
  const heroSrc = resolve(OFFICIAL_HERO_SLOT.key) ?? OFFICIAL_HERO_SLOT.localSrc ?? ''

  // 1. 次回イベント・商品・記事を並列で取得する（ギャラリーはフッターの Gallery から開くので、ホームでは取得しない）。
  // トップページは失敗したセクションを出さないだけにする（「まだありません」のような誤った案内は出さない）
  useEffect(() => {
    // 1. 開催前のイベントを開始日の近い順に並べ、先頭を次回のイベントにする
    api.events.list(false).then((events) => {
      /** 開催日が近い順に並べ替えたイベント一覧 */
      const sorted = [...events].sort(
        (a, b) => new Date(a.start_date).getTime() - new Date(b.start_date).getTime()
      )
      setNextEvent(sorted[0] ?? null)
    }).catch(() => {})
    // 2. 商品と記事は先頭から決まった件数だけを新着枠に渡す（商品は売り切れを後ろへ回してから選ぶ）
    api.products.list().then((p) => setProducts(soldOutLast(p).slice(0, 6))).catch(() => {})
    api.articles.list().then((a) => setArticles(a.slice(0, 3))).catch(() => {})
  }, [])

  // マウント直後に loaded フラグを立てて、ヒーローのフェードインアニメーションを開始する
  useEffect(() => {
    // 編集モードでは最初から表示済みなので、タイマーを使わない
    if (editMode) return
    /** 初回描画の直後にヒーロー表示状態を切り替える短い遅延 */
    const timer = setTimeout(() => setLoaded(true), 60)
    return () => clearTimeout(timer)
  }, [editMode])

  return (
    <>
      <PageMeta />

      {/* ─── HERO ───（大きな写真・ロゴ・1 行のキャッチ・ブランドとショップへの導線だけを置く） */}
      <section className={`home-hero${loaded ? ' is-loaded' : ''}${editMode ? ' is-static' : ''}`}>
        {heroSrc && <img className="home-hero-photo" {...thumbProps(heroSrc, THUMB_SIZES.cover)} alt={t('手のひらに載った小さな植物', 'A small plant resting in the palm of a hand')} fetchPriority="high" />}
        {/* 編集モードのときだけ、ヒーロー全体（背景の写真）の上に枠を重ねる（ふつうの公開ページでは何も出さない） */}
        <PageImageSlotTarget slotKey={OFFICIAL_HERO_SLOT.key} empty={!heroSrc} />
        <div className="home-hero-wash" aria-hidden="true" />
        <div className="home-hero-copy">
          <img src={TEXT_LOGO} alt="ei8ht plants" />
          {/* キャッチは 1 つだけ（ブランド一覧ページなどでは繰り返さない） */}
          <h1>{t(<>育て、仕立て、<br />ともに暮らす。</>, <>Grow it. Style it.<br />Live with it.</>)}</h1>
          {/* 導線: 塗りの角ボタン（ブランド）と下線リンク（ショップ）の 2 種類 */}
          <div className="home-hero-actions">
            <Link to="/official/brands" className="site-btn">{t('ブランドを見る', 'View brands')}</Link>
            <Link to="/official/shop" className="site-link">{t('ショップへ', 'Visit the shop')}</Link>
          </div>
        </div>
      </section>

      <HomeBrandShowcase />

      <hr style={divider} />

      {/* ─── NEXT EVENT ───（開催前のイベントがあるときだけ） */}
      {nextEvent && (
        <>
          <section style={sectionStyle}>
            <div style={sectionHeadStyle} data-reveal>
              <h2 style={sectionTitleStyle}>
                {t('次のイベント', 'Next event')}
              </h2>
              <Link to="/official/events" className="site-link">
                {t('イベント一覧', 'All events')}
              </Link>
            </div>
            <div data-reveal>
              <EventPreview event={nextEvent} horizontal />
            </div>
          </section>
          <hr style={divider} />
        </>
      )}

      {/* ─── SHOP ───（商品があるときだけ。在庫切れは画像を暗くして SOLD OUT を重ねる） */}
      {products.length > 0 && (
        <>
          <HomeShopSection products={products} />
          <hr style={divider} />
        </>
      )}

      {/* ─── JOURNAL ───（記事があるときだけ。1 件目は 2 列分の幅で抜粋も出す） */}
      {articles.length > 0 && (
        <>
          <section style={sectionStyle}>
            <div style={sectionHeadStyle} data-reveal>
              <h2 style={sectionTitleStyle}>
                {t('ジャーナル', 'Journal')}
              </h2>
              <Link to="/official/journal" className="site-link">
                {t('記事一覧', 'All articles')}
              </Link>
            </div>
            <div className="home-journal-grid" data-reveal>
              {articles.map((a, idx) => (
                <Link key={a.id} to={`/official/journal/${a.id}`} style={{ textDecoration: 'none', color: 'inherit', display: 'block', gridColumn: idx === 0 ? 'span 2' : undefined }} className={idx === 0 ? 'home-journal-card home-journal-featured' : 'home-journal-card'}>
                  <div style={{ display: idx === 0 ? undefined : 'flex', flexDirection: idx === 0 ? undefined : 'column', height: '100%' }}>
                    <div style={{ overflow: 'hidden', background: 'var(--c-border)', aspectRatio: idx === 0 ? '16/7' : '4/3', marginBottom: 16, position: 'relative' }}>
                      {a.image_urls[0] ? (
                        <img {...thumbProps(a.image_urls[0], idx === 0 ? THUMB_SIZES.homeJournalFeatured : THUMB_SIZES.homeJournalCard)} alt={a.title} className="home-zoom-img" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                      ) : (
                        <div style={{ width: '100%', height: '100%', background: 'var(--c-placeholder, var(--c-border))' }} />
                      )}
                    </div>
                    {a.published_at && (
                      <p style={{ fontFamily: SANS, fontSize: 'var(--brand-type-meta)', color: 'var(--c-muted)', margin: '0 0 8px', letterSpacing: '0.06em' }}>{fmtDate(a.published_at)}</p>
                    )}
                    <p style={{ fontFamily: SERIF, fontSize: idx === 0 ? 'var(--brand-type-emphasis)' : 'var(--brand-type-body-small)', color: 'var(--c-ink)', margin: '0 0 8px', lineHeight: 1.5, letterSpacing: '0.02em' }}>
                      {a.title}
                    </p>
                    {idx === 0 && articleExcerpt(a.content) && (
                      <p style={{ fontFamily: SANS, fontSize: 'var(--brand-type-body-small)', color: 'var(--c-muted)', margin: '0 0 16px', lineHeight: 1.75 }}>
                        {articleExcerpt(a.content)}
                      </p>
                    )}
                  </div>
                </Link>
              ))}
            </div>
          </section>
          <hr style={divider} />
        </>
      )}

      <HomeSocialSection />
    </>
  )
}
