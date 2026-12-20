import { useCallback, useEffect, useState } from 'react'

/** お気に入りの商品 ID を端末の localStorage に保存するキー */
export const FAVORITES_KEY = 'ei8ht_favorites'

/**
 * localStorage からお気に入りの商品 ID を読む。
 * 1. 読み込みと JSON 解析を try/catch で包む（プライベートモード・壊れた値でも落とさない）
 * 2. 文字列の配列以外は空として扱う
 * @returns お気に入りの商品 ID の配列
 */
function readFavorites(): string[] {
  try {
    /** 保存されている JSON 文字列 */
    const raw = localStorage.getItem(FAVORITES_KEY)
    if (!raw) return []
    /** 解析した値 */
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

/**
 * お気に入りの商品 ID を localStorage に書く。保存できなくても画面は動かし続ける。
 * @param ids - 保存する商品 ID の配列
 * @returns 戻り値なし
 */
function writeFavorites(ids: string[]): void {
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(ids))
  } catch {
    // 保存できない環境（容量超過・無効化）では、今回の表示中だけ有効にする
  }
}

/**
 * お気に入り商品を端末内（localStorage）で管理するフック。ログイン不要。
 * 別タブでの変更も storage イベントで取り込む。
 * @returns ids（お気に入りの ID）・isFavorite（判定）・toggle（付け外し）
 */
export function useFavorites() {
  // お気に入りの商品 ID の一覧
  const [ids, setIds] = useState<string[]>(readFavorites)

  // 別タブでの変更を反映する
  useEffect(() => {
    /**
     * 他のタブがお気に入りを変えたときに読み直す。
     * @param e - storage イベント
     * @returns 戻り値なし
     */
    const onStorage = (e: StorageEvent) => {
      if (e.key === FAVORITES_KEY) setIds(readFavorites())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  /**
   * 商品がお気に入りかを返す。
   * @param id - 商品 ID
   * @returns お気に入りなら true
   */
  const isFavorite = useCallback((id: string) => ids.includes(id), [ids])

  /**
   * お気に入りを付け外しして保存する。
   * 1. 別タブで先に変えた内容を消さないよう、書き込み直前に localStorage を読み直す
   * 2. 読み直した配列に対して追加または削除をする
   * 3. localStorage に保存する（更新関数の外で行い、副作用を state 更新に混ぜない）
   * 4. 画面の state にも同じ配列を反映する
   * 5. 付けたか外したかを返す（計測は画面の古い状態ではなく、この戻り値で決める。別タブで先に変えた直後でも食い違わない）
   * @param id - 商品 ID
   * @returns 付けたなら true、外したなら false
   */
  const toggle = useCallback((id: string): boolean => {
    /** 書き込み直前の最新の保存内容 */
    const latest = readFavorites()
    /** 付け外し後の ID 一覧 */
    const next = latest.includes(id) ? latest.filter((v) => v !== id) : [...latest, id]
    writeFavorites(next)
    setIds(next)
    return !latest.includes(id)
  }, [])

  return { ids, isFavorite, toggle }
}
