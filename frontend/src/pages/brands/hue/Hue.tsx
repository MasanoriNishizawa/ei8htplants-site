import { useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'
import { Link } from 'react-router-dom'
import { m, useMotionValueEvent, type MotionValue, useScroll, useSpring, useTransform } from 'motion/react'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { BRAND } from '../../../lib/brand/brands'
import { useHueImages } from './useHueImages'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { HUE_PAGE_SLOTS } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'
import { HUE_EASE, useHueStill, useScenesFlowQuery } from './hueMotionState'
import { HueMotionProvider, MaskPhoto, Reveal, RiseLines } from './hueReveal'
// HUE のページの見た目（クラス名は hue- で始まる。index.css の既存の .hue-* とは別の名前にしている）
import './hueMotion.css'

/**
 * 写真の番号（0 始まり）から、管理画面の枠のキーを返す（'hue-color-01' など）。
 * キーは管理画面「ページ画像の編集」と共通なので変えない。
 * @param index - 0 始まりの写真の番号
 * @returns 枠のキー
 */
const hueSlotKey = (index: number) => HUE_PAGE_SLOTS[index]?.key ?? `hue-color-${String(index + 1).padStart(2, '0')}`

/**
 * 並んだ要素を順に出すための、遅れの秒数を CSS 変数として渡すスタイルを作る（棚の段違いなど、CSS 側で使う番号）。
 * @param index - 並びの番号
 * @returns --hue-order を持つスタイル
 */
const orderStyle = (index: number) => ({ '--hue-order': index }) as CSSProperties

/** 場面 1 つぶんのデータ */
interface HueScene {
  /** 小さなラベル（窓辺など） */
  label: string
  /** 見出し（改行を含む） */
  title: ReactNode
  /** 本文 */
  body: string
  /** 写真の URL（未登録は空文字） */
  image: string
  /** 管理画面の枠のキー（2 つ目以降の枠にする） */
  slotKey: string
}

/**
 * 最初の画面の大きな写真。表示時に clip-path で窓のように開き、スクロールに合わせてごくゆっくり拡大しながら上へずれる。
 * 写真が未登録のときは、釉薬のような色面（CSS の data-empty）だけを同じように開く。
 * スクロールの測定は動かすときだけ行う（still のときは HeroPhotoStill を使う）。
 * @param props.heroRef - 最初の画面の要素（スクロールの進み具合の基準）
 * @param props.src - 写真の URL（空なら写真なし）
 * @param props.alt - 写真の代替テキスト
 * @returns 写真の窓を表す span
 */
function HeroPhotoMoving({ heroRef, src, alt }: { heroRef: RefObject<HTMLElement | null>; src: string; alt: string }) {
  // 最初の画面が上へ流れていく進み具合（0〜1）
  const { scrollYProgress } = useScroll({ target: heroRef, offset: ['start start', 'end start'] })
  // 進み具合をなめらかに追いかける値（急に動かさないためのバネ）
  const smooth = useSpring(scrollYProgress, { stiffness: 70, damping: 26, mass: 0.7 })
  // 写真の拡大率（1.06 → 1.2）と上へのずれ（0 → -8%）。拡大の余白がずれより常に大きいので、端が見えない
  const scale = useTransform(smooth, [0, 1], [1.06, 1.2])
  const y = useTransform(smooth, [0, 1], ['0%', '-8%'])
  return (
    <m.span
      className="hue-mask"
      initial={{ clipPath: 'inset(12% 14% 12% 14%)', opacity: 0 }}
      animate={{ clipPath: 'inset(0% 0% 0% 0%)', opacity: 1 }}
      transition={{ duration: 1.6, ease: HUE_EASE, delay: 0.15 }}
    >
      {src && <m.img className="hue-intro-img" decoding="async" src={src} alt={alt} loading="eager" style={{ scale, y }} />}
    </m.span>
  )
}

/**
 * 最初の画面の大きな写真の、動きを止めるとき（編集モード・動きを減らす設定）の表示。窓は最初から開いている。
 * @param props.src - 写真の URL（空なら写真なし）
 * @param props.alt - 写真の代替テキスト
 * @returns 写真の窓を表す span
 */
function HeroPhotoStill({ src, alt }: { src: string; alt: string }) {
  return (
    <span className="hue-mask">
      {src && <img className="hue-intro-img" decoding="async" src={src} alt={alt} loading="eager" />}
    </span>
  )
}

/**
 * 場面 1 つ（左に番号・ラベル・見出し・本文、右に写真）。縦に並べるときも横に流すときも同じ中身を使う。
 * 写真は直前の文（ラベル・見出し・本文）が説明しているので、読み上げを重ねない飾りとして alt を空にする。
 * @param props.scene - 場面のデータ
 * @param props.index - 場面の番号（0 始まり）
 * @param props.still - 動きを止めるか
 * @param props.flow - 横に流しているか（true のとき写真は列の進み具合に合わせて横へゆるくずれる）
 * @param props.shift - 横に流すときの、写真の横のずれ
 * @returns 場面の article
 */
function SceneItem({ scene, index, still, flow, shift }: { scene: HueScene; index: number; still: boolean; flow: boolean; shift?: MotionValue<string> }) {
  return (
    <article className="hue-scene">
      <Reveal still={still} className="hue-scene-copy">
        <p className="hue-scene-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</p>
        <p className="hue-scene-label">{scene.label}</p>
        <h3>{scene.title}</h3>
        <p className="hue-scene-body">{scene.body}</p>
      </Reveal>
      <figure className="hue-scene-visual">
        <div className="hue-scene-frame" data-empty={scene.image ? undefined : 'true'}>
          <MaskPhoto still={still} src={scene.image} alt="" drift={flow ? 0 : 0.06} shift={shift} />
          {/* 編集モードのときだけ、同じ写真の 2 つ目の枠を重ねる */}
          <PageImageSlotTarget slotKey={scene.slotKey} empty={!scene.image} secondary className="page-edit-target--center" />
        </div>
      </figure>
    </article>
  )
}

/**
 * 場面を横に流す版。縦のスクロールの量を、列の横の位置に置き換える（useScroll・useTransform）。
 * 区画の高さは画面 3 つぶん。そのあいだ枠を画面に貼り付け（sticky）、列を左へ送る。進み具合の線と番号も出す。
 * 幅 900px 以上かつ高さ 640px 以上で、動きを止めないときだけ使う。
 * @param props.scenes - 3 つの場面
 * @param props.ariaLabel - 区画の読み上げ名
 * @param props.cue - 「スクロールして見る」の案内文
 * @returns 場面の区画
 */
function ScenesFlow({ scenes, ariaLabel, cue }: { scenes: HueScene[]; ariaLabel: string; cue: string }) {
  // 区画の要素（スクロールの進み具合の基準。貼り付けている間 0 → 1 になる）
  const sectionRef = useRef<HTMLElement>(null)
  // 今見えている場面の番号（0 始まり。右下の「01 / 03」に使う）
  const [current, setCurrent] = useState(0)
  // 区画の進み具合（0〜1）
  const { scrollYProgress } = useScroll({ target: sectionRef, offset: ['start start', 'end end'] })
  // 進み具合をなめらかに追いかける値
  const smooth = useSpring(scrollYProgress, { stiffness: 90, damping: 30, mass: 0.5 })
  // 列の横位置（列の幅は 3 場面ぶん。2 場面ぶん = 列の 2/3 だけ左へ送る）
  const x = useTransform(smooth, [0, 1], ['0%', '-66.6667%'])
  // 写真の横のずれ（列が動くのと逆向きに少しずらして、奥行きを出す）
  const shift = useTransform(smooth, [0, 1], ['6%', '-6%'])
  // 進み具合の線の長さ
  const progressScale = useTransform(smooth, [0, 1], [0, 1])
  // 進み具合から、今の場面の番号を更新する
  useMotionValueEvent(scrollYProgress, 'change', (value) => setCurrent(Math.min(scenes.length - 1, Math.round(value * (scenes.length - 1)))))

  return (
    <section className="hue-scenes hue-scenes--flow" aria-label={ariaLabel} ref={sectionRef}>
      <div className="hue-scenes-pin">
        <m.div className="hue-scenes-track" style={{ x }}>
          {scenes.map((scene, index) => <SceneItem key={scene.slotKey} scene={scene} index={index} still={false} flow shift={shift} />)}
        </m.div>
        <div className="hue-scenes-footer" aria-hidden="true">
          <span className="hue-scenes-counter">{String(current + 1).padStart(2, '0')} / {String(scenes.length).padStart(2, '0')}</span>
          <span className="hue-scenes-progress"><m.span style={{ scaleX: progressScale }} /></span>
          <span className="hue-scenes-cue">{cue} <span>→</span></span>
        </div>
      </div>
    </section>
  )
}

/**
 * HUE のトップページ。陶器の鉢に仕立てた育てやすい植物（ビザールも含む）で、暮らしに植物を添える提案を、写真・文字・余白・罫線で伝える。
 * 構成: 1. 最初の画面（見出しが行ごとに現れ、大きな写真が窓のように開く） 2. HUE の考え方と、一鉢ができるまでの 3 段
 * 3. 6 枚の写真と、窓辺・棚・テーブルの 3 つの場面（幅 900px 以上かつ高さ 640px 以上のときは、画面に貼り付けて縦のスクロールで横へ流す）
 * 4. 読みものへの案内 5. Instagram への案内。
 * 絵・線画・アイコンは使わない。動きは Motion（LazyMotion・domAnimation）。OS の「動きを減らす」設定・管理画面のプレビューの編集モードでは、
 * 動きを止めて最初から全部見せる。編集モードでは 6 枚の写真の上に枠（PageImageSlotTarget）を重ねる。
 * 写真の並びの枠が本体で、同じ写真を使う最初の画面・場面・案内カードの枠は 2 つ目以降の枠にする。
 * @returns HUE ブランドトップの React 要素
 */
export default function Hue() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面から設定した 6 枚の写真（編集モードなら草稿。未登録は空文字）
  const paletteImages = useHueImages()
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // 動きを止めるか（編集モード・OS の「動きを減らす」設定・IntersectionObserver の無い環境）
  const still = useHueStill(editMode)
  // 場面を横に流せる画面か（幅 900px 以上かつ高さ 640px 以上）
  const flowQuery = useScenesFlowQuery()
  // 最初の画面の要素（写真の拡大・ずれの進み具合の基準）
  const heroRef = useRef<HTMLElement>(null)

  // 一鉢ができるまでの 3 段（植物を選ぶ → 陶器の鉢に仕立てる → 暮らしに届ける）
  const craftSteps: { key: string; label: string; title: string; body: string }[] = [
    {
      key: 'plant',
      label: t('植物', 'PLANT'),
      title: t('育てやすい植物を選ぶ', 'Choose plants that are easy to grow'),
      body: t('ビザールプランツも含め、暮らしに迎えやすい植物を選びます。', 'Including bizarre plants, we choose plants that are easy to welcome into everyday life.'),
    },
    {
      key: 'pot',
      label: t('鉢', 'POT'),
      title: t('陶器の鉢に仕立てる', 'Set it in a ceramic pot'),
      body: t('植物に合わせて陶器の鉢を選び、植え込んで一鉢に仕立てます。', 'We pair each plant with a ceramic pot and plant it, so the two become one piece.'),
    },
    {
      key: 'life',
      label: t('暮らし', 'LIFE'),
      title: t('そのまま暮らしに', 'Ready for your everyday life'),
      body: t('植物と鉢の組み合わせを、そのまま棚や窓辺、テーブルに迎えられる状態でお届けします。', 'Plant and pot arrive together, ready to place on a shelf, by a window, or on a table.'),
    },
  ]

  // 窓辺・棚・テーブルの 3 つの暮らしの場面（写真は 01・03・05 を使い、枠は 2 つ目以降の枠にする）
  const scenes: HueScene[] = [
    {
      label: t('窓辺', 'BY THE WINDOW'),
      title: t(<>窓辺に、<br />一鉢を。</>, <>A plant<br />by the window.</>),
      body: t(
        'いつもの窓辺に一鉢あるだけで、部屋の空気が少しやわらぎます。光の移ろいとともに、植物の見え方も変わっていきます。',
        'One potted plant by the usual window can soften a room. As the light shifts through the day, so does the way you see it.',
      ),
      image: paletteImages[0],
      slotKey: hueSlotKey(0),
    },
    {
      label: t('棚', 'ON A SHELF'),
      title: t(<>棚の上に、<br />小さな景色を。</>, <>A small scene<br />on a shelf.</>),
      body: t(
        '本や器と並べて、棚に一鉢。陶器の鉢のやわらかな質感が、身の回りのものと並んで暮らしの景色になります。',
        'Set one on a shelf beside books and tableware. The soft texture of the ceramic pot becomes part of the scene around you.',
      ),
      image: paletteImages[2],
      slotKey: hueSlotKey(2),
    },
    {
      label: t('テーブル', 'ON THE TABLE'),
      title: t(<>テーブルで、<br />育つ時間を眺める。</>, <>Watch it grow<br />on your table.</>),
      body: t(
        '食卓や机の上に置けば、新しい葉に気づく日が、暮らしの小さな楽しみになります。植物のペースで、ゆっくりと。',
        'On a dining table or desk, noticing a new leaf becomes a small pleasure of the day. At the plant’s own pace.',
      ),
      image: paletteImages[4],
      slotKey: hueSlotKey(4),
    },
  ]

  // 下に並べる、HUE の読みものページへの案内（写真は 02・04・06 を使い、枠は 2 つ目以降の枠にする）
  const readingLinks = [
    { href: '/about', label: t('HUEについて', 'ABOUT HUE'), title: t('植物と暮らす、HUEのこと。', 'A life with plants, in the HUE way.'), image: paletteImages[1], slotKey: hueSlotKey(1) },
    { href: '/choose', label: t('一鉢の選び方', 'CHOOSING A PLANT'), title: t('好き、から始める一鉢選び。', 'Start with what you love.'), image: paletteImages[3], slotKey: hueSlotKey(3) },
    { href: '/living', label: t('植物のある部屋', 'PLANTS AT HOME'), title: t('一鉢から、植物のある部屋に。', 'One plant, and a room with plants.'), image: paletteImages[5], slotKey: hueSlotKey(5) },
  ]

  // 場面の区画の読み上げ名と、横に流すときの案内文
  const scenesLabel = t('窓辺・棚・テーブルの3つの場面', 'Three scenes: window, shelf, and table')
  const scrollCue = t('スクロールして見る', 'SCROLL TO EXPLORE')
  // 場面を横に流すか（横に流せる画面で、動きを止めないとき）
  const flow = flowQuery && !still
  // 最初の画面の写真の代替テキスト
  const heroAlt = t('HUE by ei8ht plants の一鉢', 'A potted plant from HUE by ei8ht plants')

  return (
    <HueMotionProvider>
      {/* 編集モード・動きを減らす設定では hue-calm-still を付け、hover で位置が動く指定も止める */}
      <div className={`hue-home hue-calm${still ? ' hue-calm-still' : ''}`}>
        <PageMeta
          title="HUE by ei8ht plants"
          description={t('HUE は、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするラインです。', 'Plants set in ceramic pots, ready to bring into your everyday life. HUE by ei8ht plants.')}
          ogImage="/img/logo-hue.png"
        />

        {/* 最初の画面: 左にことば、右に大きな写真。見出しは行ごとに下から現れ、写真は窓のように開く */}
        <section className="hue-intro" aria-labelledby="hue-title" ref={heroRef}>
          {/* hue-hero-copy は画面の確認テスト（e2e の見出しの折り返し）が探すクラスなので残す */}
          <div className="hue-hero-copy hue-intro-copy">
            <Reveal still={still} delay={0.1}><p className="hue-intro-overline">{t('暮らしに植物を添える', 'A PLANT FOR EVERYDAY LIFE')}</p></Reveal>
            <h1 id="hue-title" className="hue-intro-title">
              <RiseLines still={still} lines={[t('植物と、', 'Live with'), t('暮らす。', 'plants.')]} emphasisIndex={1} delay={0.25} />
            </h1>
            <Reveal still={still} delay={0.9}>
              <p className="hue-intro-lead">{t('暮らしに植物を添える、一鉢。', 'A plant in a pot, to share your everyday life.')}</p>
              <p className="hue-intro-description">{t(
                '植物を、陶器の鉢に仕立てて。届いたらそのまま暮らしに迎えられる一鉢で、植物のある毎日のお手伝いをします。',
                'Plants set in ceramic pots. Each one is ready to welcome into your home, as a small help for living with plants.',
              )}</p>
              <a className="hue-intro-link" href="#point-of-view">{t('HUEの考え方', 'Discover HUE')} <span aria-hidden="true">↓</span></a>
            </Reveal>
          </div>
          <figure className="hue-intro-figure">
            {/* 大きな写真の枠（画面の確認テストの形は変えない。編集モードのときだけ、同じ写真の 2 つ目の枠を重ねる） */}
            <div className="hue-intro-photo" data-empty={paletteImages[0] ? undefined : 'true'}>
              {still ? <HeroPhotoStill src={paletteImages[0]} alt={heroAlt} /> : <HeroPhotoMoving heroRef={heroRef} src={paletteImages[0]} alt={heroAlt} />}
              <PageImageSlotTarget slotKey={hueSlotKey(0)} empty={!paletteImages[0]} secondary className="page-edit-target--center" />
            </div>
            <figcaption className="hue-intro-caption"><span>HUE by ei8ht plants</span><span>{t('植物 / 鉢 / 暮らし', 'PLANT / POT / LIFE')}</span></figcaption>
          </figure>
        </section>

        {/* HUE の考え方と、一鉢ができるまでの 3 段 */}
        <section id="point-of-view" className="hue-thought" aria-labelledby="hue-thought-title">
          <Reveal still={still}><p className="hue-quiet-label">{t('植物と暮らす', 'OUR POINT OF VIEW')}</p></Reveal>
          <div className="hue-thought-grid">
            <h2 id="hue-thought-title">
              <RiseLines still={still} inView lines={t(['一鉢の植物が、', '暮らしの景色になる。'], ['One potted plant can become', 'part of how you live.'])} emphasisIndex={1} />
            </h2>
            <Reveal still={still} className="hue-thought-text" delay={0.2}>
              <p>{t(
                '窓辺に置いた一鉢を眺める。新しい葉に気づく。植物があると、いつもの部屋や時間が少し違って見えてきます。HUEは、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをします。',
                'Look at a plant by the window. Notice a new leaf. With a plant nearby, your usual room and time start to look a little different. HUE sets plants in ceramic pots, to help you bring plants into your life.',
              )}</p>
              <p>{t(
                '植物と鉢をひとつの組み合わせとして、そのまま暮らしに取り込める状態でお届けします。自分らしい一鉢から、植物との日々が始まります。',
                'Plant and pot come together as one piece, ready to fit into your life as it arrives. Begin with one that feels like you.',
              )}</p>
            </Reveal>
          </div>
          <ol className="hue-craft" aria-label={t('一鉢ができるまで', 'How each potted plant comes together')}>
            {craftSteps.map((step, index) => (
              <li className="hue-craft-step" key={step.key}>
                {/* 上の罫線は、画面に入ると左から右へ引かれる */}
                {still
                  ? <span className="hue-craft-rule" aria-hidden="true" />
                  : <m.span className="hue-craft-rule" aria-hidden="true" initial={{ scaleX: 0 }} whileInView={{ scaleX: 1 }} viewport={{ once: true, amount: 0.8 }} transition={{ duration: 1.4, ease: HUE_EASE, delay: index * 0.15 }} />}
                <Reveal still={still} delay={0.15 + index * 0.15}>
                  <p className="hue-craft-number" aria-hidden="true">{String(index + 1).padStart(2, '0')}</p>
                  <p className="hue-craft-label">{step.label}</p>
                  <h3>{step.title}</h3>
                  <p className="hue-craft-body">{step.body}</p>
                </Reveal>
              </li>
            ))}
          </ol>
        </section>

        {/* 6 枚の写真の並び */}
        <section className="hue-living" aria-labelledby="hue-living-title">
          <Reveal still={still}><p className="hue-quiet-label">{t('一鉢のある暮らし', 'PLANTS / POTS / HOME')}</p></Reveal>
          <h2 id="hue-living-title" className="hue-living-title">
            <RiseLines still={still} inView lines={[t('一鉢から、暮らしに植物を。', 'Start your life with plants, one pot at a time.')]} />
          </h2>
          <Reveal still={still} delay={0.15}><p className="hue-living-intro">{t(
            '植物と陶器の鉢を、ひとつの組み合わせに。棚に並べるように、暮らしに迎える一鉢を眺めてみてください。',
            'Plant and ceramic pot, brought together as one. Take a look, as if they were lined up on a shelf at home.',
          )}</p></Reveal>
          {/* 写真の並び。hue-photo-grid・hue-photo-shape は画面の確認テスト（e2e の列数）と編集モードの枠の基準に使うので残す */}
          <div className="hue-photo-grid hue-shelf" aria-label={t('HUE by ei8ht plants の一鉢の写真', 'Photos of potted plants from HUE by ei8ht plants')}>
            {paletteImages.map((url, index) => (
              <Reveal still={still} className="hue-shelf-item" key={index} delay={(index % 3) * 0.12} rise={36} style={orderStyle(index)}>
                {/* 写真の窓。編集モードでは hue-photo-shape--edit を付け、重ねる枠の位置の基準にする（index.css） */}
                <div className={`hue-photo-shape hue-shelf-photo${editMode ? ' hue-photo-shape--edit' : ''}`} data-empty={url ? undefined : 'true'}>
                  <MaskPhoto still={still} src={url} alt={t(`HUE by ei8ht plants の一鉢 ${index + 1}`, `A potted plant from HUE by ei8ht plants ${index + 1}`)} delay={(index % 3) * 0.12} />
                  {/* 編集モードのときだけ、写真の上に枠を重ねる（この並びの枠が本体） */}
                  <PageImageSlotTarget slotKey={hueSlotKey(index)} empty={!url} className="page-edit-target--center" />
                </div>
                <span className="hue-shelf-index" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
              </Reveal>
            ))}
          </div>
        </section>

        {/* 暮らしの 3 つの場面。横に流せる画面では、画面に貼り付けて縦のスクロールに合わせて横へ流し、そうでなければ縦に並べる */}
        {flow ? (
          <ScenesFlow scenes={scenes} ariaLabel={scenesLabel} cue={scrollCue} />
        ) : (
          <section className="hue-scenes" aria-label={scenesLabel}>
            {scenes.map((scene, index) => <SceneItem key={scene.slotKey} scene={scene} index={index} still={still} flow={false} />)}
          </section>
        )}

        {/* HUE の読みものページへの案内カード */}
        <section className="hue-guide" aria-labelledby="hue-guide-title">
          <Reveal still={still}><p className="hue-quiet-label">{t('HUEを知る', 'EXPLORE HUE')}</p></Reveal>
          <div className="hue-guide-heading">
            <h2 id="hue-guide-title">
              <RiseLines still={still} inView lines={t(['植物と暮らすヒントを、', 'もう少し。'], ['A little more about', 'living with plants.'])} emphasisIndex={1} />
            </h2>
            <Reveal still={still} delay={0.2}><p>{t('HUEの考え方や、一鉢との出会い方。気になるテーマからご覧ください。', 'Explore HUE’s point of view, choosing a plant, and making room for it at home.')}</p></Reveal>
          </div>
          <div className="hue-guide-grid">
            {readingLinks.map((item, index) => (
              <Reveal still={still} className="hue-guide-cell" key={item.href} delay={index * 0.14} rise={40}>
                <Link className="hue-guide-card" to={item.href}>
                  {/* 写真の枠（写真が無いときは釉薬のような面だけを見せる） */}
                  <span className="hue-guide-image" data-empty={item.image ? undefined : 'true'}>
                    <MaskPhoto still={still} src={item.image} alt="" delay={index * 0.14} />
                    {/* 編集モードのときだけ、同じ写真の 2 つ目の枠を重ねる（リンクの中なので span の枠） */}
                    <PageImageSlotTarget slotKey={item.slotKey} empty={!item.image} secondary className="page-edit-target--center" />
                  </span>
                  <p className="hue-guide-label">{item.label}</p>
                  <h3 className="hue-guide-title">{item.title}</h3>
                  <span className="hue-guide-arrow" aria-hidden="true">→</span>
                </Link>
              </Reveal>
            ))}
          </div>
        </section>

        {/* Instagram への案内 */}
        <section className="hue-closing">
          <Reveal still={still}>
            <img loading="lazy" decoding="async" src={BRAND.hue.logo} alt="HUE by ei8ht plants" />
            <p className="hue-closing-overline">{t('暮らしに、植物をひとつ。', 'A PLANT FOR YOUR DAYS')}</p>
            <h2>{t('植物と暮らす日々を。', 'Live with plants, every day.')}</h2>
            <p>{t('HUE の植物や日々の風景は Instagram でご覧いただけます。', 'Find HUE plants and everyday scenes on Instagram.')}</p>
            <a href={BRAND.hue.instagramUrl} target="_blank" rel="noreferrer">{BRAND.hue.instagramHandle} <span aria-hidden="true">↗</span></a>
          </Reveal>
        </section>
      </div>
    </HueMotionProvider>
  )
}
