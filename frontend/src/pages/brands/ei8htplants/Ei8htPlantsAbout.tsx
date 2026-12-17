import { Link } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { BRAND, TEXT_LOGO } from '../../../lib/brand/brands'
import { usePageImageAssets } from '../../../lib/pageImages/usePageImageAssets'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { EI8HT_ABOUT_HERO_SLOT } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'
import { useE8pParallax } from './useE8pParallax'
// ei8ht plants のブランドページ専用の見せ方と動き（e8p- のクラス）
import './ei8htPlantsMotion.css'

/**
 *  ei8ht plantsのブランド背景を紹介するページ。
 *  メインの写真（ei8ht-about-hero）と文字ロゴ（トップページと共通の ei8ht-wordmark）は、
 *  管理画面「ページ画像の編集」で保存した URL → プロジェクト内の画像（localSrc）の順で出す。
 *  管理画面のプレビュー（編集モード）では、2つの画像に枠（PageImageSlotTarget）を重ね、草稿の URL を出す。
 *
 *  見せ方と動き（ei8htPlantsMotion.css）: 見出し・本文は順に控えめに現れ、写真は上から静かにほどけて内側に細い枠の線が引かれる。
 *  考え方の 2 列のあいだには縦の細い罫線（スマートフォンでは横の罫線）が引かれ、写真はスクロールに合わせて微かに上下する。
 *  動きを減らす設定・見張りが動いていない画面では、最初から全部見える。
 * @returns ei8ht plants のブランド紹介ページの React 要素。
 */
export default function Ei8htPlantsAbout() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面で保存した画像 URL（編集モードなら草稿）から、枠ごとの表示画像を返す関数（prefix=ei8ht- の一括取得）
  const { resolve } = usePageImageAssets('ei8htplants')
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // メインの写真の枠に付ける視差（編集モードでは写真の見え方をそのまま確かめられるよう動かさない）
  const heroRef = useE8pParallax<HTMLDivElement>(!editMode)
  // メインの写真と文字ロゴの URL（保存した URL → localSrc の順）
  const heroSrc = resolve(EI8HT_ABOUT_HERO_SLOT.key) ?? EI8HT_ABOUT_HERO_SLOT.localSrc ?? ''
  const wordmarkSrc = resolve('ei8ht-wordmark') ?? TEXT_LOGO
  // 文字ロゴの画像（編集モードでは、枠を重ねられるよう包む要素の中に入れる）
  const wordmark = <img className="e8p-rise e8p-d3" src={wordmarkSrc} alt={BRAND.ei8htPlants.name} />

  return (
    <div className="ep-editorial-page ep-about-page e8p-page">
      <PageMeta
        title="Our Story"
        description={t('個性的な植物を選び、一株ごとの魅力を届けるei8ht plantsの考え方をご紹介します。', 'Meet ei8ht plants and how we choose and share distinctive plants.')}
      />
      {/* ブランドの背景を伝える導入と写真 */}
      <section className="ep-editorial-hero ep-about-hero">
        {/* 見出し・本文・リンクを、この順に少しずつ遅らせて表示する */}
        <div className="ep-editorial-hero-copy e8p-stage" data-reveal>
          <h1 className="e8p-title">{t(<>植物の個性を、<br /><em>そのままに。</em></>, <>Let every plant<br /><em>be itself.</em></>)}</h1>
          <p className="ep-editorial-lead e8p-rise e8p-d2">{t('珍しさだけではなく、その株が持つかたちや時間に目を向ける。ei8ht plantsは、植物と人のあいだに長く続く関係をつくります。', 'We look beyond rarity to the form and time held in each plant. ei8ht plants makes room for lasting relationships between people and plants.')}</p>
          <Link className="ep-editorial-link e8p-rise e8p-d3" to="/ei8htplants/plants">{t('植物のラインを見る', 'Explore the plants')} <span aria-hidden="true">→</span></Link>
        </div>
        {/* 写真の枠: 上から静かにほどけ、内側に細い枠の線が引かれる（e8p-unveil・e8p-framed）。スクロールで写真が微かに上下する */}
        <div className="ep-about-image e8p-unveil e8p-framed" ref={heroRef} data-reveal>
          <img src={heroSrc} alt={t('手の形をしたオブジェに載る植物', 'A plant resting on a hand-shaped object')} />
          {/* 編集モードのときだけ、写真の上に枠を重ねる（ふつうの公開ページでは何も出さない） */}
          <PageImageSlotTarget slotKey={EI8HT_ABOUT_HERO_SLOT.key} />
        </div>
      </section>

      {/* 植物を選び、育て、届けるときに大切にする考え方 */}
      <section className="ep-about-principles">
        <div className="ep-about-principles-grid e8p-stage" data-reveal>
          <h2 className="e8p-title">{t(<>育てる。<br />選ぶ。<br /><em>ともに暮らす。</em></>, <>Grow.<br />Choose.<br /><em>Live together.</em></>)}</h2>
          {/* 右の列: 左に 2 列を分ける細い罫線を引く（e8p-divided） */}
          <div className="e8p-divided">
            <p className="e8p-rise e8p-d1">{t('植物の姿は、一株ごとに違います。葉の重なり、幹の曲線、そこに宿る時間。その個性を見つけ、育てる人へつなぐことを大切にしています。', 'Every plant has its own character: the way leaves overlap, the curve of a trunk, the time held in its form. We find those qualities and connect each plant with the person who will grow with it.')}</p>
            <p className="e8p-rise e8p-d2">{t('育て方に迷ったときも、植物との日々を楽しめるように。選ぶところから、その後のケアまでサポートします。', 'When questions come up, we are here to help make everyday plant care rewarding, from choosing a plant to caring for it over time.')}</p>
            {/* 文字ロゴ。編集モードでは包む要素に枠を重ねる（トップページと同じ枠） */}
            {editMode ? (
              <span className="page-edit-frame">
                {wordmark}
                <PageImageSlotTarget slotKey="ei8ht-wordmark" />
              </span>
            ) : wordmark}
          </div>
        </div>
      </section>
      {/* 植物のページへの案内（番号や英語の小さなラベルは付けない） */}
      <section className="ep-editorial-endcap e8p-stage" data-reveal>
        {/* 見出しの上の細い罫線（文字の無い飾り。中央から左右へ引かれる） */}
        <span className="e8p-rule e8p-rule--center" aria-hidden="true" />
        <h2 className="e8p-title e8p-d1">{t('植物との出会いへ。', 'Meet the plants.')}</h2>
        <Link className="e8p-rise e8p-d2" to="/ei8htplants/plants">{t('植物のラインを見る', 'Explore the plants')} <span aria-hidden="true">→</span></Link>
      </section>
    </div>
  )
}
