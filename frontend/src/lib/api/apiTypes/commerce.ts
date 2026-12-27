/** 商品のカテゴリー（ショップの絞り込みと商品登録の選択肢） */
export const PRODUCT_CATEGORIES = [
  'アガベ', '塊根植物', '灌木', 'サボテン',
  '観葉植物', 'ハビタットスタイル', 'ハビタットスタイル資材', '園芸資材', '鉢',
] as const

/** 商品のカテゴリーの値 */
export type ProductCategory = typeof PRODUCT_CATEGORIES[number]

/** 商品を出すブランド（ショップのブランドの値。商品の brands に入る） */
export const PRODUCT_BRANDS = ['ei8htplants', 'habitat-oides', 'hue'] as const

/** 商品を出すブランドの値 */
export type ProductBrand = typeof PRODUCT_BRANDS[number]

/** ショップの商品 1 件 */
export interface Product {
  /** 商品の ID */
  id: string
  /** 商品名 */
  name: string
  /** 商品説明（ブロックの JSON 文字列。古い商品はテキスト） */
  description: string | null
  /** 価格（税込・円） */
  price: number
  /** 在庫数（0 で売り切れ） */
  stock: number
  /** 画像の URL（1 枚目を一覧のサムネイルに使う） */
  image_urls: string[]
  /** タグ */
  tags: string[]
  /** 公開しているか */
  is_published: boolean
  /** 並び順（小さい順） */
  display_order: number
  /** カテゴリー（未設定は null） */
  category: ProductCategory | null
  /** 商品を出すブランド（1 つ以上。それぞれのブランドのショップに並ぶ） */
  brands: ProductBrand[]
  /** 登録した日時（ISO 形式）。DB の列は NULL を許すので null のことがある */
  created_at: string | null
  /** 発送サイズ（ヤマト運輸のサイズ。60・80・100・120・140・160・180・200 のどれか。送料の計算に使う） */
  shipping_size: number
}

/** 商品の作成・更新で送る内容 */
export interface ProductBody {
  /** 商品名 */
  name: string
  /** 商品説明（ブロックの JSON 文字列） */
  description?: string | null
  /** 価格（税込・円） */
  price: number
  /** 在庫数 */
  stock: number
  /** 画像の URL */
  image_urls: string[]
  /** タグ */
  tags: string[]
  /** 公開するか */
  is_published: boolean
  /** 並び順 */
  display_order: number
  /** カテゴリー */
  category: ProductCategory | null
  /** 商品を出すブランド（1 つ以上必須） */
  brands: ProductBrand[]
  /** 発送サイズ。作成で省略すると 60、更新で省略すると保存済みの値を変えない（古い画面の値で巻き戻さないため、変更しないときは送らない） */
  shipping_size?: number
}

/**
 * 商品の更新（PUT）で送る内容。brands は省略できる（省略するとバックエンドは保存済みのブランドを保つ）。
 * 公開切り替えのように、ブランドを変えない更新で古い brands を送って上書きしないために使う。
 * stock も省略できる（省略すると保存済みの在庫を保つ。開いた時点の古い在庫で、注文で減った在庫を戻さないため）
 */
export type ProductUpdateBody = Omit<ProductBody, 'brands' | 'stock'> & Partial<Pick<ProductBody, 'brands' | 'stock'>>

/** 商品の公開・非公開の一括設定（PATCH /products/bulk-publish）の結果 */
export interface ProductBulkPublishResult {
  /** 更新された商品の行（一覧と同じ形） */
  products: Product[]
  /** 見つからなかった商品 ID（無ければ空配列） */
  missing_ids: string[]
}

/** 受け取り方法（standard: 通常配送、combined: 同梱、event: イベントでの受け取り） */
export type DeliveryMethod = 'standard' | 'combined' | 'event'

/** 注文の確定で送る内容（Square のカードのトークンと配送先） */
export interface OrderPayload {
  /** 受け取り方法 */
  delivery_method?: DeliveryMethod
  /** イベント受け取りのイベント ID */
  event_id?: string
  /** お名前 */
  customer_name: string
  /** 確認メールの送り先 */
  customer_email: string
  /** 電話番号（任意） */
  customer_phone?: string
  /** 郵便番号（イベント受け取りでは送らない） */
  postal_code?: string
  /** 都道府県（送料の計算に使う。イベント受け取りでは送らない） */
  prefecture?: string
  /** 市区町村（イベント受け取りでは送らない） */
  city?: string
  /** 番地・建物名（イベント受け取りでは送らない） */
  address_line1?: string
  /** 建物名・部屋番号（任意） */
  address_line2?: string
  /** 備考（任意） */
  note?: string
  /** 注文する商品の ID と数量（金額はサーバーが最新の価格で計算する） */
  items: { product_id: string; quantity: number }[]
  /**
   * Square のカード情報のトークン。全額ポイント払い（支払い合計 0 円。event・combined で送料 0・使うポイント = 小計）の注文では送らない（044）。
   * 合計が 1 円以上なのに無いと 400（カード情報を確認できませんでした…）
   */
  source_id?: string
  /** 購入手続きごとの識別子（UUID）。押し直しの二重請求を防ぐため、サーバーが決済の冪等キーに使う */
  checkout_id: string
  /** 購入画面に表示した送料（円）。サーバーの送料と違うと 409（code: shipping_fee_changed）で止まる。送料未取得なら省略 */
  expected_shipping_fee?: number
  /**
   * 購入画面に表示した商品の小計（円。送料を含まない）。サーバーが最新の価格で計算した小計と違うと、
   * 決済の前に 409（code: price_changed）で止まる。送料も違う場合も price_changed が優先される。省略すると照合しない
   */
  expected_subtotal?: number
  /** 使うポイント（100 の倍数。使わないときは省略または 0。会員として注文するときだけ） */
  points_to_use?: number
  /** 購入画面に表示した使用ポイント（サーバーの値と違えば 409 points_changed）。points_to_use を送るときに同じ値を付ける */
  expected_points_used?: number
  /** 購入画面に表示した支払い合計（円。小計 - 使用ポイント + 送料。違えば 409 total_changed） */
  expected_total?: number
}

/** 前回の注文の状況の確認（POST /orders/recover）に送る内容。新しい決済は始めない */
export interface OrderRecoverPayload {
  /** この端末に保存済みの購入 ID（前回の注文の送信に使った checkout_id） */
  checkout_id: string
}

/** 注文の確定・前回の注文の確認が成功したときの応答（画面で使う項目だけ） */
export interface OrderCreateResult {
  /** 注文 ID（UUID） */
  order_id: string
  /** 使ったポイント（新しく保存した応答にだけ入る） */
  points_used?: number
  /** 付与したポイント（見込み。新しく保存した応答にだけ入る。再送で既存の注文を返す応答には無い） */
  points_awarded?: number
  /** 支払い合計（円。新しく保存した応答にだけ入る） */
  total?: number
}

/** 注文のキャンセル（POST /orders/{id}/cancel）の応答。注文の行は含まない（画面で読み直す） */
export interface OrderCancelResult {
  /** cancelled: 今回キャンセルした / already_cancelled: すでにキャンセル済み */
  result: 'cancelled' | 'already_cancelled'
  /** 取り消した付与ポイント */
  points_revoked: number
  /** 返却した使用ポイント */
  points_refunded: number
}

/** 注文 1 件（管理画面の一覧で見る形） */
export interface Order {
  /** 受け取り方法（従来の注文では省略される） */
  delivery_method?: DeliveryMethod
  /** 受け取りイベント ID */
  event_id?: string | null
  /** イベント名 */
  event_name?: string | null
  /** 引換番号 */
  pickup_code?: string | null
  /** 通知状態（送信中または結果不明は sending） */
  cod_notification_state?: string | null
  /** 着払い送料の通知日時 */
  cod_shipping_notified_at?: string | null
  /** 通知済み着払い送料 */
  cod_shipping_fee?: number | null
  /** 注文の ID（UUID。画面の注文番号は先頭の区切りを大文字にしたもの） */
  id: string
  /** お名前 */
  customer_name: string
  /** メールアドレス */
  customer_email: string
  /** 電話番号 */
  customer_phone: string | null
  /** 郵便番号 */
  postal_code: string
  /** 都道府県 */
  prefecture: string
  /** 市区町村 */
  city: string
  /** 番地・建物名 */
  address_line1: string
  /** 建物名・部屋番号 */
  address_line2: string | null
  /** 備考 */
  note: string | null
  /** 商品の小計（円） */
  subtotal: number
  /** 送料（円） */
  shipping_fee: number
  /** 合計（円） */
  total: number
  /** 状態（paid: 支払い済み・未発送 など） */
  status: string
  /** Square の決済 ID */
  square_payment_id: string | null
  /** 配送業者 */
  carrier: string | null
  /** 追跡番号（複数口は改行つなぎ。古いデータはカンマ・読点つなぎ。画面で splitTrackingNumbers で分ける） */
  tracking_number: string | null
  /** 注文した日時（ISO 形式） */
  created_at: string
  /** 使ったポイント（ポイント機能の導入前の注文では無い） */
  points_used?: number | null
  /** 付与したポイント（同上） */
  points_awarded?: number | null
}

/** 注文の明細 1 行 */
export interface OrderItem {
  /** 明細の ID */
  id: string
  /** 注文の ID */
  order_id: string
  /** 商品の ID（商品を消したあとは null） */
  product_id: string | null
  /** 注文したときの商品名 */
  product_name: string
  /** 注文したときの単価（円） */
  price: number
  /** 数量 */
  quantity: number
}

/** 注文と明細（管理画面の注文の詳細） */
export type OrderDetail = Order & { items: OrderItem[] }

/** 管理者が確認した配達日・引渡日の記録。 */
export interface FulfillmentDateEntry {
  date: string
  revision: number
  recorded_at: string
  recorded_by: string
  reason: string | null
}

/** 現在の記録と訂正履歴。 */
export interface FulfillmentDateResult {
  current: FulfillmentDateEntry | null
  history: FulfillmentDateEntry[]
}

/** 日付記録の更新内容。 */
export interface FulfillmentDatePayload {
  date: string
  expected_revision: number
  operation_id: string
  reason?: string | null
}
