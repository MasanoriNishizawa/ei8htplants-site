import { useEffect, useRef, type RefObject } from 'react'

/** 視差が動いている要素に付ける印（ei8htPlantsMotion.css は、この印がある写真だけを大きくしてずらす） */
export const E8P_PARALLAX_ATTR = 'data-e8p-parallax'
/** 写真をずらす量を渡す CSS 変数の名前（px の値を入れる） */
export const E8P_SHIFT_VAR = '--e8p-shift'
/** OS の「動きを減らす」設定を調べる media query */
const REDUCE_QUERY = '(prefers-reduced-motion: reduce)'

/**
 * 写真の枠に、スクロールに合わせた微かな視差（写真だけが枠の中でわずかに上下する動き）を付ける。
 * 枠の要素に data-e8p-parallax を付け、スクロールのたびに CSS 変数 --e8p-shift（px）を書き換える。
 * 実際に写真をずらすのは ei8htPlantsMotion.css（`[data-e8p-parallax] > img`）。
 *
 * 動かさない場合（印も CSS 変数も付けない。写真は元の大きさ・位置のまま）
 * - enabled が false（管理画面のプレビューの編集モードなど、写真の見え方をそのまま確かめたいとき）
 * - window.matchMedia が無い環境（テストの jsdom など）
 * - IntersectionObserver が使えない環境（`typeof window.IntersectionObserver !== 'function'`。HUE の useHueStill（hueMotionState.ts）と同じ判定）。
 *   この環境では表示の見張り（useReveal）も動かず全部を最初から見せるので、視差もスクロールの処理も付けず、写真を止めたまま見せる
 * - OS の「動きを減らす」設定のとき（途中で設定を変えたら、その時点で止める・再開する）
 *
 * @param enabled - 視差を動かすか（既定は true）
 * @param maxShift - 写真をずらす最大の量（px。既定は 14。上下どちらにもこの量までしかずらさない）
 * @returns 視差を付ける枠の要素に渡す ref
 */
export function useE8pParallax<T extends HTMLElement>(enabled = true, maxShift = 14): RefObject<T | null> {
  // 視差を付ける枠の要素
  const ref = useRef<T | null>(null)

  useEffect(() => {
    // 1. 要素が無い・動かさない設定・ブラウザ以外・matchMedia が無い・IntersectionObserver が使えない環境では何もしない
    const el = ref.current
    if (!el || !enabled) return
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    if (typeof window.IntersectionObserver !== 'function') return

    /** 「動きを減らす」設定の media query の結果（途中の設定変更も受け取る） */
    const reduce = window.matchMedia(REDUCE_QUERY)
    /** 次の描画で位置を計算する予約の番号（0 は予約なし。スクロールのたびに計算しないよう 1 フレームに 1 回にまとめる） */
    let frame = 0
    /** 今スクロールを見張っているか */
    let attached = false

    /**
     * 枠の位置から、写真をずらす量を計算して CSS 変数に入れる。
     * 枠の中心が画面の中心にあるとき 0、画面の下にあるほど下へ、上にあるほど上へずらす（最大 maxShift px）。
     * @returns なし
     */
    const update = () => {
      // 1. 予約を消す
      frame = 0
      // 2. 枠が画面の外にあるときは計算しない（見えないので書き換える必要がない）
      const rect = el.getBoundingClientRect()
      const vh = window.innerHeight || 1
      if (rect.bottom < 0 || rect.top > vh) return
      // 3. 枠の中心と画面の中心の差を、画面の高さで割った割合（おおむね -1〜1）にし、ずらす量へ直す
      const progress = (rect.top + rect.height / 2 - vh / 2) / vh
      const shift = Math.max(-maxShift, Math.min(maxShift, progress * maxShift))
      el.style.setProperty(E8P_SHIFT_VAR, `${shift.toFixed(2)}px`)
    }

    /**
     * スクロール・画面の大きさの変更を受けて、次の描画で 1 回だけ位置を計算する予約をする。
     * @returns なし
     */
    const schedule = () => {
      if (frame) return
      frame = window.requestAnimationFrame(update)
    }

    /**
     * 視差を始める（印を付け、今の位置を計算し、スクロールを見張る）。
     * @returns なし
     */
    const attach = () => {
      if (attached) return
      attached = true
      el.setAttribute(E8P_PARALLAX_ATTR, 'on')
      update()
      window.addEventListener('scroll', schedule, { passive: true })
      window.addEventListener('resize', schedule)
    }

    /**
     * 視差をやめる（見張りを外し、印と CSS 変数を消して、写真を元の大きさ・位置に戻す）。
     * @returns なし
     */
    const detach = () => {
      if (!attached) return
      attached = false
      window.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
      if (frame) window.cancelAnimationFrame(frame)
      frame = 0
      el.removeAttribute(E8P_PARALLAX_ATTR)
      el.style.removeProperty(E8P_SHIFT_VAR)
    }

    /**
     * 「動きを減らす」設定に合わせて、視差を始める・やめる。
     * @returns なし
     */
    const sync = () => {
      if (reduce.matches) detach()
      else attach()
    }

    // 2. 今の設定に合わせて始め、途中で設定が変わったときも合わせる（古いブラウザで addEventListener が無ければ見張らない）
    sync()
    if (typeof reduce.addEventListener === 'function') reduce.addEventListener('change', sync)

    // 3. 画面を離れたら見張りをやめ、写真を元に戻す
    return () => {
      if (typeof reduce.removeEventListener === 'function') reduce.removeEventListener('change', sync)
      detach()
    }
  }, [enabled, maxShift])

  return ref
}
