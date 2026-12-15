/*
 * ショッピングカートのフックと Provider の入口
 *
 * 開発中の画面の自動更新（Fast Refresh）が効くよう、部品（CartProvider.tsx）とフック（このファイル）を分けている。
 * これまでどおり `import { CartProvider, useCart } from './cart'` で使える
 */
import { useContext } from 'react'
import { CartCtx, type CartContext } from './cartContext'

export { CartProvider } from './CartProvider'
export type { CartItem } from './cartContext'
// 購入画面が「localStorage に保存されているカート」（別タブの変更を含む）を読むために使う
export { CART_STORAGE_KEY, loadCart } from './cartContext'

/**
 * カートの操作関数と状態を取得するフック
 * @returns カートの中身と操作関数
 * @throws CartProvider の外で使ったとき
 */
export function useCart(): CartContext {
  // Context の値が存在するかを Provider の設置確認と合わせて読む
  const ctx = useContext(CartCtx)
  if (!ctx) throw new Error('useCart must be used within CartProvider')
  return ctx
}
