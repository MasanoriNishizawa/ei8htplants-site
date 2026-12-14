/*
 * 発送サイズ（ヤマト運輸のサイズ）の定数と、送料の計算
 *
 * 商品ごとの「発送サイズ」と、お届け先の都道府県から決まるサイズ別の送料を合わせて、
 * カート内の商品ごとの送料と合計を求める。画面（購入手続き・管理画面）とモックが共通で使う
 */

/** 選べる発送サイズ（ヤマト運輸のサイズ。小さい順） */
export const SHIPPING_SIZES = [60, 80, 100, 120, 140, 160, 180, 200] as const

/** ヤマト運輸の規格: 一辺の長さの上限（cm）。どのサイズでも一辺がこれを超える荷物は引き受けられない */
export const MAX_SIDE_CM = 170
/** ヤマト運輸の規格: 上下逆さまにできないなど輸送状態に定めがある荷物の、一辺の長さの上限（cm） */
export const MAX_SIDE_CM_FRAGILE = 100

/** サイズごとの目安（3 辺の合計 cm 以内・重量 kg 以内。ヤマト運輸の区分） */
export const SHIPPING_SIZE_LIMITS: Record<number, { maxEdgeCm: number; maxKg: number }> = {
  60: { maxEdgeCm: 60, maxKg: 2 },
  80: { maxEdgeCm: 80, maxKg: 5 },
  100: { maxEdgeCm: 100, maxKg: 10 },
  120: { maxEdgeCm: 120, maxKg: 15 },
  140: { maxEdgeCm: 140, maxKg: 20 },
  160: { maxEdgeCm: 160, maxKg: 25 },
  180: { maxEdgeCm: 180, maxKg: 30 },
  200: { maxEdgeCm: 200, maxKg: 30 },
}

/**
 * 管理画面のセレクトに出すサイズのラベルを作る
 * @param size - 発送サイズ
 * @returns 例「80 サイズ（3 辺合計 80cm 以内・5kg 以内）」。目安が無いサイズは「80 サイズ」だけ
 */
export function shippingSizeLabel(size: number): string {
  // 1. そのサイズの目安（3 辺合計・重さの上限）を表から引く
  /** そのサイズの目安 */
  const limit = SHIPPING_SIZE_LIMITS[size]
  // 2. 目安があれば寸法・重さを付けたラベル、無ければサイズだけのラベルを返す
  return limit ? `${size} サイズ（3 辺合計 ${limit.maxEdgeCm}cm 以内・${limit.maxKg}kg 以内）` : `${size} サイズ`
}

/** 発送サイズが設定されていない商品（古いカートの商品など）に使うサイズ */
export const DEFAULT_SHIPPING_SIZE = 60

/** 送料の計算に使うカートの 1 行（使う項目だけ） */
export interface ShippingCartLine {
  /** 商品（発送サイズは古いカートでは無いことがある） */
  product: { id: string; name: string; shipping_size?: number }
  /** 数量 */
  quantity: number
}

/** 商品 1 行ぶんの送料の内訳 */
export interface ShippingLine {
  /** 商品の ID */
  productId: string
  /** 商品名 */
  name: string
  /** 発送サイズ */
  size: number
  /** 数量 */
  quantity: number
  /** この行の送料（数量 × そのサイズの送料。円） */
  fee: number
}

/** 送料の計算結果 */
export interface ShippingBreakdown {
  /** 商品ごとの送料の内訳（カートの順） */
  lines: ShippingLine[]
  /** 送料の合計（円） */
  total: number
}

/**
 * 商品の発送サイズを返す。無ければ既定の 60 とする
 * @param product - 商品（発送サイズが無いことがある）
 * @returns 発送サイズ
 */
export function sizeOfProduct(product: { shipping_size?: number }): number {
  return product.shipping_size ?? DEFAULT_SHIPPING_SIZE
}

/**
 * カートの各商品について、数量 × そのサイズの送料 を求め、合計する
 * 1. 行ごとに発送サイズを決め、fees からそのサイズの送料を引く
 * 2. 1 つでも fees に無いサイズがあれば計算できないので null を返す（想定外の状態）
 * 3. 内訳と合計を返す
 * @param items - カートの行
 * @param fees - サイズ（文字列）→ 送料（円）の表。都道府県を選んで取得したもの
 * @returns 内訳と合計。fees に無いサイズがあれば null
 */
export function calcShipping(items: ShippingCartLine[], fees: Record<string, number>): ShippingBreakdown | null {
  /** 商品ごとの内訳（カートの順） */
  const lines: ShippingLine[] = []
  /** 送料の累積額（円。行ごとの送料を足していき、最後に合計になる） */
  let total = 0
  for (const i of items) {
    // 1. サイズと、そのサイズの送料
    /** この行の商品の発送サイズ（無ければ 60） */
    const size = sizeOfProduct(i.product)
    /** そのサイズの 1 個あたりの送料（円。表に無ければ undefined） */
    const unit = fees[String(size)]
    // 2. 送料が無ければ計算しない
    if (typeof unit !== 'number') return null
    /** この行の送料の小計（円。1 個あたりの送料 × 数量） */
    const fee = unit * i.quantity
    lines.push({ productId: i.product.id, name: i.product.name, size, quantity: i.quantity, fee })
    total += fee
  }
  // 3. 結果
  return { lines, total }
}
