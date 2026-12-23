import { useEffect, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { EI8HT_PLANT_LINES } from '../../../lib/brand/ei8htPlantLines'
import { usePageImageAssets } from '../../../lib/pageImages/usePageImageAssets'
import { usePageImageEditMode } from '../../../lib/pageImages/pageImageEdit'
import { EI8HT_PLANT_SLOTS } from '../../../lib/pageImages/pageImageSlots'
import PageImageSlotTarget from '../../../components/PageImageSlotTarget'
// ei8ht plants のブランドページ専用の見せ方と動き（e8p- のクラス）
import './ei8htPlantsMotion.css'

/**
 * ei8ht plantsが扱う植物のラインを案内するページ。
 * 植物の種類は一覧（lib/brand/ei8htPlantLines.ts）から出す。
 * #plant-01 などの付いた URL で開いたときは、その種類の説明までスクロールする。
 *
 * 種類ごとの写真は、管理画面「ページ画像の編集」で保存した URL（ei8ht-plant-01〜04。localSrc は無し）で出す。
 * 写真がある種類は「写真と文章の 2 列」（偶数番目は左右を入れ替え、スマホは縦に並べる）、無い種類は文章だけにする。
 * お客様の画面では、写真が無い種類の枠は出さない。管理画面のプレビュー（編集モード）では、
 * 写真を入れる場所が分かるよう、飾りのない平らな枠と編集の枠（PageImageSlotTarget）を出す。
 *
 * 見せ方と動き（ei8htPlantsMotion.css）: 説明は見出しと本文が順に現れる（罫線は各種類の下の 1 本だけ）。
 * 画面に入ると、ラベルの罫線・見出し・説明が順に現れる。
 * 動きを減らす設定・見張りが動いていない画面では、最初から全部見える。
 * @returns ei8ht plants の植物ライン紹介ページの React 要素。
 */
export default function Ei8htPlantsPlants() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 管理画面で保存した画像 URL（編集モードなら草稿）から、枠ごとの表示画像を返す関数（prefix=ei8ht- の一括取得）
  const { resolve } = usePageImageAssets('ei8htplants')
  // 管理画面のプレビュー（編集モード）か
  const editMode = usePageImageEditMode()
  // URL のハッシュ（#plant-01 など。外から直接開いたとき）
  const { hash } = useLocation()

  // ハッシュの付いた URL で開いたら、その種類の説明までスクロールする
  // （App.tsx の ScrollToTop がページの先頭へ戻したあとに動くよう、描画のあとに行う）
  useEffect(() => {
    // 1. ハッシュが無ければ何もしない
    if (!hash) return
    // 2. ハッシュと同じ id の要素を探し、あればそこまでスクロールする（無い id は無視する）
    const target = document.getElementById(decodeURIComponent(hash.slice(1)))
    target?.scrollIntoView({ block: 'start' })
  }, [hash])

  return (
    <div className="ep-editorial-page ep-plants-page e8p-page">
      <PageMeta
        title="Plants"
        description={t('アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。', 'The agaves, caudex, shrubs and succulents of ei8ht plants.')}
      />
      {/* 植物ラインを紹介するページの導入 */}
      {/* 見出し・本文を、この順に少しずつ遅らせて表示する */}
      <section className="ep-plants-intro e8p-stage" data-reveal>
        <h1 className="e8p-title">{t(<>育つ姿まで、<br /><em>好きになる。</em></>, <>Love the form.<br /><em>Enjoy the journey.</em></>)}</h1>
        <p className="ep-editorial-lead e8p-rise e8p-d2">{t('かたちも、育つ速さも、それぞれ違う。植物との暮らしに迎えたい一株を、個性豊かなラインから見つけてください。', 'Each plant has its own form and pace. Find a distinctive plant to welcome into your life.')}</p>
      </section>
      {/* 扱う植物をラインごとに並べた紹介カード */}
      <section className="ep-plant-lines" aria-label={t('ei8ht plantsの植物', 'Plants at ei8ht plants')}>
        {EI8HT_PLANT_LINES.map((line, index) => {
          // この種類の写真の枠（lib/pageImages/pageImageSlots.ts の EI8HT_PLANT_SLOTS。並びは EI8HT_PLANT_LINES と同じ）
          const slotKey = EI8HT_PLANT_SLOTS[index]?.key
          // この種類の写真の URL（保存した URL → 無ければ null。編集モードでは草稿）
          const photoSrc = slotKey ? resolve(slotKey) : null
          // 写真の枠を出すか（写真があるとき。編集モードでは、写真が無くても場所を示すために出す）
          const showPhoto = Boolean(slotKey) && (Boolean(photoSrc) || editMode)
          return (
            <article className={`ep-plant-line${showPhoto ? ' ep-plant-line--photo' : ''}`} id={line.id} key={line.id}>
              {/* 写真の枠（縦横比 4:5）。画面に入ると、全体の表示の動き（data-reveal）で静かに現れる */}
              {showPhoto && slotKey && (
                <figure className="ep-plant-line-photo" data-reveal data-empty={photoSrc ? undefined : 'true'}>
                  {photoSrc && <img loading="lazy" decoding="async" src={photoSrc} alt={t(line.nameJa, line.nameEn)} />}
                  {/* 編集モードのときだけ、写真の上に枠を重ねる（ふつうの公開ページでは何も出さない） */}
                  <PageImageSlotTarget slotKey={slotKey} empty={!photoSrc} />
                </figure>
              )}
              {/* 見出しは日本語表示なら「日本語名＋英語名」、英語表示なら英語名だけ（同じ名前を 2 回並べない） */}
              {/* 種類の説明: 見出し・説明が順に現れる（区切りの線は外側の article の下の 1 本だけ） */}
              <div className="ep-plant-line-copy e8p-stage" data-reveal>
                <h2 className="e8p-title e8p-d1">{t(line.nameJa, line.nameEn)}{t<ReactNode>(<em>{line.nameEn}</em>, null)}</h2>
                <p className="e8p-rise e8p-d2">{t(line.copyJa, line.copyEn)}</p>
              </div>
            </article>
          )
        })}
      </section>
      {/* オンラインストアへの案内（番号や英語の小さなラベルは付けない） */}
      <section className="ep-editorial-endcap ep-plants-endcap e8p-stage" data-reveal>
        {/* 見出しの上の細い罫線（文字の無い飾り。中央から左右へ引かれる） */}
        <span className="e8p-rule e8p-rule--center" aria-hidden="true" />
        <h2 className="e8p-title e8p-d1">{t('今出会える植物を探す。', 'Find your next plant.')}</h2>
        <Link className="e8p-rise e8p-d2" to="/ei8htplants/shop">{t('オンラインストアへ', 'Visit the online store')}</Link>
      </section>
    </div>
  )
}
