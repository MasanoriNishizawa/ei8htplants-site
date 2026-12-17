import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/** OS の「動きを減らす」設定を調べる media query */
export const HUE_REDUCE_QUERY = '(prefers-reduced-motion: reduce)'

/**
 * HUE のトップの「窓辺・棚・テーブル」の場面を横に流す（画面に貼り付けて横へ送る）条件の media query。
 * 幅 900px 以上で、かつ高さ 640px 以上のときだけ横に流す。高さが低い画面（横向きのスマホ 900×360・932×430 など）では、
 * 貼り付けた枠に場面の本文が収まらず切れるため、縦に並べる。
 * hueMotion.css の横並び・貼り付けの指定は、この条件を JS（Hue.tsx）で判定してルートに付けたクラス（HUE_SCENES_FLOW_CLASS）にだけ当てる。
 * CSS の media query と JS の判定を別々に書くと、幅 899.5px のような境目で両方から外れて場面が見えなくなるため、判定は JS の 1 か所にまとめる。
 */
export const HUE_SCENES_FLOW_QUERY = '(min-width: 900px) and (min-height: 640px)'

/** 場面を横に流しているときに、トップのルート要素に付けるクラス（hueMotion.css はこのクラスのときだけ横並び・貼り付けにする） */
export const HUE_SCENES_FLOW_CLASS = 'hue-scenes-flow'

/** useHueCalmMotion に渡す設定 */
export interface HueCalmMotionOptions {
  /** 管理画面「ページ画像の編集」のプレビュー（編集モード）か。true なら動きを止め、最初から全部見せる */
  editMode: boolean
  /**
   * スクロール・画面幅の変化のたびに（次の描画のタイミングにまとめて）呼ぶ処理。
   * 視差や横に流れる場面など、スクロール量に合わせた動きをページ側で更新する。動きを止めるときは呼ばない
   * @param root - 動きの対象のルート要素
   */
  onScroll?: (root: HTMLElement) => void
  /**
   * 画面を離れるとき・設定が変わるときに呼ぶ後片付け（onScroll で付けた transform・CSS 変数・クラスを外す）
   * @param root - 動きの対象のルート要素
   */
  onReset?: (root: HTMLElement) => void
  /** これが変わったら監視をやり直す値（読みものページのページ種別など） */
  resetKey?: string
}

/**
 * 画面に入ったことを知る仕組み（IntersectionObserver）が使えるか。
 * ei8ht plants の視差（useE8pParallax）と同じく `typeof window.IntersectionObserver === 'function'` で判定する。
 * @returns 使えるなら true
 */
export function canObserveIntersection(): boolean {
  return typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
}

/**
 * 動きを止めるべきか（OS の「動きを減らす」設定・編集モード・IntersectionObserver の使えない環境）を判定する。
 * matchMedia の無い環境では「減らす設定ではない」として扱う（IntersectionObserver があれば動かす）。
 * @param editMode - 管理画面のプレビューの編集モードか
 * @returns 動きを止めて最初から全部見せるなら true
 */
export function shouldHueMotionStayStill(editMode: boolean): boolean {
  // 1. 編集モードは、写真の枠を選びやすいよう常に止める
  if (editMode) return true
  // 2. OS で動きを減らす設定にしている人には、動きを出さない
  const reduced = typeof window.matchMedia === 'function' && window.matchMedia(HUE_REDUCE_QUERY).matches
  if (reduced) return true
  // 3. 画面に入ったことを知る仕組みが使えない環境では、出し方を待てないので最初から見せる
  return !canObserveIntersection()
}

/**
 * HUE のページ（トップ・読みもの）で共通の、穏やかな動きを付ける。
 * - ルート要素に `hue-calm-ready` を付け、`data-hue-calm` を持つ要素を、画面に入ったときに `is-inview` でふわっと出す
 * - 動きを止めるとき（OS の「動きを減らす」・編集モード・IntersectionObserver が使えない）は `hue-calm-still` を付け、
 *   すべての要素に最初から `is-inview` を付けて、全部見える状態にする（スクロールの処理も登録しない）
 * - 動かすときは、スクロールと画面幅の変化を requestAnimationFrame にまとめて onScroll を呼ぶ
 * - 「動きを減らす」設定を途中で変えたとき（MediaQueryList の change）は、今の監視・スクロールの処理・予約フレームを外し、
 *   onReset で付けた値を戻してから、新しい設定で始め直す（ei8ht plants の視差 useE8pParallax と同じ振る舞い）。
 *   一度見せた要素（is-inview）は、動かす設定に戻しても隠し直さない（見えていた文や写真が消えて出直すちらつきを防ぐ）
 *
 * 注意: `is-inview` は classList で直接付けるので、`data-hue-calm` を付ける要素の className は描画のたびに変えないこと
 * （React が className を書き換えると `is-inview` が消える）。状態による見た目の違いは data 属性で付ける。
 * @param rootRef - 動きの対象のルート要素の ref
 * @param options - 編集モード・スクロールの処理・後片付け・やり直しのきっかけ
 * @returns なし
 */
export function useHueCalmMotion(rootRef: RefObject<HTMLElement | null>, options: HueCalmMotionOptions): void {
  const { editMode, resetKey } = options
  // 最新の onScroll・onReset（描画のたびに関数が作り直されても、監視をやり直さずに最新のものを呼ぶため ref に入れる）
  const handlersRef = useRef(options)
  useEffect(() => { handlersRef.current = options })

  // 描画の前（useLayoutEffect）にクラスを付け、一度見えた要素が消えてから出直すちらつきを防ぐ
  useLayoutEffect(() => {
    // 1. 対象のルート要素と、ふわっと出す要素を集める
    const root = rootRef.current
    if (!root) return
    // 画面に入ったときに出す要素
    const items = Array.from(root.querySelectorAll<HTMLElement>('[data-hue-calm]'))
    // 「動きを減らす」設定の media query の結果（途中の設定変更を受け取る。matchMedia が無い環境では null）
    const reduceQuery = typeof window.matchMedia === 'function' ? window.matchMedia(HUE_REDUCE_QUERY) : null

    /**
     * 動きを止めた状態にする（全部を最初から見せ、監視もスクロールの処理も付けない）。
     * @returns 後片付けの関数
     */
    const startStill = () => {
      root.classList.add('hue-calm-ready', 'hue-calm-still')
      items.forEach((item) => item.classList.add('is-inview'))
      return () => {
        root.classList.remove('hue-calm-ready', 'hue-calm-still')
        handlersRef.current.onReset?.(root)
      }
    }

    /**
     * 動かす状態にする（画面に入った要素を見せる監視と、スクロール・画面幅の変化の処理を付ける）。
     * @returns 後片付けの関数
     */
    const startMotion = () => {
      root.classList.add('hue-calm-ready')
      // 1. 画面に入った要素に is-inview を付け、一度出したら監視をやめる（出たり消えたりを繰り返さない）。
      //    すでに見せた要素（設定の切り替えの前に見えていたもの）は監視しない
      const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return
          entry.target.classList.add('is-inview')
          observer.unobserve(entry.target)
        })
      }, { threshold: 0.14, rootMargin: '0px 0px -8% 0px' })
      items.filter((item) => !item.classList.contains('is-inview')).forEach((item) => observer.observe(item))

      // 2. スクロール・画面幅の変化を、次の描画のタイミングに 1 回へまとめて onScroll に渡す
      // 予約中の描画フレームの ID（0 は未予約）
      let frame = 0
      /**
       * 予約したフレームで onScroll を呼ぶ。
       * @returns なし
       */
      const run = () => {
        frame = 0
        handlersRef.current.onScroll?.(root)
      }
      /**
       * スクロール・画面幅の変化を受けて、次のフレームの更新を予約する（予約済みなら何もしない）。
       * @returns なし
       */
      const request = () => {
        if (frame) return
        frame = window.requestAnimationFrame(run)
      }
      run()
      window.addEventListener('scroll', request, { passive: true })
      window.addEventListener('resize', request)

      // 3. 後片付け: 監視・スクロールの処理・予約フレームを外し、付けたクラスと onScroll の値を戻す
      return () => {
        observer.disconnect()
        window.removeEventListener('scroll', request)
        window.removeEventListener('resize', request)
        if (frame) window.cancelAnimationFrame(frame)
        frame = 0
        root.classList.remove('hue-calm-ready', 'hue-calm-still')
        handlersRef.current.onReset?.(root)
      }
    }

    // 2. 今の設定に合わせて、止めた状態か動かす状態のどちらかで始める
    // 今の状態の後片付けの関数
    let teardown = shouldHueMotionStayStill(editMode) ? startStill() : startMotion()

    /**
     * 「動きを減らす」設定が変わったとき、今の状態を片付けてから、新しい設定で始め直す。
     * @returns なし
     */
    const sync = () => {
      teardown()
      teardown = shouldHueMotionStayStill(editMode) ? startStill() : startMotion()
    }

    // 3. 途中で設定が変わったときも合わせる（古いブラウザで addEventListener が無ければ見張らない）
    if (reduceQuery && typeof reduceQuery.addEventListener === 'function') reduceQuery.addEventListener('change', sync)

    // 4. 画面を離れるとき・編集モードやページが変わるときに、設定変更の見張りと今の状態を片付ける
    return () => {
      if (reduceQuery && typeof reduceQuery.removeEventListener === 'function') reduceQuery.removeEventListener('change', sync)
      teardown()
    }
  }, [rootRef, editMode, resetKey])
}
