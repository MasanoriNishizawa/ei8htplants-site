import { Link } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { BRAND } from '../../../lib/brand/brands'
import { useHueImages } from './useHueImages'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { HUE_PAGE_SLOTS } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'
import { useHueStill } from './hueMotionState'
import { HueMotionProvider, MaskPhoto, Reveal, RiseLines } from './hueReveal'
// HUE のページの見た目（クラス名は hue- で始まる。index.css の既存の .hue-* とは別の名前にしている）
import './hueMotion.css'

/** HUE の編集ページ種別。ブランド紹介・一鉢の選び方・植物のある部屋を識別する */
type HueEditorialPageKind = 'about' | 'choose' | 'living'

/**
 * HUE のブランド編集ページに表示する日英コピー・読みもの項目。
 * `about`・`choose`・`living` のページ種別とキーをそろえ、各項目の画像番号は管理画面の6枚画像に対応する。
 */
const PAGE_COPY = {
  about: {
    title: ['HUEについて', 'ABOUT HUE'],
    headline: ['植物と暮らす、\nHUEのこと。', 'A life with plants,\nin the HUE way.'],
    intro: [
      '植物を、部屋に置くものとしてだけでなく、日々を一緒に過ごす存在として。HUEは、植物を陶器の鉢に仕立て、暮らしに植物を添えるお手伝いをします。',
      'More than an object in a room, a plant is something we share our days with. HUE sets plants in ceramic pots, to help you bring plants into your life.',
    ],
    sectionTitle: ['HUEが大切にしていること', 'WHAT MATTERS TO HUE'],
    entries: [
      { label: ['植物', 'PLANTS'], title: ['暮らしに添える植物を選ぶ', 'Choose plants for everyday life'], body: ['ビザールプランツも含め、育てやすく、毎日の暮らしに添えやすい植物を選びます。', 'Including bizarre plants, we choose plants that are easy to grow and easy to live with every day.'], image: 0 },
      { label: ['鉢', 'POT'], title: ['陶器の鉢に仕立てる', 'Set it in a ceramic pot'], body: ['植物に合わせて陶器の鉢を選び、植え込んで一鉢に仕立てます。植物と鉢の組み合わせを楽しめます。', 'We pair each plant with a ceramic pot and plant it, so plant and pot come together as one piece.'], image: 2 },
      { label: ['暮らし', 'LIFE'], title: ['そのまま暮らしに迎える', 'Welcome it as it is'], body: ['届いたらそのまま、いつもの暮らしに取り込める状態の一鉢です。家具や部屋との相性も、ゆっくり楽しめます。', 'Each piece is ready to fit into your life as it arrives. Enjoy how it sits with your furniture and room.'], image: 4 },
    ],
  },
  choose: {
    title: ['一鉢の選び方', 'CHOOSING A PLANT'],
    headline: ['好き、から始める\n一鉢選び。', 'Start with what\nyou love.'],
    intro: [
      '名前や育て方を調べる前に、まずは心に留まった一鉢を見つける。植物と鉢の組み合わせを眺めて、好きなものから選べます。',
      'Before looking up names or care, notice the one that caught your eye. Look at plant and pot together, and choose from what you like.',
    ],
    sectionTitle: ['選ぶときの3つの視点', 'THREE WAYS TO LOOK'],
    entries: [
      { label: ['植物', 'PLANT'], title: ['気になる植物を見つける', 'Find a plant you like'], body: ['暮らしに迎えやすい植物の中から、心に留まったものを。ビザールプランツのような個性のある植物も、一鉢の楽しみのひとつです。', 'Among plants that are easy to welcome into daily life, start with one that caught your eye. Distinctive ones, like bizarre plants, are part of the fun too.'], image: 0 },
      { label: ['鉢', 'POT'], title: ['鉢との組み合わせで選ぶ', 'Choose by the pairing'], body: ['植物と陶器の鉢を一緒に眺めて、鉢の質感や佇まいとの組み合わせから、惹かれる一鉢を探します。', 'Look at the plant and the ceramic pot together, and find the pairing of plant and pot texture that draws you in.'], image: 2 },
      { label: ['飾る場所', 'YOUR SPACE'], title: ['置きたい場所を思い浮かべる', 'Picture its place'], body: ['窓辺や棚の上など、迎えたい場所を思い浮かべると、大きさや鉢のイメージも見えてきます。', 'Picture a windowsill, a shelf, or another place you have in mind. It can help you imagine scale and pot style.'], image: 4 },
    ],
  },
  living: {
    title: ['植物のある部屋', 'PLANTS AT HOME'],
    headline: ['一鉢から、\n部屋の景色を。', 'Let one plant\nshape a room.'],
    intro: [
      '陶器の鉢に仕立てた一鉢を迎えると、目に入る景色や部屋で過ごす時間が少し変わります。飾り方に決まりはありません。好きなものと並べながら、自分の居場所をつくっていきます。',
      'A plant set in a ceramic pot can change the view you notice and the way you spend time in a room. There is no single way to style it. Let your own place take shape around what you love.',
    ],
    sectionTitle: ['部屋になじませるヒント', 'A FEW IDEAS FOR YOUR SPACE'],
    entries: [
      { label: ['光', 'LIGHT'], title: ['光の入る場所を眺める', 'Notice where light falls'], body: ['朝と夕方で変わる光の位置を眺めてみる。植物の姿が一日の中で違って見える場所を探します。', 'Watch how light moves through the room. Find a place where the plant’s presence changes through the day.'], image: 1 },
      { label: ['高さ', 'HEIGHT'], title: ['目線に変化をつくる', 'Change the view'], body: ['床や棚、テーブルの上。置く高さが変わると、植物の見え方や部屋の印象も変わります。', 'Floor, shelf, or tabletop: changing the height shifts how you see the plant and the room around it.'], image: 3 },
      { label: ['組み合わせ', 'TOGETHER'], title: ['鉢や家具と並べてみる', 'Bring pieces together'], body: ['陶器の鉢の質感を、家具や身の回りのものと合わせてみる。植物と鉢の組み合わせが、部屋に自然となじむ場所を見つけます。', 'Set the texture of the ceramic pot beside your furniture and the things around you. Find a place where the pairing of plant and pot feels at home.'], image: 5 },
    ],
  },
} as const

// 各編集ページの末尾に表示する次に読むページのリンク
const NEXT_PAGE: Record<HueEditorialPageKind, { href: string; ja: string; en: string }> = {
  about: { href: '/choose', ja: '一鉢の選び方', en: 'Choosing a plant' },
  choose: { href: '/living', ja: '植物のある部屋', en: 'Plants at home' },
  living: { href: '/about', ja: 'HUEについて', en: 'About HUE' },
}

/** ページの見出しの横に出す写真の番号（0 始まり。about: 02・choose: 03・living: 04 の写真） */
const HERO_IMAGE_INDEX: Record<HueEditorialPageKind, number> = { about: 1, choose: 2, living: 3 }

/**
 * 写真の番号（0 始まり）から、管理画面の枠のキーを返す（'hue-color-01' など）。
 * キーは管理画面「ページ画像の編集」と共通なので変えない。
 * @param index - 0 始まりの写真の番号
 * @returns 枠のキー
 */
const hueSlotKey = (index: number) => HUE_PAGE_SLOTS[index]?.key ?? `hue-color-${String(index + 1).padStart(2, '0')}`

/**
 * 指定された HUE の読みものページ（HUEについて・一鉢の選び方・植物のある部屋）を表示する。
 * 構成: 1. 見出し（行ごとに下から現れる）・紹介文と、窓のように開いて現れる写真 2. 3 つの話（写真と文）
 * 3. トップと次のページへの移動 4. Instagram への案内。
 * 絵・線画・アイコンは使わない。写真の無い枠は釉薬のような面の色と質感だけを見せる。
 * 動き（Motion。hueReveal.tsx）: 画面に入った要素がゆっくり浮かび上がり、写真は clip-path の窓が開いてゆるい視差が付く。
 * OS の「動きを減らす」設定・管理画面のプレビューの編集モード・IntersectionObserver の無い環境では、動きを止めて最初から全部見せる。
 * 編集モードでは写真の上に枠（PageImageSlotTarget）を重ねる。見出しの写真と同じ写真を話でも使うとき（choose の 03・living の 04）は、
 * 話の枠を 2 つ目以降の枠にする。
 * @param props.page - 表示するページの種別
 * @returns `page` で指定された HUE の読みものページの React 要素
 */
export default function HueEditorialPage({ page }: { page: HueEditorialPageKind }) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面で設定した HUE の 6 枚の写真（未登録は空文字）
  const images = useHueImages()
  // 現在のページ種別に対応する見出し・紹介文・話のデータ
  const content = PAGE_COPY[page]
  // 現在のページから次に読むページ
  const next = NEXT_PAGE[page]
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // 見出しの横の写真の番号と URL
  const heroIndex = HERO_IMAGE_INDEX[page]
  const heroImage = images[heroIndex]

  // 動きを止めるか（編集モード・OS の「動きを減らす」設定・IntersectionObserver の無い環境）
  const still = useHueStill(editMode)

  return (
    // 動きを止めるときは hue-calm-still を付け、hover で位置が動く指定も止める
    <HueMotionProvider>
    <div key={page} className={`hue-editorial-page hue-calm hue-page${still ? ' hue-calm-still' : ''}`}>
      <PageMeta
        title={`${t(content.title[0], content.title[1])} | HUE by ei8ht plants`}
        description={t(content.intro[0], content.intro[1])}
        ogImage="/img/logo-hue.png"
      />
      {/* ページの見出し・紹介文と、窓のようなアーチの枠に入れた写真 */}
      <header className="hue-page-hero">
        <div className="hue-page-copy">
          <Reveal still={still} delay={0.1}><p className="hue-page-overline">HUE by ei8ht plants</p></Reveal>
          {/* 見出しは行ごとに下から現れる（2 行目は土の色の強調） */}
          <h1 className="hue-page-title"><RiseLines still={still} lines={t(content.headline[0], content.headline[1]).split('\n')} emphasisIndex={1} delay={0.2} /></h1>
          <Reveal still={still} delay={0.7}>
            <p className="hue-page-intro">{t(content.intro[0], content.intro[1])}</p>
            <a className="hue-page-link" href="#hue-subpage-content">{t('ページを読む', 'EXPLORE')} <span aria-hidden="true">↓</span></a>
          </Reveal>
        </div>
        <figure className="hue-page-figure">
          <div className="hue-page-frame" data-empty={heroImage ? undefined : 'true'}>
            {/* 写真は窓のように開いて現れる。写真が無いときは釉薬のような面（hueMotion.css の data-empty）だけを見せる */}
            <MaskPhoto still={still} src={heroImage} alt={t('HUE by ei8ht plants の一鉢', 'A potted plant from HUE by ei8ht plants')} lazy={false} delay={0.15} />
            {/* 編集モードのときだけ、写真の上に枠を重ねる（ふつうの公開ページでは何も出さない） */}
            <PageImageSlotTarget slotKey={hueSlotKey(heroIndex)} empty={!heroImage} className="page-edit-target--center" />
          </div>
          <figcaption>{t('植物 / 鉢 / 暮らし', 'PLANT / POT / LIFE')}</figcaption>
        </figure>
      </header>

      {/* ページ種別ごとの 3 つの話 */}
      <section className="hue-page-notes" id="hue-subpage-content" aria-labelledby="hue-page-notes-title">
        <Reveal still={still}><p className="hue-quiet-label" id="hue-page-notes-title">{t(content.sectionTitle[0], content.sectionTitle[1])}</p></Reveal>
        <div className="hue-page-note-list">
          {content.entries.map((entry, entryIndex) => (
            <article className="hue-page-note" key={entry.label[0]}>
              <figure className="hue-page-note-image">
                <span className="hue-page-note-frame" data-empty={images[entry.image] ? undefined : 'true'}>
                  {/* 写真は直後の見出し・本文が説明しているので、見出しと同じ文を読み上げないよう飾りとして alt を空にする。
                      写真が無いときは釉薬のような面だけを見せる */}
                  <MaskPhoto still={still} src={images[entry.image]} alt="" />
                  {/* 編集モードのときだけ、写真の上に枠を重ねる。見出しの写真と同じなら 2 つ目以降の枠にする */}
                  <PageImageSlotTarget slotKey={hueSlotKey(entry.image)} empty={!images[entry.image]} secondary={entry.image === heroIndex} className="page-edit-target--center" />
                </span>
              </figure>
              <Reveal still={still} className="hue-page-note-copy" delay={0.1}>
                <p className="hue-page-note-label"><span aria-hidden="true">{String(entryIndex + 1).padStart(2, '0')}</span>{t(entry.label[0], entry.label[1])}</p>
                <h2>{t(entry.title[0], entry.title[1])}</h2>
                <p>{t(entry.body[0], entry.body[1])}</p>
              </Reveal>
            </article>
          ))}
        </div>
      </section>

      {/* HUE トップと次の読みものページへの移動 */}
      <nav className="hue-page-next" aria-label={t('次のページ', 'Next page')}>
        <Link to="/">{t('HUE トップへ戻る', 'BACK TO HUE HOME')} <span aria-hidden="true">↗</span></Link>
        <Link to={next.href}><small>{t('次に読む', 'NEXT')}</small>{t(next.ja, next.en)} <span aria-hidden="true">→</span></Link>
      </nav>
      {/* Instagram への案内 */}
      <section className="hue-page-follow">
        <img loading="lazy" decoding="async" src={BRAND.hue.logo} alt="HUE by ei8ht plants" />
        <p>{t('植物と暮らす日々の風景を、Instagramで。', 'Find HUE plants and everyday scenes on Instagram.')}</p>
        <a href={BRAND.hue.instagramUrl} target="_blank" rel="noreferrer">{BRAND.hue.instagramHandle} <span aria-hidden="true">↗</span></a>
      </section>
    </div>
    </HueMotionProvider>
  )
}
