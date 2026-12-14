/** 都道府県ごとの送料 1 件 */
export interface ShippingRate {
  /** 都道府県名（例: 北海道） */
  prefecture: string
  /** 送料（税込・円。0 以上の整数） */
  fee: number
}

/** 送料設定の取得・保存でやり取りする一覧（47 都道府県すべて） */
export interface ShippingRatesBody {
  /** 都道府県ごとの送料（北から順） */
  rates: ShippingRate[]
}

/** 管理画面の送料設定の取得結果（一覧と、保存時に送り返す版） */
export interface ShippingRatesResponse extends ShippingRatesBody {
  /** 送料表の版。保存時にそのまま送り、他の画面で変更されていないか確かめる */
  version: string
}

/** 管理画面の送料設定の保存本文（一覧と、取得時に受け取った版） */
export interface ShippingRatesSaveBody extends ShippingRatesBody {
  /** 取得時に受け取った版。古いと 409 になる */
  version: string
}
