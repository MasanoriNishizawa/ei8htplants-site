import { useEffect } from 'react'

/** 表示の動きを付ける要素の印（この属性が付いた要素が、画面に入ったときにふわっと現れる） */
export const REVEAL_ATTR = 'data-reveal'
/** 画面に入った（表示を済ませた）要素に付ける印 */
const REVEALED_ATTR = 'data-revealed'
/** 見張りが動いていることを示す、html 要素に付ける印（index.css はこの印があるときだけ要素を隠して待つ） */
const READY_ATTR = 'data-reveal-ready'

/**
 * 公式サイト側のページで、`data-reveal` を付けた見出し・カードを、画面に入ったときにふわっと表示するための見張りを動かす。
 * Layout・StoreLayout で 1 回だけ呼ぶ。ページの切り替えやデータの読み込みで後から増えた要素も、MutationObserver で見つけて見張る。
 *
 * - 隠して待つのは、html 要素に `data-reveal-ready` があり、OS の「動きを減らす」設定が無いときだけ（index.css）。
 *   このフックを呼ばない画面（管理画面のプレビューなど）では、`data-reveal` があっても最初から表示したまま
 * - IntersectionObserver が無い環境（テストの jsdom・古いブラウザ）では、見つけた要素をすぐ表示済みにする
 * - 一度表示した要素は見張りをやめる（スクロールで戻っても再び隠さない）
 *
 * @returns なし
 */
export function useRevealObserver(): void {
  useEffect(() => {
    // 1. ブラウザ以外（サーバー側の描画など）では何もしない
    if (typeof document === 'undefined') return
    /** 見張りの印を付ける html 要素 */
    const root = document.documentElement
    root.setAttribute(READY_ATTR, 'true')

    /**
     * 要素を「表示済み」にする（index.css の指定で、元の位置・不透明に戻る）
     * @param el - 表示済みにする要素
     * @returns なし
     */
    const reveal = (el: Element) => el.setAttribute(REVEALED_ATTR, 'true')

    // 2. 画面に入った要素を表示済みにする見張り。IntersectionObserver が無ければ使わない
    /** 画面に入ったかを見張る仕組み（無い環境では null） */
    const io = typeof IntersectionObserver === 'undefined'
      ? null
      : new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return
          reveal(entry.target)
          io?.unobserve(entry.target)
        })
        // 画面の下端より少し手前（8%）で表示を始め、見えたときには動きが始まっているようにする
      }, { rootMargin: '0px 0px -8% 0px' })

    /** すでに見張っている要素（同じ要素を二重に登録しない） */
    const watched = new WeakSet<Element>()

    /**
     * まだ表示していない `data-reveal` の要素を探し、見張りに加える（見張れない環境ではすぐ表示済みにする）
     * @returns なし
     */
    const scan = () => {
      document.querySelectorAll(`[${REVEAL_ATTR}]:not([${REVEALED_ATTR}])`).forEach((el) => {
        if (watched.has(el)) return
        watched.add(el)
        if (io) io.observe(el)
        else reveal(el)
      })
    }

    // 3. 今ある要素を見張り、そのあとページの切り替え・読み込みで増えた要素も見つけて見張る
    scan()
    /** ページ内の要素の追加を見張る仕組み */
    const mo = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => scan())
    mo?.observe(document.body, { childList: true, subtree: true })

    // 4. 画面を離れたら見張りをやめ、html 要素の印を外す（隠したまま残る要素が出ないように）
    return () => {
      mo?.disconnect()
      io?.disconnect()
      root.removeAttribute(READY_ATTR)
    }
  }, [])
}
