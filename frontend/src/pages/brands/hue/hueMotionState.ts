import { useEffect, useState } from 'react'
import { useReducedMotion } from 'motion/react'

/**
 * HUE のページ全体で使う動きの曲線（cubic-bezier）。
 * 始まりはやわらかく、終わりは長くゆっくり止まる。派手に跳ねない落ち着いた印象にそろえる。
 */
export const HUE_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1]

/**
 * HUE のトップの「窓辺・棚・テーブル」の場面を横に流す（画面に貼り付けて横へ送る）条件の media query。
 * 幅 900px 以上で、かつ高さ 640px 以上のときだけ横に流す。高さが低い画面（横向きのスマホなど）では、
 * 貼り付けた枠に場面の本文が収まらず切れるため、縦に並べる。
 */
export const HUE_SCENES_FLOW_QUERY = '(min-width: 900px) and (min-height: 640px)'

/**
 * 動きを止めて最初から全部見せるべきかを返す。
 * 次のどれかなら true: 1. 管理画面のプレビューの編集モード（写真の枠を選びやすくするため）
 * 2. OS の「動きを減らす」設定 3. 画面に入ったことを知る仕組み（IntersectionObserver）が使えない環境
 * @param editMode - 管理画面のプレビューの編集モードか
 * @returns 動きを止めるなら true
 */
export function useHueStill(editMode: boolean): boolean {
  // OS の「動きを減らす」設定（Motion が購読して、変更にも追従する）
  const reduced = useReducedMotion()
  // 画面に入ったことを知る仕組みが使えるか
  const canObserve = typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function'
  return editMode || Boolean(reduced) || !canObserve
}

/**
 * 場面を横に流す条件（HUE_SCENES_FLOW_QUERY）を満たしているかを返す。画面の大きさが変わると更新する。
 * matchMedia の無い環境では満たさないものとして縦に並べる。
 * @returns 横に流せる画面なら true
 */
export function useScenesFlowQuery(): boolean {
  // 条件を満たしているか（初期値は描画の時点の判定）
  const [matches, setMatches] = useState<boolean>(() => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(HUE_SCENES_FLOW_QUERY).matches)

  useEffect(() => {
    // 1. matchMedia が無い環境では何もしない（縦に並べたまま）
    if (typeof window.matchMedia !== 'function') return
    // 2. 条件の変化を監視して state に反映する
    const query = window.matchMedia(HUE_SCENES_FLOW_QUERY)
    /**
     * 条件の変化を state に反映する。
     * @returns なし
     */
    const sync = () => setMatches(query.matches)
    sync()
    query.addEventListener('change', sync)
    // 3. 画面を離れるときに監視をやめる
    return () => query.removeEventListener('change', sync)
  }, [])

  return matches
}
