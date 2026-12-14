/** 発送サイズ × 都道府県ごとの送料 1 件 */
export interface ShippingRate {
  /** 発送サイズ（60・80・100・120・140・160・180・200 のどれか） */
  size: number
  /** 都道府県名（例: 北海道） */
  prefecture: string
  /** 送料（税込・円。0 以上の整数） */
  fee: number
}

/** 公開 API（GET /shipping/fees）の応答。1 つの都道府県の全サイズの送料 */
export interface ShippingFeesResponse {
  /** お届け先の都道府県名 */
  prefecture: string
  /** サイズ（文字列のキー。例: "60"）→ 送料（税込・円） */
  fees: Record<string, number>
}

/** 送料設定の取得・保存でやり取りする一覧（全サイズ × 47 都道府県 = 376 件） */
export interface ShippingRatesBody {
  /** サイズ昇順・北から順の送料 */
  rates: ShippingRate[]
}

/** 管理画面の送料設定の取得結果（サイズ一覧と、一覧と、保存時に送り返す版） */
export interface ShippingRatesResponse extends ShippingRatesBody {
  /** 選べる発送サイズ（小さい順） */
  sizes: number[]
  /** 送料表の版。保存時にそのまま送り、他の画面で変更されていないか確かめる */
  version: string
}

/** 管理画面の送料設定の保存本文（一覧と、取得時に受け取った版） */
export interface ShippingRatesSaveBody extends ShippingRatesBody {
  /** 取得時に受け取った版。古いと 409 になる */
  version: string
}

/** 発送サイズごとの目安（3 辺の合計と重量の上限） */
export interface ShippingSizeInfo {
  /** 発送サイズ */
  size: number
  /** 3 辺の合計の上限（cm） */
  max_edge_cm: number
  /** 重量の上限（kg） */
  max_kg: number
}

/** 公開 API（GET /shipping/table）の応答。公開ページ「送料表」に出す全サイズ × 47 都道府県の送料 */
export interface ShippingTableResponse {
  /** 発送サイズ（小さい順） */
  sizes: number[]
  /** サイズ昇順・北から順の送料（376 件） */
  rates: ShippingRate[]
  /** サイズごとの目安（表の下の説明に使う） */
  size_info: ShippingSizeInfo[]
}
