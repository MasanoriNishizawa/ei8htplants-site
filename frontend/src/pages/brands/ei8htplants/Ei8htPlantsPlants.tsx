import { useEffect, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import PageMeta from '../../../components/PageMeta'
import { useT } from '../../../lib/lang/lang'
import { EI8HT_PLANT_LINES } from '../../../lib/brand/ei8htPlantLines'

/**
 *  ei8ht plantsが扱う植物のラインを案内するページ。
 *  植物の種類はブランドトップと同じ一覧（lib/brand/ei8htPlantLines.ts）から出す。
 *  ブランドトップの一覧から #plant-01 などの付いた URL で開いたときは、その種類の説明までスクロールする。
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
    <div className="ep-editorial-page ep-plants-page">
      <PageMeta
        title="Plants"
        description={t('アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。', 'The agaves, caudiciforms, shrubs and succulents of ei8ht plants.')}
      />
      {/* 植物ラインを紹介するページの導入 */}
      <section className="ep-plants-intro">
        <h1>{t(<>育つ姿まで、<br /><em>好きになる。</em></>, <>Love the form.<br /><em>Enjoy the journey.</em></>)}</h1>
        <p className="ep-editorial-lead">{t('かたちも、育つ速さも、それぞれ違う。植物との暮らしに迎えたい一株を、個性豊かなラインから見つけてください。', 'Each plant has its own form and pace. Find a distinctive plant to welcome into your life.')}</p>
        {/* 種類の目次（押すとページ内のその種類の説明へ移る。番号は付けない） */}
        <div className="ep-plants-index" aria-label={t('植物の種類', 'Plant lines')}>
          {EI8HT_PLANT_LINES.map((line) => <a key={line.id} href={`#${line.id}`}>{t(line.nameJa, line.nameEn)}</a>)}
        </div>
      </section>
      {/* 扱う植物をラインごとに並べた紹介カード */}
      <section className="ep-plant-lines" aria-label={t('ei8ht plantsの植物', 'Plants at ei8ht plants')}>
        {EI8HT_PLANT_LINES.map((line, index) => (
          <article className={`ep-plant-line ep-plant-line--${index + 1}`} id={line.id} key={line.id}>
            <div className="ep-plant-line-art" aria-hidden="true"><span>{line.mark}</span><i /><b /></div>
            {/* 見出しは日本語表示なら「日本語名＋英語名」、英語表示なら英語名だけ（同じ名前を 2 回並べない） */}
            <div className="ep-plant-line-copy" data-reveal>
              <h2>{t(line.nameJa, line.nameEn)}{t<ReactNode>(<em>{line.nameEn}</em>, null)}</h2>
              <p>{t(line.copyJa, line.copyEn)}</p>
            </div>
          </article>
        ))}
      </section>
      {/* オンラインストアへの案内（番号や英語の小さなラベルは付けない） */}
      <section className="ep-editorial-endcap ep-plants-endcap" data-reveal>
        <h2>{t('今出会える植物を探す。', 'Find your next plant.')}</h2>
        <Link to="/ei8htplants/shop">{t('オンラインストアへ', 'Visit the online store')} <span aria-hidden="true">→</span></Link>
      </section>
    </div>
  )
}
