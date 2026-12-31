import { Link } from 'react-router-dom'
import { TEXT_LOGO } from '../../lib/brand/brands'
import { useLang } from '../../lib/lang/lang'
import { BRAND_SITE_URLS } from '../../lib/brand/siteHost'
import { officialShopBrandPath } from '../../lib/shop/shopBrands'

/** Shop のリンク先（公式ショップを、ei8ht plants のチェックが入った状態で開く） */
const SHOP_PATH = officialShopBrandPath('ei8htplants')

/**
 * ei8ht plants ブランドページ専用ヘッダー。公式サイトのグローバルナビと分ける。
 * @returns ブランド内ナビ、関連ブランド・公式サイトへのリンク、言語切り替え
 */
export default function Ei8htPlantsHeader() {
  // ナビの言語切り替えに使う現在の言語と切り替え操作
  const { lang, toggle } = useLang()
  // 現在の言語に応じて表示する切り替えボタンの短いラベル
  const languageLabel = lang === 'ja' ? 'EN' : 'JA'
  // 現在の言語に応じて読み上げる切り替えボタンの説明
  const languageAccessibleLabel = lang === 'ja' ? 'Switch to English' : '日本語に切り替える'
  return (
    <header className="ep-brand-header">
      {/* ブランド用の固定ヘッダー。デスクトップナビとスマートフォン用メニューを切り替えて表示する */}
      <Link to="/ei8htplants" className="ep-brand-header-logo" aria-label={lang === 'ja' ? 'ei8ht plants ブランドホーム' : 'ei8ht plants brand home'}>
        <img src={TEXT_LOGO} alt="ei8ht plants" />
      </Link>
      {/* 広い画面で右側に並べるまとまり: 自分のページ → 他ブランドのサイト → 言語切り替え。Habitat Oides・HUE のヘッダーと同じ分け方 */}
      <div className="ep-brand-header-right">
        {/* 1. このブランドの中のページ・ショップ・公式サイト（同じタブで移動する） */}
        <nav className="ep-brand-header-nav" aria-label="ei8ht plants">
          <Link to="/ei8htplants">Home</Link>
          <Link to="/ei8htplants/about">Our Story</Link>
          <Link to="/ei8htplants/plants">Plants</Link>
          <Link to={SHOP_PATH}>Shop</Link>
          <Link to="/">Official Site</Link>
        </nav>
        {/* 2. 他ブランドのサイト（別のドメイン。縦線で区切り、新しいタブで開く） */}
        <nav className="ep-brand-header-switcher" aria-label="Other brand sites">
          <a href={BRAND_SITE_URLS['habitat-oides']} target="_blank" rel="noopener noreferrer">Habitat Oides</a>
          <a href={BRAND_SITE_URLS.hue} target="_blank" rel="noopener noreferrer">HUE by ei8ht plants</a>
        </nav>
        <button type="button" className="ep-brand-header-language" onClick={toggle} aria-label={languageAccessibleLabel}>{languageLabel}</button>
      </div>
      {/* 狭い画面で使う開閉式ナビ。内部リンクを選ぶとメニューを閉じる。上と同じ順で、他ブランドは罫線で区切る */}
      <details className="ep-brand-header-mobile">
        <summary aria-label={lang === 'ja' ? 'ブランドメニューを開く' : 'Open brand menu'}>Menu</summary>
        <div>
          <nav aria-label="ei8ht plants">
            <Link to="/ei8htplants" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open') }}>Home</Link>
            <Link to="/ei8htplants/about" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open') }}>Our Story</Link>
            <Link to="/ei8htplants/plants" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open') }}>Plants</Link>
            <Link to={SHOP_PATH} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open') }}>Shop</Link>
            <Link to="/" onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open') }}>Official Site</Link>
          </nav>
          <nav className="ep-brand-header-switcher" aria-label="Other brand sites">
            <a href={BRAND_SITE_URLS['habitat-oides']} target="_blank" rel="noopener noreferrer">Habitat Oides</a>
            <a href={BRAND_SITE_URLS.hue} target="_blank" rel="noopener noreferrer">HUE by ei8ht plants</a>
          </nav>
          <button type="button" className="ep-brand-header-language" onClick={toggle} aria-label={languageAccessibleLabel}>{languageLabel}</button>
        </div>
      </details>
    </header>
  )
}
