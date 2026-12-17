import { useRef } from 'react'
import { Link } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { BRAND } from '../../../lib/brand/brands'
import { useHueImages } from './useHueImages'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { HUE_PAGE_SLOTS } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'
import { useHueCalmMotion, HUE_SCENES_FLOW_QUERY, HUE_SCENES_FLOW_CLASS } from './useHueCalmMotion'
import { HuePotIllustration } from './HueArt'
// HUE のページの見た目と穏やかな動き（クラス名は hue- で始まる。index.css の既存の .hue-* とは別の名前にしている）
import './hueMotion.css'

/**
 * 写真の番号（0 始まり）から、管理画面の枠のキーを返す（'hue-color-01' など）。
 * キーは管理画面「ページ画像の編集」と共通なので変えない。
 * @param index - 0 始まりの写真の番号
 * @returns 枠のキー
 */
const hueSlotKey = (index: number) => HUE_PAGE_SLOTS[index]?.key ?? `hue-color-${String(index + 1).padStart(2, '0')}`

/**
 * 値を 0〜1 の範囲に収める（スクロールの進み具合に使う）。
 * @param value - 収める値
 * @returns 0 以上 1 以下にした値
 */
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))

/** 固定ヘッダーの高さが CSS から読めないときに使う値（px。index.css の --brand-site-header-height の PC の値） */
const DEFAULT_HEADER_HEIGHT = 82

/**
 * CSS の長さの文字列（'82px' など）を数にする。'auto' や空文字など数にならないときは null を返す。
 * @param value - getComputedStyle で読んだ値
 * @returns px の数（読めなければ null）
 */
const readPx = (value: string): number | null => {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * HUE のトップページ。植物を陶器の鉢に仕立てた「一鉢」を主役に、暮らしに植物を添える提案を伝える。
 * 構成: 1. 最初の画面（窓辺の棚に置いた一鉢の絵） 2. HUE の考え方と、一鉢ができるまでの 3 段
 * 3. 棚に並べた 6 枚の写真と、窓辺・棚・テーブルの 3 つの場面（ふだんは縦に並べ、幅 900px 以上かつ高さ 640px 以上のときだけ
 *    画面に貼り付けて、縦のスクロールで横にゆっくり流す） 4. 読みものへの案内 5. Instagram への案内。
 * 装飾のアイコン（小さな線画・ピクトグラム）は使わない。絵は最初の画面の一鉢の絵だけで、写真の無い枠は釉薬のような面だけを見せる。
 * 動き（hueMotion.css・useHueCalmMotion）: 画面に入った要素がゆっくり浮かび上がる。最初の画面の鉢は輪郭が描かれてから植物が立ち上がり、
 * 窓の光がゆっくり移る。OS の「動きを減らす」設定・管理画面のプレビューの編集モード・IntersectionObserver の無い環境では、
 * 動きを止めて最初から全部見せる。編集モードでは 6 枚の写真の上に枠（PageImageSlotTarget）を重ねる。
 * 写真の並びの枠が本体で、同じ写真を使う場面・案内カードの枠は 2 つ目以降の枠にする。
 * @returns HUE ブランドトップの React 要素
 */
export default function Hue() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面から設定した 6 枚の写真（編集モードなら草稿。未登録は空文字）
  const paletteImages = useHueImages()
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // 動きのクラスと、スクロールの進み具合の CSS 変数を付けるルート要素
  const homeRef = useRef<HTMLDivElement>(null)
  // スクロールに合わせた視差の基準にする、最初の画面
  const heroRef = useRef<HTMLElement>(null)
  // 横に流れる場面の進み具合を測るセクション
  const scenesRef = useRef<HTMLElement>(null)
  // 場面を貼り付ける枠（固定表示の上端の位置と、実際の高さ・幅を測る）
  const scenePinRef = useRef<HTMLDivElement>(null)
  // 横に流れる場面の列（transform で横へ動かす）
  const sceneTrackRef = useRef<HTMLDivElement>(null)
  // 場面の進み具合を示す細い線
  const sceneProgressRef = useRef<HTMLSpanElement>(null)
  // 今見えている場面の番号（01 / 03 など）
  const sceneCounterRef = useRef<HTMLSpanElement>(null)

  useHueCalmMotion(homeRef, {
    editMode,
    /**
     * スクロールに合わせて、最初の画面の視差と、横に流れる場面の位置を更新する。
     * @param root - トップのルート要素
     * @returns なし
     */
    onScroll: (root) => {
      // 1. 最初の画面がどれだけ上へ流れたか（0〜1）を CSS 変数にし、鉢の絵と窓の光をわずかに動かす（hueMotion.css）
      const hero = heroRef.current
      if (hero) {
        // 画面上の最初の画面の位置と高さ
        const rect = hero.getBoundingClientRect()
        root.style.setProperty('--hue-calm-hero', clamp01(-rect.top / Math.max(1, rect.height)).toFixed(3))
      }
      // 2. 場面の列: 幅と高さが足りるときだけ、縦のスクロール量に合わせて横へ送る（足りないときは縦に並べる）
      const scenes = scenesRef.current
      const pin = scenePinRef.current
      const track = sceneTrackRef.current
      if (!scenes || !pin || !track) return
      // 横に流す条件を満たすか（matchMedia の無い環境では満たさないとして扱い、縦に並べる）
      const flow = typeof window.matchMedia === 'function' && window.matchMedia(HUE_SCENES_FLOW_QUERY).matches
      // 2-1. 条件に合わせてルートのクラスを付け外す（CSS はこのクラスのときだけ横並び・貼り付けにする）
      root.classList.toggle(HUE_SCENES_FLOW_CLASS, flow)
      if (!flow) {
        resetScenes()
        return
      }
      // 2-2. 貼り付きが始まる位置（固定ヘッダーの下端）と、貼り付けた枠の実際の高さ・幅を測る
      // 貼り付く枠の上端（CSS の top。読めなければヘッダーの高さの変数、それも無ければ 82px）
      const pinTop = readPx(getComputedStyle(pin).top) ?? readPx(getComputedStyle(root).getPropertyValue('--brand-site-header-height')) ?? DEFAULT_HEADER_HEIGHT
      // 貼り付けた枠の実際の高さ（100svh から計算した値。window.innerHeight で推定しない）
      const pinHeight = Math.max(1, pin.offsetHeight)
      // 横に送るのに割り当てる縦のスクロール距離（セクションの高さから、貼り付けた枠の高さを引いたぶん）
      const travel = Math.max(1, scenes.offsetHeight - pinHeight)
      // 2-3. 進み具合: セクションの上端がヘッダーの下端に来たとき 0、貼り付きが外れるとき 1
      const progress = clamp01((pinTop - scenes.getBoundingClientRect().top) / travel)
      // 列を横へ動かす最大の距離（列の幅から、貼り付けた枠の見える幅を引いたぶん）
      const maxX = Math.max(0, track.scrollWidth - (pin.clientWidth || window.innerWidth))
      // 2-4. 進み具合を、列の横位置・進み具合の線・場面の番号に反映する（列の動きは CSS の transition でなめらかにする）
      track.style.transform = `translate3d(${-maxX * progress}px, 0, 0)`
      if (sceneProgressRef.current) sceneProgressRef.current.style.transform = `scaleX(${progress})`
      if (sceneCounterRef.current) {
        // 進み具合に応じた場面の番号（1〜3）
        const index = Math.min(3, Math.round(progress * 2) + 1)
        sceneCounterRef.current.textContent = `${String(index).padStart(2, '0')} / 03`
      }
    },
    /**
     * 画面を離れるとき・動きを止めるときに、スクロールで付けた値を外す。
     * @param root - トップのルート要素
     * @returns なし
     */
    onReset: (root) => {
      // 1. 視差の値と、横に流すクラスを外す（動きを止めたときは縦に並べる）
      root.style.removeProperty('--hue-calm-hero')
      root.classList.remove(HUE_SCENES_FLOW_CLASS)
      // 2. 場面の列・進み具合の線・番号を最初の状態に戻す
      resetScenes()
    },
  })

  /**
   * 場面の列の横位置・進み具合の線・場面の番号を、最初の状態（横に送っていない状態）に戻す。
   * @returns なし
   */
  function resetScenes() {
    if (sceneTrackRef.current) sceneTrackRef.current.style.transform = ''
    if (sceneProgressRef.current) sceneProgressRef.current.style.transform = 'scaleX(0)'
    if (sceneCounterRef.current) sceneCounterRef.current.textContent = '01 / 03'
  }

  // 一鉢ができるまでの 3 段（植物を選ぶ → 陶器の鉢に仕立てる → 暮らしに届ける）。
  // 装飾のアイコン（線画）は付けず、小さなラベルと見出し・本文の文字だけで伝える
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
  const scenes = [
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

  return (
    // 編集モードでは最初の描画から hue-calm-still を付け、最初の画面の鉢の絵が一瞬でも動かないようにする
    <div className={`hue-home hue-calm${editMode ? ' hue-calm-still' : ''}`} ref={homeRef}>
      <PageMeta
        title="HUE by ei8ht plants"
        description={t('HUE は、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするラインです。', 'Plants set in ceramic pots, ready to bring into your everyday life. HUE by ei8ht plants.')}
        ogImage="/img/logo-hue.png"
      />

      {/* 最初の画面: 左に HUE のことば、右に窓辺の棚に置いた一鉢の絵（窓の光がゆっくり移る） */}
      <section className="hue-intro" aria-labelledby="hue-title" ref={heroRef}>
        {/* hue-hero-copy は画面の確認テスト（e2e の見出しの折り返し）が探すクラスなので残す */}
        <div className="hue-hero-copy hue-intro-copy" data-hue-calm="rise">
          <p className="hue-intro-overline">{t('暮らしに植物を添える', 'A PLANT FOR EVERYDAY LIFE')}</p>
          <h1 id="hue-title" className="hue-intro-title">{t(<>植物と、<br /><em>暮らす。</em></>, <>Live with<br /><em>plants.</em></>)}</h1>
          <p className="hue-intro-lead">{t('暮らしに植物を添える、一鉢。', 'A plant in a pot, to share your everyday life.')}</p>
          <p className="hue-intro-description">{t(
            '植物を、陶器の鉢に仕立てて。届いたらそのまま暮らしに迎えられる一鉢で、植物のある毎日のお手伝いをします。',
            'Plants set in ceramic pots. Each one is ready to welcome into your home, as a small help for living with plants.',
          )}</p>
          <a className="hue-intro-link" href="#point-of-view">{t('HUEの考え方', 'Discover HUE')} <span aria-hidden="true">↓</span></a>
        </div>
        <div className="hue-intro-art" aria-hidden="true">
          {/* 窓から差す光（壁に落ちる窓枠の形の明るさ）。ごくゆっくり左右に移る */}
          <div className="hue-window-light" />
          {/* 一鉢の絵（スクロールに合わせてわずかに上へ動く） */}
          <div className="hue-intro-pot">
            <HuePotIllustration />
          </div>
        </div>
      </section>

      {/* HUE の考え方と、一鉢ができるまでの 3 段 */}
      <section id="point-of-view" className="hue-thought" aria-labelledby="hue-thought-title">
        <p className="hue-quiet-label" data-hue-calm="rise">{t('植物と暮らす', 'OUR POINT OF VIEW')}</p>
        <div className="hue-thought-grid">
          <h2 id="hue-thought-title" data-hue-calm="rise">{t(<>一鉢の植物が、<br /><em>暮らしの景色になる。</em></>, <>One potted plant can become<br /><em>part of how you live.</em></>)}</h2>
          <div className="hue-thought-text" data-hue-calm="rise">
            <p>{t(
              '窓辺に置いた一鉢を眺める。新しい葉に気づく。植物があると、いつもの部屋や時間が少し違って見えてきます。HUEは、植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをします。',
              'Look at a plant by the window. Notice a new leaf. With a plant nearby, your usual room and time start to look a little different. HUE sets plants in ceramic pots, to help you bring plants into your life.',
            )}</p>
            <p>{t(
              '植物と鉢をひとつの組み合わせとして、そのまま暮らしに取り込める状態でお届けします。自分らしい一鉢から、植物との日々が始まります。',
              'Plant and pot come together as one piece, ready to fit into your life as it arrives. Begin with one that feels like you.',
            )}</p>
          </div>
        </div>
        <ol className="hue-craft" aria-label={t('一鉢ができるまで', 'How each potted plant comes together')}>
          {craftSteps.map((step, index) => (
            <li className="hue-craft-step" key={step.key} data-hue-calm="rise" style={{ '--hue-calm-order': index } as React.CSSProperties}>
              <p className="hue-craft-label">{step.label}</p>
              <h3>{step.title}</h3>
              <p className="hue-craft-body">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* 棚に並べた 6 枚の写真と、窓辺・棚・テーブルの 3 つの場面 */}
      <section className="hue-living" aria-labelledby="hue-living-title">
        <p className="hue-quiet-label" data-hue-calm="rise">{t('一鉢のある暮らし', 'PLANTS / POTS / HOME')}</p>
        <h2 id="hue-living-title" className="hue-living-title" data-hue-calm="rise">{t('一鉢から、暮らしに植物を。', 'Start your life with plants, one pot at a time.')}</h2>
        <p className="hue-living-intro" data-hue-calm="rise">{t(
          '植物と陶器の鉢を、ひとつの組み合わせに。棚に並べるように、暮らしに迎える一鉢を眺めてみてください。',
          'Plant and ceramic pot, brought together as one. Take a look, as if they were lined up on a shelf at home.',
        )}</p>
        {/* 写真の棚。hue-photo-grid・hue-photo-shape は画面の確認テスト（e2e の列数・形）と編集モードの枠の基準に使うので残す */}
        <div className="hue-photo-grid hue-shelf" aria-label={t('HUE by ei8ht plants の一鉢の写真', 'Photos of potted plants from HUE by ei8ht plants')}>
          {paletteImages.map((url, index) => (
            // 棚の 1 区画（写真・その下に落ちる影・棚の板）。ふわっと浮かんで影が落ちる動きはこの区画に付ける
            <div className="hue-shelf-item" key={index} data-hue-calm="lift" style={{ '--hue-calm-order': index } as React.CSSProperties}>
              {/* 写真の切り抜き。編集モードでは hue-photo-shape--edit を付け、重ねる枠の位置の基準にする（index.css） */}
              <div className={`hue-photo-shape hue-shelf-photo${editMode ? ' hue-photo-shape--edit' : ''}`} data-empty={url ? undefined : 'true'}>
                {/* 写真が無いときは何も置かず、枠の釉薬のような面（hueMotion.css の data-empty）だけを見せる */}
                {url && <img decoding="async" src={url} alt={t(`HUE by ei8ht plants の一鉢 ${index + 1}`, `A potted plant from HUE by ei8ht plants ${index + 1}`)} loading="lazy" />}
                {/* 編集モードのときだけ、写真の上に枠を重ねる（この並びの枠が本体） */}
                <PageImageSlotTarget slotKey={hueSlotKey(index)} empty={!url} className="page-edit-target--center" />
              </div>
              <span className="hue-shelf-shadow" aria-hidden="true" />
            </div>
          ))}
        </div>

        {/* 暮らしの 3 つの場面。ふだんは縦に並べ、幅と高さが足りるとき（HUE_SCENES_FLOW_QUERY）だけ、
            ルートに hue-scenes-flow を付けて画面に貼り付け、縦のスクロールに合わせて横へゆっくり流す */}
        <section className="hue-scenes" aria-label={t('窓辺・棚・テーブルの3つの場面', 'Three scenes: window, shelf, and table')} ref={scenesRef}>
          <div className="hue-scenes-pin" ref={scenePinRef}>
            <div className="hue-scenes-track" ref={sceneTrackRef}>
              {scenes.map((scene) => (
                <article className="hue-scene" key={scene.slotKey} data-hue-calm="scene">
                  <div className="hue-scene-copy">
                    <p className="hue-scene-label">{scene.label}</p>
                    <h3>{scene.title}</h3>
                    <p className="hue-scene-body">{scene.body}</p>
                  </div>
                  {/* 場面の写真: 窓のようなアーチの枠に入れ、下に台の線と影を置く */}
                  <figure className="hue-scene-visual">
                    <div className="hue-scene-frame" data-empty={scene.image ? undefined : 'true'}>
                      {/* 写真は直前の文（ラベル・見出し・本文）が説明しているので、読み上げを重ねない飾りとして alt を空にする。
                          同じ写真は上の写真の棚で説明付きで読み上げられる。写真が無いときは何も置かず、枠の面だけを見せる */}
                      {scene.image && <img decoding="async" src={scene.image} alt="" loading="lazy" />}
                      {/* 編集モードのときだけ、同じ写真の 2 つ目の枠を重ねる */}
                      <PageImageSlotTarget slotKey={scene.slotKey} empty={!scene.image} secondary className="page-edit-target--center" />
                    </div>
                    <span className="hue-scene-ledge" aria-hidden="true" />
                  </figure>
                </article>
              ))}
            </div>
            <div className="hue-scenes-footer" aria-hidden="true">
              <span className="hue-scenes-counter" ref={sceneCounterRef}>01 / 03</span>
              <span className="hue-scenes-progress"><span ref={sceneProgressRef} /></span>
              <span className="hue-scenes-cue">{t('スクロールして見る', 'SCROLL TO EXPLORE')} <span>→</span></span>
            </div>
          </div>
        </section>
      </section>

      {/* HUE の読みものページへの案内カード */}
      <section className="hue-guide" aria-labelledby="hue-guide-title">
        <p className="hue-quiet-label" data-hue-calm="rise">{t('HUEを知る', 'EXPLORE HUE')}</p>
        <div className="hue-guide-heading" data-hue-calm="rise">
          <h2 id="hue-guide-title">{t(<>植物と暮らすヒントを、<br /><em>もう少し。</em></>, <>A little more about<br /><em>living with plants.</em></>)}</h2>
          <p>{t('HUEの考え方や、一鉢との出会い方。気になるテーマからご覧ください。', 'Explore HUE’s point of view, choosing a plant, and making room for it at home.')}</p>
        </div>
        <div className="hue-guide-grid">
          {readingLinks.map((item, index) => (
            <Link className="hue-guide-card" to={item.href} key={item.href} data-hue-calm="lift" style={{ '--hue-calm-order': index } as React.CSSProperties}>
              {/* 鉢のような丸みのある写真の枠（写真が無いときは何も置かず、釉薬のような面だけを見せる） */}
              <span className="hue-guide-image" data-empty={item.image ? undefined : 'true'}>
                {item.image && <img decoding="async" src={item.image} alt="" loading="lazy" />}
                {/* 編集モードのときだけ、同じ写真の 2 つ目の枠を重ねる（リンクの中なので span の枠） */}
                <PageImageSlotTarget slotKey={item.slotKey} empty={!item.image} secondary className="page-edit-target--center" />
              </span>
              <p className="hue-guide-label">{item.label}</p>
              <h3 className="hue-guide-title">{item.title}</h3>
              <span className="hue-guide-arrow" aria-hidden="true">→</span>
            </Link>
          ))}
        </div>
      </section>

      {/* Instagram への案内 */}
      <section className="hue-closing" data-hue-calm="rise">
        <img loading="lazy" decoding="async" src={BRAND.hue.logo} alt="HUE by ei8ht plants" />
        <p className="hue-closing-overline">{t('暮らしに、植物をひとつ。', 'A PLANT FOR YOUR DAYS')}</p>
        <h2>{t('植物と暮らす日々を。', 'Live with plants, every day.')}</h2>
        <p>{t('HUE の植物や日々の風景は Instagram でご覧いただけます。', 'Find HUE plants and everyday scenes on Instagram.')}</p>
        <a href={BRAND.hue.instagramUrl} target="_blank" rel="noreferrer">{BRAND.hue.instagramHandle} <span aria-hidden="true">↗</span></a>
      </section>
    </div>
  )
}
