import { Suspense } from 'react'
import { Outlet, Link, useLocation } from 'react-router-dom'
import Header from './Header'
import Footer from './Footer'
import Analytics from '../Analytics'
import PageLoading from '../loadError/PageLoading'
import Ei8htPlantsHeader from './Ei8htPlantsHeader'
import { useRevealObserver } from '../../hooks/useReveal'

/**
 * 公式サイト側の配色（index.css の .site-theme）を当てるページかを判定する。
 * Habitat Oides のページ（/habitatoides とその下の階層。ショップを含む）と HUE の専用ページ（/hue）は、
 * それぞれのブランドの見た目を保つため対象外にする（/hue/shop などショップは公式サイト側の配色にする）。
 * ルーターの照合は大文字小文字を区別しないので、パスを小文字にして比べる
 * @param pathname - 今のページのパス
 * @returns 公式サイト側の配色を当てるなら true
 */
function usesSiteTheme(pathname: string): boolean {
  // 1. 大文字小文字の違いをなくす
  const lowerPath = pathname.toLowerCase().replace(/\/+$/, '')
  // 2. Habitat Oides の配下は対象外
  if (lowerPath === '/habitatoides' || lowerPath.startsWith('/habitatoides/')) return false
  // 3. HUE の専用ページ（/hue）は対象外
  if (lowerPath === '/hue') return false
  return true
}

/**
 * ページの本文（main）に当てる、ブランドごとの書体の枠（index.css の .font-scope-*）を選ぶ。
 * 公式サイトのヘッダー・フッターには付けず、本文だけを各ブランドの書体にする。
 * ルーターの照合は大文字小文字を区別しないので、パスを小文字にして比べる
 * @param pathname - 今のページのパス
 * @returns 枠のクラス名（ei8ht plants は 'font-scope-ep'）。公式サイトのページは undefined（公式の書体のまま）
 */
function fontScopeClass(pathname: string): string | undefined {
  // 1. 大文字小文字の違いと末尾のスラッシュをなくす
  const lowerPath = pathname.toLowerCase().replace(/\/+$/, '')
  // 2. ブランドごとに、そのブランドのページ（ショップ・カートなどを含む）なら対応する書体の枠を返す
  if (lowerPath === '/ei8htplants' || lowerPath.startsWith('/ei8htplants/')) return 'font-scope-ep'
  if (lowerPath === '/habitatoides' || lowerPath.startsWith('/habitatoides/')) return 'font-scope-habitat-oides'
  if (lowerPath === '/hue' || lowerPath.startsWith('/hue/')) return 'font-scope-hue'
  // 3. それ以外は公式サイト（書体の枠は付けない）
  return undefined
}

/**
 * チャットページ以外の全ページに表示する右下固定のAIチャットボタン
 * 次の場合は null を返してボタンを出さない。
 * - チャットページ（/official/chat）
 * - ブランド別ショップ配下（/ei8htplants/shop・/habitatoides/shop・/hue/shop とその下の階層。右下のカートボタンと重なるため）
 * @returns チャットページへのリンク（上の場合は null）
 */
function ChatFab() {
  // 今のページのパス（チャットページではボタンを出さない）
  const { pathname } = useLocation()
  // ショップ配下ではボタンを出さない（右下のカートボタン z-index 100 に重なって押せなくなるため。公式の /official/shop は StoreLayout でもともと出ない）
  // ブランド別ショップ（/ei8htplants・/habitatoides・/hue の各 /shop 配下）は同じ理由で出さない
  // ルーターの照合は大文字小文字を区別しないので、パスを小文字にして比べる（/Hue/Shop でも出さない）
  const lowerPath = pathname.toLowerCase()
  const isBrandShop = ['/ei8htplants/shop', '/habitatoides/shop', '/hue/shop'].some((base) => lowerPath === base || lowerPath.startsWith(`${base}/`))
  if (isBrandShop) return null
  if (lowerPath === '/official/chat') return null
  // ボタンの見た目は index.css の .chat-fab（文字だけのボタン。アイコンは使わない）
  return (
    <Link to="/official/chat" className="chat-fab">
      <span className="chat-fab-label-full">AI Concierge</span>
      <span className="chat-fab-label-short">AI</span>
      <span className="chat-fab-dot" />
    </Link>
  )
}

/**
 * サイト全体（ブランドサイト側）の共通レイアウト。Header と Footer に挟んでページを描画する
 * @returns ヘッダー・ページ本体（Outlet）・フッター・チャットボタン
 */
export default function Layout() {
  // 今の URL を確認し、ei8ht plants ブランドページ専用のヘッダーを選ぶ
  const { pathname } = useLocation()
  // ei8ht plants ブランドページ（/ei8htplants と配下）だけブランド専用ヘッダーを使う判定。公式ホーム（/）は通常の Header
  const isEi8htPlantsBrandPage = pathname === '/ei8htplants' || pathname.startsWith('/ei8htplants/')
  // 公式サイト側の配色（エクリュの地・読める濃さの補足文字）を当てるか（Habitat Oides・HUE の専用ページは今までの配色のまま）
  const themed = usesSiteTheme(pathname)
  // data-reveal を付けた見出し・カードを、画面に入ったときにふわっと表示する見張りを動かす
  useRevealObserver()
  return (
    // 公式サイト側だけ .site-theme の枠（display: contents）で包み、CSS 変数を中のページへ引き継ぐ
    <div className={themed ? 'site-theme' : undefined} style={themed ? undefined : { display: 'contents' }}>
      {/* 本番サイトでだけ GA4 にページビューを送る（画面には何も出ない） */}
      <Analytics />
      {isEi8htPlantsBrandPage ? <Ei8htPlantsHeader /> : <Header />}
      {/* paddingTop: 64 は固定ヘッダーの高さ分。縦並びの flex にして、短いページでもフッターが画面下に来るようにする */}
      <main className={['site-main', fontScopeClass(pathname)].filter(Boolean).join(' ')} style={{ paddingTop: 64, minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
        {/* ページは画面ごとに別ファイルで読み込む（App.tsx の lazy）。読み込み中は中身の部分にだけ控えめな表示を出す。
            遷移は startTransition で行われるので、一度表示したあとは読み込みが終わるまで前のページが残り、ちらつかない */}
        <Suspense fallback={<PageLoading />}>
          <Outlet />
        </Suspense>
      </main>
      {/* フッターの包み。スマホでは右下のチャットボタンがフッターの最後の行に重ならないよう下に余白を足す（index.css の .site-footer-wrap） */}
      <div className="site-footer-wrap">
        <Footer />
      </div>
      <ChatFab />
    </div>
  )
}
