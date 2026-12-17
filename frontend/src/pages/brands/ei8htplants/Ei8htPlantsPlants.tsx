import { useEffect, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { EI8HT_PLANT_LINES } from '../../../lib/brand/ei8htPlantLines'
// ei8ht plants のブランドページ専用の見せ方と動き（e8p- のクラス）
import './ei8htPlantsMotion.css'

/**
 *  ei8ht plantsが扱う植物のラインを案内するページ。
 *  植物の種類はブランドトップと同じ一覧（lib/brand/ei8htPlantLines.ts）から出す。
 *  ブランドトップの一覧から #plant-01 などの付いた URL で開いたときは、その種類の説明までスクロールする。
 *
 *  見せ方と動き（ei8htPlantsMotion.css）: 種類ごとの図を標本の台紙のように細い内枠で囲み、説明は上端に罫線を引いた標本ラベルにする。
 *  画面に入ると、台紙の内枠の線が引かれ、円と文字が静かに現れ、ラベルの罫線・見出し・説明が順に現れる。
 *  動きを減らす設定・見張りが動いていない画面では、最初から全部見える。
 * @returns ei8ht plants の植物ライン紹介ページの React 要素。
 */
export default function Ei8htPlantsPlants() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // URL のハッシュ（#plant-01 など。ブランドトップの一覧から来たとき）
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
        description={t('アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。', 'The agaves, caudiciforms, shrubs and succulents of ei8ht plants.')}
      />
      {/* 植物ラインを紹介するページの導入 */}
      {/* 見出し・本文・目次を、この順に少しずつ遅らせて表示する */}
      <section className="ep-plants-intro e8p-stage" data-reveal>
        <h1 className="e8p-title">{t(<>育つ姿まで、<br /><em>好きになる。</em></>, <>Love the form.<br /><em>Enjoy the journey.</em></>)}</h1>
        <p className="ep-editorial-lead e8p-rise e8p-d2">{t('かたちも、育つ速さも、それぞれ違う。植物との暮らしに迎えたい一株を、個性豊かなラインから見つけてください。', 'Each plant has its own form and pace. Find a distinctive plant to welcome into your life.')}</p>
        {/* 種類の目次（押すとページ内のその種類の説明へ移る。番号は付けない）。上下に細い罫線を引いた索引の見せ方（e8p-index） */}
        <div className="ep-plants-index e8p-index e8p-rise e8p-d3" aria-label={t('植物の種類', 'Plant lines')}>
          {EI8HT_PLANT_LINES.map((line) => <a key={line.id} href={`#${line.id}`}>{t(line.nameJa, line.nameEn)}</a>)}
        </div>
      </section>
      {/* 扱う植物をラインごとに並べた紹介カード */}
      <section className="ep-plant-lines" aria-label={t('ei8ht plantsの植物', 'Plants at ei8ht plants')}>
        {EI8HT_PLANT_LINES.map((line, index) => (
          <article className={`ep-plant-line ep-plant-line--${index + 1}`} id={line.id} key={line.id}>
            {/* 標本の台紙のような図: 画面に入ると内枠の線が引かれ、円と文字が静かに現れる（e8p-plate・e8p-framed） */}
            <div className="ep-plant-line-art e8p-plate e8p-framed e8p-stage" aria-hidden="true" data-reveal><span>{line.mark}</span><i /><b /></div>
            {/* 見出しは日本語表示なら「日本語名＋英語名」、英語表示なら英語名だけ（同じ名前を 2 回並べない） */}
            {/* 標本ラベルのような説明: 上端の罫線が引かれ、見出し・説明が順に現れる（e8p-label） */}
            <div className="ep-plant-line-copy e8p-label e8p-stage" data-reveal>
              <h2 className="e8p-title e8p-d1">{t(line.nameJa, line.nameEn)}{t<ReactNode>(<em>{line.nameEn}</em>, null)}</h2>
              <p className="e8p-rise e8p-d2">{t(line.copyJa, line.copyEn)}</p>
            </div>
          </article>
        ))}
      </section>
      {/* オンラインストアへの案内（番号や英語の小さなラベルは付けない） */}
      <section className="ep-editorial-endcap ep-plants-endcap e8p-stage" data-reveal>
        {/* 見出しの上の細い罫線（文字の無い飾り。中央から左右へ引かれる） */}
        <span className="e8p-rule e8p-rule--center" aria-hidden="true" />
        <h2 className="e8p-title e8p-d1">{t('今出会える植物を探す。', 'Find your next plant.')}</h2>
        <Link className="e8p-rise e8p-d2" to="/ei8htplants/shop">{t('オンラインストアへ', 'Visit the online store')} <span aria-hidden="true">→</span></Link>
      </section>
    </div>
  )
}
