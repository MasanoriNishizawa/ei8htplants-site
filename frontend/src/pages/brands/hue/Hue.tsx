import { useEffect, useRef } from 'react'
import { Link } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { BRAND } from '../../../lib/brand/brands'
import { useHueImages } from './useHueImages'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { HUE_PAGE_SLOTS } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'

/**
 * 色の写真の番号（0 始まり）から、管理画面の枠のキーを返す（'hue-color-01' など）。
 * @param index - 0 始まりの写真の番号
 * @returns 枠のキー
 */
const hueSlotKey = (index: number) => HUE_PAGE_SLOTS[index]?.key ?? `hue-color-${String(index + 1).padStart(2, '0')}`

/**
 * HUE 専用サイトを描画し、植物を陶器の鉢に仕立てて暮らしに添えるブランド体験を提供する。
 * 管理画面「ページ画像の編集」のプレビュー（編集モード）では、動きを「動きを減らす設定」と同じ止めた状態にし、
 * 6枚の色写真の上に枠（PageImageSlotTarget）を重ねる。写真の並びの枠が本体で、同じ写真を使う3章・カードの枠は2つ目以降の枠にする。
 * @returns HUE ブランドトップの React 要素。
 */
export default function Hue() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面から設定した6枚の色写真（編集モードなら草稿）
  const paletteImages = useHueImages()
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // ページ全体の動き用クラスと進捗 CSS 変数を設定するルート要素
  const homeRef = useRef<HTMLDivElement>(null)
  // スクロール進捗で背景の変化を制御するヒーロー領域
  const heroRef = useRef<HTMLElement>(null)
  // 横移動ストーリーの進捗計算に使うセクション
  const storyRef = useRef<HTMLElement>(null)
  // スクロール進捗に合わせて横へ移動するストーリー列
  const storyTrackRef = useRef<HTMLDivElement>(null)
  // ストーリーのスクロール進捗を示すバー
  const storyProgressRef = useRef<HTMLSpanElement>(null)
  // 現在表示中の章番号を示すカウンター
  const storyCounterRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    // 動きの設定を適用する HUE トップのルート要素
    const root = homeRef.current
    if (!root) return

    // スクロール表示演出の対象要素
    const revealItems = Array.from(root.querySelectorAll<HTMLElement>('[data-hue-reveal]'))
    // OS 設定でアニメーションを減らす必要があるか（管理画面のプレビューの編集モードでも、同じく動きを止める）
    const reducedMotion = editMode || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    root.classList.add('hue-motion-ready')

    if (reducedMotion || !('IntersectionObserver' in window)) {
      root.classList.add('hue-motion-reduced')
      revealItems.forEach((item) => item.classList.add('is-inview'))
      return () => root.classList.remove('hue-motion-ready', 'hue-motion-reduced')
    }

    // 画面に入った要素へ表示済みクラスを付ける監視処理
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return
        entry.target.classList.add('is-inview')
        observer.unobserve(entry.target)
      })
    }, { threshold: 0.12, rootMargin: '0px 0px -7% 0px' })
    revealItems.forEach((item) => observer.observe(item))

    /**
     * スクロール進捗を 0〜1 の範囲に収める。
     * @param value - 0〜1 に収める進捗値
     * @returns 0 以上 1 以下に制限した進捗値
     */
    const clamp = (value: number) => Math.min(1, Math.max(0, value))
    // 予約中のアニメーションフレーム ID（0 は未予約）
    let frame = 0
    /**
     * スクロール位置に応じてヒーローと横移動ストーリーの表示を更新する。
     * @returns 戻り値なし。
     */
    const updateScrollMotion = () => {
      frame = 0
      // 背景進捗を更新するヒーロー要素
      const hero = heroRef.current
      // 横スクロールの進捗を計算するストーリーセクション
      const story = storyRef.current
      // 横方向に移動させるストーリー列
      const track = storyTrackRef.current
      if (hero) {
        // 画面上のヒーロー位置と高さ
        const rect = hero.getBoundingClientRect()
        root.style.setProperty('--hue-hero-progress', clamp(-rect.top / Math.max(1, rect.height)).toFixed(3))
      }
      if (!story || !track) return

      if (window.matchMedia('(min-width: 900px)').matches) {
        // 1. 固定ヘッダーを差し引いたストーリー表示領域と、横移動に使うスクロール距離を求める
        const storyTop = window.scrollY + story.getBoundingClientRect().top
        // CSS で設定された固定ヘッダー高（未設定時は既定値）
        const headerHeight = Number.parseFloat(getComputedStyle(root).getPropertyValue('--brand-site-header-height')) || 82
        // 固定ヘッダーを除いたストーリーの表示可能な高さ
        const pinHeight = Math.max(1, window.innerHeight - headerHeight)
        // 横移動の進捗に割り当てる縦スクロール距離
        const travel = Math.max(1, story.offsetHeight - pinHeight)
        // 2. 進捗を横移動距離と進捗バーに反映し、表示中の章番号を更新する
        const progress = clamp((window.scrollY - storyTop) / travel)
        // ストーリー列を横へ動かす最大距離
        const maxX = Math.max(0, track.scrollWidth - window.innerWidth)
        track.style.transform = `translate3d(${-maxX * progress}px, 0, 0)`
        if (storyProgressRef.current) storyProgressRef.current.style.transform = `scaleX(${progress})`
        if (storyCounterRef.current) {
          // 進捗に応じて表示する章番号（1〜3）
          const chapter = Math.min(3, Math.round(progress * 2) + 1)
          storyCounterRef.current.textContent = `${String(chapter).padStart(2, '0')} / 03`
        }
      } else {
        track.style.transform = ''
        if (storyProgressRef.current) storyProgressRef.current.style.transform = 'scaleX(0)'
      }
    }
    /**
     * スクロール更新を次のアニメーションフレームにまとめて依頼する。
     * @returns 戻り値なし。
     */
    const requestScrollUpdate = () => {
      if (frame) return
      frame = window.requestAnimationFrame(updateScrollMotion)
    }
    updateScrollMotion()
    window.addEventListener('scroll', requestScrollUpdate, { passive: true })
    window.addEventListener('resize', requestScrollUpdate)

    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', requestScrollUpdate)
      window.removeEventListener('resize', requestScrollUpdate)
      if (frame) window.cancelAnimationFrame(frame)
      root.classList.remove('hue-motion-ready', 'hue-motion-reduced')
      root.style.removeProperty('--hue-hero-progress')
      if (storyTrackRef.current) storyTrackRef.current.style.transform = ''
    }
  }, [editMode])

  // トップページの横移動ストーリーで表示する3つの章
  const stories = [
    {
      label: t('植物 / 暮らし', 'PLANT / LIFE'),
      title: t(<>窓辺に、<br />植物を迎える。</>, <>Welcome a plant by the window.</>),
      body: t('いつもの窓辺に一鉢あるだけで、部屋の空気が少しやわらぎます。日々の変化も、植物と暮らす楽しみのひとつです。', 'One potted plant by the usual window can soften a room. Small changes through the day are part of living with it.'),
      image: paletteImages[0],
      slotKey: hueSlotKey(0),
      caption: t('窓辺の一鉢', 'A PLANT BY THE WINDOW'),
    },
    {
      label: t('育てる / 成長', 'GROW / GROWTH'),
      title: t(<>育つ時間を、<br />ゆっくり眺める。</>, <>Watch it grow, slowly.</>),
      body: t('新しい葉に気づく日が、暮らしの小さな楽しみになります。植物のペースで、ゆっくり付き合います。', 'Noticing a new leaf becomes a small pleasure of the day. Take it slowly, at the plant’s own pace.'),
      image: paletteImages[2],
      slotKey: hueSlotKey(2),
      caption: t('育つ時間', 'GROWING TIME'),
    },
    {
      label: t('鉢 / 居場所', 'POT / PLACE'),
      title: t(<>陶器の鉢に仕立てた、<br />一鉢。</>, <>One plant,<br />set in a ceramic pot.</>),
      body: t('植物と鉢を、ひとつの組み合わせに。届いたらそのまま、いつもの部屋に迎えられます。', 'Plant and pot, as one piece. Ready to place in your everyday room as it arrives.'),
      image: paletteImages[4],
      slotKey: hueSlotKey(4),
      caption: t('暮らしになじむ一鉢', 'A PLANT IN ITS PLACE'),
    },
  ]
  // 下部に並べる HUE 編集ページへのリンク一覧
  const readingLinks = [
    { href: '/about', label: t('HUEについて', 'ABOUT HUE'), title: t('植物と暮らす、HUEのこと。', 'A life with plants, in the HUE way.'), image: paletteImages[1], slotKey: hueSlotKey(1), index: '01' },
    { href: '/choose', label: t('一鉢の選び方', 'CHOOSING A PLANT'), title: t('好き、から始める一鉢選び。', 'Start with what you love.'), image: paletteImages[3], slotKey: hueSlotKey(3), index: '02' },
    { href: '/living', label: t('植物のある部屋', 'PLANTS AT HOME'), title: t('一鉢から、植物のある部屋に。', 'One plant, and a room with plants.'), image: paletteImages[5], slotKey: hueSlotKey(5), index: '03' },
  ]

  return (
    <div className="hue-home" ref={homeRef}>
      <PageMeta
        title="HUE by ei8ht plants"
        description={t('HUE は、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするラインです。', 'Plants set in ceramic pots, ready to bring into your everyday life. HUE by ei8ht plants.')}
        ogImage="/img/logo-hue.png"
      />

      {/* HUE のブランドメッセージ（暮らしに植物を添える一鉢）を伝えるヒーロー */}
      <section className="hue-editorial-hero" aria-labelledby="hue-title" ref={heroRef}>
        <div className="hue-hero-copy" data-hue-reveal="rise">
          <p className="hue-overline">{t('暮らしに植物を添える', 'A PLANT FOR EVERYDAY LIFE')} <span>NO. 01</span></p>
          <h1 id="hue-title">{t(<>植物と、<br /><em>暮らす。</em></>, <>Live with<br /><em>plants.</em></>)}</h1>
          <p className="hue-hero-jp">{t('暮らしに植物を添える、一鉢。', 'A plant in a pot, to share your everyday life.')}</p>
          <p className="hue-hero-description">{t(
            '植物を、陶器の鉢に仕立てて。届いたらそのまま暮らしに迎えられる一鉢で、植物のある毎日のお手伝いをします。',
            'Plants set in ceramic pots. Each one is ready to welcome into your home, as a small help for living with plants.',
          )}</p>
          <a className="hue-discover-link" href="#point-of-view">{t('HUEの考え方', 'Discover HUE')} <span>↓</span></a>
        </div>
        <div className="hue-hero-art" aria-hidden="true" data-hue-reveal="art">
          <div className="hue-art-orbit hue-art-orbit--one" />
          <div className="hue-art-orbit hue-art-orbit--two" />
          <div className="hue-art-disc hue-art-disc--amber" />
          <div className="hue-art-disc hue-art-disc--green" />
          <div className="hue-art-disc hue-art-disc--rose" />
          <div className="hue-art-leaf hue-art-leaf--one" />
          <div className="hue-art-leaf hue-art-leaf--two" />
          <div className="hue-art-mark">HUE</div>
          <span className="hue-art-caption">{t('植物 / 鉢 / 暮らし', 'PLANT / POT / LIFE')}</span>
        </div>
        <span className="hue-hero-side-note">{t('植物と暮らす — ei8ht plants', 'LIVING WITH PLANTS — EI8HT PLANTS')}</span>
      </section>

      {/* 植物と暮らすことへの HUE の考え方 */}
      <section id="point-of-view" className="hue-point-of-view">
        <div className="hue-section-label"><span>01</span><span>{t('植物と暮らす', 'OUR POINT OF VIEW')}</span></div>
        <div className="hue-point-grid">
          <h2 data-hue-reveal="rise">{t(<>一鉢の植物が、<br /><em>暮らしの景色になる。</em></>, <>One potted plant can become<br /><em>part of how you live.</em></>)}</h2>
          <div data-hue-reveal="rise">
            <p>{t(
              '窓辺に置いた一鉢を眺める。新しい葉に気づく。植物があると、いつもの部屋や時間が少し違って見えてきます。HUEは、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをします。',
              'A single plant by the window can change how a room feels. HUE sets plants in ceramic pots, to help you bring plants into your life.',
            )}</p>
            <p>{t(
              '植物と鉢をひとつの組み合わせとして、そのまま暮らしに取り込める状態でお届けします。自分らしい一鉢から、植物との日々が始まります。',
              'Plant and pot come together as one piece, ready to fit into your life as it arrives. Begin with one that feels like you.',
            )}</p>
          </div>
        </div>
      </section>

      {/* 写真とスクロール連動のパネルで色・形・暮らしを紹介する */}
      <section className="hue-color-study" aria-labelledby="hue-color-title">
        <div className="hue-section-label" data-hue-reveal="rise"><span>02</span><span>{t('植物のある暮らし', 'PLANTS / POTS / HOME')}</span></div>
        <h2 id="hue-color-title" data-hue-reveal="rise">{t('一鉢から、暮らしに植物を。', 'Start your life with plants, one pot at a time.')}</h2>
        <p className="hue-color-intro" data-hue-reveal="rise">{t('部屋に合う鉢を選ぶ。植物と過ごす日々を、自分らしく。', 'Choose a pot that suits your room. Live with plants in your own way.')}</p>
        <div className="hue-photo-grid" aria-label={t('HUE by ei8ht plants の植物写真', 'Plant photos from HUE by ei8ht plants')}>
          {/* 写真1枚ずつの切り抜き。編集モードでは hue-photo-shape--edit を付け、重ねる枠の位置の基準にする（index.css） */}
          {paletteImages.map((url, index) => (
            <div className={`hue-photo-shape${editMode ? ' hue-photo-shape--edit' : ''}`} key={index} data-hue-reveal="photo" style={{ '--photo-index': index } as React.CSSProperties}>
              {url && <img decoding="async" src={url} alt={t(`HUE by ei8ht plants の植物 ${index + 1}`, `HUE by ei8ht plants plant ${index + 1}`)} loading="lazy" />}
              {/* 編集モードのときだけ、写真の上に枠を重ねる（この並びの枠が本体） */}
              <PageImageSlotTarget slotKey={hueSlotKey(index)} empty={!url} className="page-edit-target--center" />
            </div>
          ))}
        </div>
        <section className="hue-story-scroll" aria-label={t('HUEの植物と暮らす3つの視点', 'Three ways to live with HUE plants')} ref={storyRef}>
          <div className="hue-story-pin">
            <div className="hue-story-track" ref={storyTrackRef}>
              {stories.map((story, index) => (
                <article className="hue-story-panel" key={story.label} data-hue-reveal="story">
                  <div className="hue-story-copy">
                    <p className="hue-story-kicker"><span>0{index + 1}</span> / {story.label}</p>
                    <h3>{story.title}</h3>
                    <p className="hue-story-body">{story.body}</p>
                  </div>
                  <figure className={`hue-story-visual hue-story-visual--${index + 1}${story.image ? '' : ' hue-story-visual--empty'}`}>
                    {story.image && <img decoding="async" src={story.image} alt={story.caption} loading="lazy" />}
                    <figcaption>{story.caption}</figcaption>
                    <span className="hue-story-visual-index">0{index + 1}</span>
                    {/* 編集モードのときだけ、同じ写真の2つ目の枠を重ねる */}
                    <PageImageSlotTarget slotKey={story.slotKey} empty={!story.image} secondary className="page-edit-target--center" />
                  </figure>
                </article>
              ))}
            </div>
            <div className="hue-story-footer" aria-hidden="true">
              <span className="hue-story-counter" ref={storyCounterRef}>01 / 03</span>
              <span className="hue-story-progress"><span ref={storyProgressRef} /></span>
              <span className="hue-story-cue">{t('スクロールして見る', 'SCROLL TO EXPLORE')} <span>→</span></span>
            </div>
          </div>
        </section>
      </section>

      {/* HUE の各編集ページへ案内するカード */}
      <section className="hue-reading" aria-labelledby="hue-reading-title">
        <div className="hue-section-label"><span>03</span><span>{t('HUEを知る', 'EXPLORE HUE')}</span></div>
        <div className="hue-reading-heading">
          <h2 id="hue-reading-title">{t(<>植物と暮らすヒントを、<br /><em>もう少し。</em></>, <>A little more about<br /><em>living with plants.</em></>)}</h2>
          <p>{t('HUEの考え方や、一鉢との出会い方。気になるテーマからご覧ください。', 'Explore HUE’s point of view, choosing a plant, and making room for it at home.')}</p>
        </div>
        <div className="hue-reading-grid">
          {readingLinks.map((item) => (
            <Link className="hue-reading-card" to={item.href} key={item.href}>
              <figure className="hue-reading-image">
                {item.image && <img decoding="async" src={item.image} alt="" loading="lazy" />}
                <span>{item.index}</span>
                {/* 編集モードのときだけ、同じ写真の2つ目の枠を重ねる（リンクの中なので span の枠） */}
                <PageImageSlotTarget slotKey={item.slotKey} empty={!item.image} secondary className="page-edit-target--center" />
              </figure>
              <p className="hue-story-kicker">{item.label}</p>
              <h3>{item.title}</h3>
              <span className="hue-reading-arrow" aria-hidden="true">↗</span>
            </Link>
          ))}
        </div>
      </section>

      <section className="hue-follow" data-hue-reveal="rise">
        <img loading="lazy" decoding="async" src={BRAND.hue.logo} alt="HUE by ei8ht plants" />
        <p className="hue-overline">{t('暮らしに、植物をひとつ。', 'A PLANT FOR YOUR DAYS')}</p>
        <h2>{t('植物と暮らす日々を。', 'Live with plants, every day.')}</h2>
        <p>{t('HUE の植物や日々の風景は Instagram でご覧いただけます。', 'Find HUE plants and everyday scenes on Instagram.')}</p>
        <a href={BRAND.hue.instagramUrl} target="_blank" rel="noreferrer">{BRAND.hue.instagramHandle} <span>↗</span></a>
      </section>
    </div>
  )
}
