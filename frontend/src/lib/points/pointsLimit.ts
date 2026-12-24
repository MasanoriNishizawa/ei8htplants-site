// 購入画面で使えるポイントの上限（残高を考えない）を決める式。
// バックエンド backend/app/routes/orders.py の _max_points_for と同じ式にそろえる（044）。
// 上限はサーバーも確かめる（違えば 409 points_over_limit）ので、ここは画面の案内と入力の確認に使う。
import type { DeliveryMethod } from '../api/api'
import { floorToPointUnit, POINT_UNIT } from './pointsLabels'

/**
 * カードで払うときに残す最小の決済額（円）。バックエンドの SQUARE_MIN_CHARGE_JPY と同じ値。
 * カードの請求は「0 円（全額ポイント払い）か、この額以上」にする
 */
export const MIN_CARD_CHARGE_YEN = 100

/** 送料が 0 円のとき、商品代金の全額をポイントで払える受け取り方法（バックエンドの FREE_ORDER_DELIVERY_METHODS と同じ） */
export const FREE_ORDER_DELIVERY_METHODS: readonly DeliveryMethod[] = ['event', 'combined']

/**
 * この注文で使えるポイントの上限（残高を考えない）を返す。
 * 1. 受け取り方法が event・combined で送料が 0 円のとき:
 *    小計が 100 の倍数なら小計（全額ポイント払いができる）。そうでなければ floor100(小計 - 100)（端数と 100 円以上をカードで払う）
 * 2. それ以外（通常発送・送料あり）: 今までどおり min(小計, 小計 + 送料 - 100) を 100 単位に切り下げた値
 *    （送料にはポイントを使えず、カードで 100 円以上を必ず払う）
 * どちらも 0 未満なら 0。残高の上限は呼び出し側で別に掛ける
 * @param subtotal - 商品の小計（円）
 * @param shippingFee - 送料（円）
 * @param deliveryMethod - 受け取り方法
 * @returns 使えるポイントの上限（100 の倍数。0 以上）
 */
export function maxPointsFor(subtotal: number, shippingFee: number, deliveryMethod: DeliveryMethod): number {
  // 1. 送料 0 円の event・combined
  if (FREE_ORDER_DELIVERY_METHODS.includes(deliveryMethod) && shippingFee === 0) {
    if (subtotal > 0 && subtotal % POINT_UNIT === 0) return subtotal
    return floorToPointUnit(subtotal - MIN_CARD_CHARGE_YEN)
  }
  // 2. それ以外（通常発送など）
  return floorToPointUnit(Math.min(subtotal, subtotal + shippingFee - MIN_CARD_CHARGE_YEN))
}

/**
 * 全額ポイント払い（支払い合計 0 円・カードの決済なし）の注文になるかを返す。
 * バックエンドの _is_free_order の条件のうち、画面で分かるもの（受け取り方法・送料 0・小計 1 円以上・使うポイント = 小計）を見る
 * @param subtotal - 商品の小計（円）
 * @param shippingFee - 送料（円。未確定なら null）
 * @param deliveryMethod - 受け取り方法
 * @param pointsToUse - 使うポイント
 * @returns 全額ポイント払いなら true
 */
export function isFreeOrder(subtotal: number, shippingFee: number | null, deliveryMethod: DeliveryMethod, pointsToUse: number): boolean {
  return FREE_ORDER_DELIVERY_METHODS.includes(deliveryMethod) && shippingFee === 0 && subtotal > 0 && pointsToUse === subtotal
}
