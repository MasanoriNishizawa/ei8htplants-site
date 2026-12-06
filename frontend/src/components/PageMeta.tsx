import { useLayoutEffect } from 'react'
import { BRAND } from '../lib/brand/brands'
import { siteForHost } from '../lib/brand/siteHost'
import { useLang } from '../lib/lang/lang'

/** サイト名（タイトルの末尾と og:site_name に使う） */
const DEFAULT_SITE = BRAND.ei8htPlants.name
/** description を指定しないページで使う説明文（日本語） */
const DEFAULT_DESC = '植物の生息環境を切り取るハビタットスタイルの専門店。ワークショップ・イベント情報も発信しています。'
/** description を指定しないページで使う説明文（英語表示のとき） */
const DEFAULT_DESC_EN = 'A specialist in habitat-style plants, capturing the places plants call home. We also share workshop and event information.'
/** 本番サイトのオリジン（canonical・og:url・og:image の絶対 URL を作る） */
const ORIGIN = 'https://ei8htplants.com'
/** ogImage を指定しないページで使う OGP 画像（ei8ht plants のロゴ） */
const DEFAULT_OG_IMAGE = `${ORIGIN}${BRAND.ei8htPlants.logo}`

/** PageMeta に渡す値 */
interface Props {
  /** ページのタイトル */
  title?: string
  /** ページの説明文 */
  description?: string
  /** OGP 画像の URL */
  ogImage?: string
  /** OGP の種類（website・article など） */
  ogType?: string
}

/** head のタグ 1 件の指定。kind=meta は name/property で探し、kind=link は rel で探す */
interface HeadTag {
  /** meta 要素か link 要素か */
  kind: 'meta' | 'link'
  /** 探す属性の名前（meta は 'name' か 'property'、link は 'rel'） */
  attr: 'name' | 'property' | 'rel'
  /** 探す属性の値（例: og:locale・description・canonical） */
  key: string
  /** 設定する値（meta は content、link は href） */
  value: string
}

/**
 * head のタグを 1 件、既存の要素を更新する形で設定する。
 * サーバーが最初の HTML に同じタグを出しているので、React 19 の <meta> 描画（重複を取り除かず、別の要素として追加する）
 * に任せず、既存の要素があればその値を書き換え、無ければ作る。
 * 1. 属性と値が一致する既存要素を探す
 * 2. 無ければ新しく作って head に追加する（後で消せるよう data-page-meta を付ける）
 * 3. 値を書き換え、元に戻す処理（元の値へ戻す・作った要素は消す）を返す
 * @param tag - 設定するタグの指定
 * @returns 元の状態に戻す関数
 */
function applyHeadTag(tag: HeadTag): () => void {
  /** 値を入れる属性（meta は content、link は href） */
  const valueAttr = tag.kind === 'meta' ? 'content' : 'href'
  /** 既存の要素（無ければ null） */
  const existing = document.head.querySelector<HTMLElement>(`${tag.kind}[${tag.attr}="${tag.key}"]`)
  /** 今回使う要素（既存か、新しく作ったもの） */
  const el = existing ?? document.createElement(tag.kind)
  if (!existing) {
    el.setAttribute(tag.attr, tag.key)
    el.setAttribute('data-page-meta', '')
    document.head.appendChild(el)
  }
  /** 書き換える前の値（作った要素では null） */
  const previous = existing ? el.getAttribute(valueAttr) : null
  el.setAttribute(valueAttr, tag.value)
  return () => {
    if (!existing) el.remove()
    else if (previous !== null) el.setAttribute(valueAttr, previous)
  }
}

/**
 * ページごとの title / description / OGP メタタグを head に設定するコンポーネント。
 * サーバーが最初の HTML に出す同じタグと二重にならないよう、既存の要素を更新する（React 19 は meta を重複排除しないため）
 * @param title - ページタイトル（省略時はサイト名のみ）
 * @param description - メタディスクリプション（省略時はデフォルト説明文）
 * @param ogImage - OGP 画像 URL（省略時はロゴ画像）
 * @param ogType - OGP タイプ（デフォルト 'website'）
 * @returns 何も描かない（null）。head の title・meta・link を useLayoutEffect で更新する
 */
export default function PageMeta({ title, description, ogImage, ogType = 'website' }: Props) {
  // 今の表示言語（英語のときは既定の説明文と og:locale を英語にする。<html lang> は LangProvider が切り替える）
  const { lang } = useLang()
  // 現在開いているホストに対応するブランド名と本番 URL を取得する
  const site = siteForHost(window.location.hostname)
  // 1. タイトル・説明文・画像を、指定が無ければ既定の値で決める
  /** サイト名を末尾に付けたページタイトル */
  const siteName = site.key === 'ei8htplants' ? DEFAULT_SITE : site.brandName
  /** 指定がなければサイト名だけを使う最終タイトル */
  const fullTitle = title ? (title === siteName ? siteName : `${title} | ${siteName}`) : siteName
  /** 指定がなければ共通の説明文を使うページ説明 */
  const desc = description ?? (lang === 'en' ? DEFAULT_DESC_EN : DEFAULT_DESC)
  /** 指定画像またはブランドごとの既定ロゴを絶対URLにしたOGP画像 */
  const img = new URL(ogImage ?? (site.key === 'ei8htplants' ? DEFAULT_OG_IMAGE : '/img/logo-' + (site.key === 'hue' ? 'hue' : 'habitatoides') + '.png'), site.origin).href
  // 2. 今のページの本番 URL（クエリは含めない）
  /** 現在のパスとサイトの本番originから組み立てたcanonical URL */
  const pageUrl = (site.key === 'ei8htplants' ? ORIGIN : site.origin) + window.location.pathname

  // 3. head のタイトルとタグを、既存の要素を更新する形で設定する（サーバーの HTML のタグと二重にしない）。
  // 画面を離れる・値が変わるときは、元の値に戻す（次のページの PageMeta がすぐ上書きする）
  // useLayoutEffect を使う理由: Analytics（GA4 のページビュー送信）は useEffect で document.title を読むので、
  // 画面遷移のコミットの中で、それより先に新しいタイトルを反映しておくため（useEffect だと遷移前のタイトルが送られる）
  useLayoutEffect(() => {
    /** 書き換える前のタイトル */
    const previousTitle = document.title
    document.title = fullTitle
    /** 設定するタグの一覧 */
    const tags: HeadTag[] = [
      { kind: 'meta', attr: 'name', key: 'description', value: desc },
      { kind: 'link', attr: 'rel', key: 'canonical', value: pageUrl },
      { kind: 'meta', attr: 'property', key: 'og:title', value: fullTitle },
      { kind: 'meta', attr: 'property', key: 'og:description', value: desc },
      { kind: 'meta', attr: 'property', key: 'og:image', value: img },
      { kind: 'meta', attr: 'property', key: 'og:url', value: pageUrl },
      { kind: 'meta', attr: 'property', key: 'og:type', value: ogType },
      { kind: 'meta', attr: 'property', key: 'og:locale', value: lang === 'en' ? 'en_US' : 'ja_JP' },
      { kind: 'meta', attr: 'property', key: 'og:site_name', value: siteName },
      { kind: 'meta', attr: 'name', key: 'twitter:card', value: 'summary_large_image' },
      { kind: 'meta', attr: 'name', key: 'twitter:title', value: fullTitle },
      { kind: 'meta', attr: 'name', key: 'twitter:description', value: desc },
      { kind: 'meta', attr: 'name', key: 'twitter:image', value: img },
    ]
    /** 各タグを元に戻す関数の一覧 */
    const restores = tags.map(applyHeadTag)
    return () => {
      // 後ろから順に元へ戻す
      restores.reverse().forEach((fn) => fn())
      document.title = previousTitle
    }
  }, [fullTitle, desc, pageUrl, img, ogType, lang, siteName])

  // 画面には何も描かない（head だけを更新するコンポーネント）
  return null
}
