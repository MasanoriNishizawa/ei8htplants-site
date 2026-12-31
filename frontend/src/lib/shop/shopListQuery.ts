/*
 * 公式ショップの一覧で最後に使っていた条件（ブランド・並び替え・在庫あり・お気に入り）を覚えておき、
 * 商品ページ・カート・購入手続き・注文完了から「ショップに戻る」ときに、同じ条件の一覧へ戻すための関数。
 * 保存先は sessionStorage なので、タブを閉じると消える。ブランド別ショップ（scope.brand が null でない）では使わない
 */
import type { ShopScope } from './shopScope'
import { BRAND_QUERY_KEY } from './shopBrands'

/** 一覧の条件を保存する sessionStorage のキー（値は「?brand=hue&sort=newest」のようなクエリ文字列） */
export const SHOP_LIST_QUERY_KEY = 'shop:list-query'

/** 保存・復元するクエリの名前。utm_〜 などの一覧の条件ではないものは、戻るリンクに付けない（流入元が二重に数えられるのを防ぐ） */
const LIST_QUERY_KEYS: readonly string[] = [BRAND_QUERY_KEY, 'sort', 'instock', 'fav']

/**
 * クエリ文字列から、一覧の条件だけを残す（形の崩れた文字列なら何も残らない）
 * @param search - クエリ文字列（例: "?brand=hue&utm_source=x"）
 * @returns 一覧の条件だけのクエリ（例: "?brand=hue"）。残るものが無ければ空文字
 */
function pickListQuery(search: string): string {
  // 1. 一覧の条件だけを入れ直すクエリ（形が崩れた文字列は、条件の名前に当たるものが無く何も残らない）
  const kept = new URLSearchParams()
  new URLSearchParams(search).forEach((value, key) => {
    if (LIST_QUERY_KEYS.includes(key)) kept.append(key, value)
  })
  // 2. 残した条件を文字列にする（何も残らなければ空文字）
  const q = kept.toString()
  return q ? `?${q}` : ''
}

/**
 * 公式ショップの一覧の今の条件を保存する。条件が無いときも空文字で上書きし、前の条件に戻らないようにする。
 * sessionStorage が使えない環境では何もしない（例外を出さない）
 * @param scope - 開いているショップ（ブランド別ショップなら保存しない）
 * @param search - 一覧の URL のクエリ文字列
 * @returns なし
 */
export function saveShopListQuery(scope: ShopScope, search: string): void {
  // 1. ブランド別ショップでは保存しない
  if (scope.brand !== null) return
  try {
    // 2. 一覧の条件だけを保存する（条件が無ければ空文字で上書きする）
    window.sessionStorage.setItem(SHOP_LIST_QUERY_KEY, pickListQuery(search))
  } catch {
    // 3. 保存できないとき（容量不足など）は、前に保存した古い条件が残って復元されないよう、消しておく。
    //    消すこともできないときは、戻るリンクが条件なしの一覧になるだけなので無視する
    try {
      window.sessionStorage.removeItem(SHOP_LIST_QUERY_KEY)
    } catch {
      // 何もしない
    }
  }
}

/**
 * 「ショップに戻る」リンクの行き先を作る。公式ショップなら、直前の一覧の条件を付ける
 * @param scope - 開いているショップ
 * @returns 一覧のパス（例: "/official/shop?brand=hue"）。ブランド別ショップ・保存なし・読めないときは条件なしのパス
 */
export function shopListPath(scope: ShopScope): string {
  // 1. ブランド別ショップでは復元せず、そのショップの一覧へ戻す
  if (scope.brand !== null) return scope.shopPath
  try {
    // 2. 保存した条件を読み、一覧の条件だけを付けたパスにする（保存が無ければ条件なし）
    return scope.shopPath + pickListQuery(window.sessionStorage.getItem(SHOP_LIST_QUERY_KEY) ?? '')
  } catch {
    // 3. 読めない環境（Cookie の全ブロックなど）では、条件なしの一覧へ戻す
    return scope.shopPath
  }
}
