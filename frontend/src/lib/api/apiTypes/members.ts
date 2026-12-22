// 会員 API（/api/members/me...）と管理者の会員 API（/api/admin/members...）の型。
// 正は backend/app/routes/members.py

/** 会員情報の 8 項目（注文 API の列名・長さに合わせている。name → 注文の customer_name、phone → customer_phone） */
export interface MemberProfileFields {
  /** 氏名（100 文字まで） */
  name: string | null
  /** フリガナ（100 文字まで） */
  name_kana: string | null
  /** 電話番号（30 文字まで） */
  phone: string | null
  /** 郵便番号（10 文字まで） */
  postal_code: string | null
  /** 都道府県（10 文字まで） */
  prefecture: string | null
  /** 市区町村（100 文字まで） */
  city: string | null
  /** 番地（200 文字まで） */
  address_line1: string | null
  /** 建物名・部屋番号（200 文字まで） */
  address_line2: string | null
}

/** 会員情報の項目名（画面の入力欄・更新の本文で使う） */
export type MemberProfileField = keyof MemberProfileFields

/** 会員情報の応答（GET /members/me・initialize・PATCH の応答） */
export interface MemberProfile extends MemberProfileFields {
  /** ログインのメールアドレス（Supabase Auth のもの。画面では変更しない） */
  email: string | null
  /** 会員登録（members の行の作成）の日時 */
  created_at: string | null
  /** 会員情報を最後に更新した日時（次の PATCH の expected_updated_at にそのまま送る） */
  updated_at: string | null
}

/**
 * 会員情報の更新（PATCH /members/me）の本文。送った項目だけ更新し、空文字は「消す」。
 * expected_updated_at は GET で受け取った updated_at をそのまま送る（別の画面で先に更新されていたら 409 member_conflict）
 */
export type MemberProfilePatch = Partial<Record<MemberProfileField, string>> & {
  /** 読み込んだときの updated_at（必須） */
  expected_updated_at: string | null
}

/** 購入履歴の明細 1 行 */
export interface MemberOrderItem {
  /** 商品名（注文のときの名前） */
  product_name: string
  /** 単価（円） */
  price: number
  /** 数量 */
  quantity: number
}

/** 購入履歴の概要（一覧の 1 件） */
export interface MemberOrderSummary {
  /** 注文 ID */
  id: string
  /** 画面に出す注文番号 */
  order_no: string
  /** 注文日時 */
  created_at: string
  /** 注文の状態（paid・shipped・delivered・cancelled） */
  status: string
  /** 商品の小計（円） */
  subtotal: number
  /** 送料（円） */
  shipping_fee: number
  /** 合計（円） */
  total: number
  /** 受け取り方法（standard・combined・event） */
  delivery_method: string | null
  /** イベント受け取りのイベント名 */
  event_name: string | null
  /** 明細 */
  items: MemberOrderItem[]
}

/** 購入履歴の一覧の応答（GET /members/me/orders?page=） */
export interface MemberOrderList {
  /** 1 ページ分の注文（新しい順） */
  items: MemberOrderSummary[]
  /** 全件数 */
  total: number
  /** ページ番号（1 から） */
  page: number
  /** 1 ページの件数 */
  page_size: number
}

/** 購入履歴の詳細（GET /members/me/orders/{order_id}） */
export interface MemberOrderDetail extends MemberOrderSummary {
  /** イベント受け取りの引換番号 */
  pickup_code: string | null
  /** まとめて発送（着払い）の実際の送料（発送後に分かる） */
  cod_shipping_fee: number | null
  /** 配送会社 */
  carrier: string | null
  /** お問い合わせ番号 */
  tracking_number: string | null
  /** 配送状況を確かめる URL */
  tracking_url: string | null
  /** お名前 */
  customer_name: string | null
  /** メールアドレス */
  customer_email: string | null
  /** 電話番号 */
  customer_phone: string | null
  /** 郵便番号 */
  postal_code: string | null
  /** 都道府県 */
  prefecture: string | null
  /** 市区町村 */
  city: string | null
  /** 番地 */
  address_line1: string | null
  /** 建物名・部屋番号 */
  address_line2: string | null
  /** 備考 */
  note: string | null
}

/** 会員証の一時トークンの応答（POST /members/me/card-token） */
export interface MemberCardToken {
  /** QR に入れる文字列（乱数だけ。会員 ID・メール・名前は入らない） */
  token: string
  /** 有効期限（ISO 形式・UTC） */
  expires_at: string
  /** 有効期限までの秒数（300） */
  ttl_seconds: number
}

/** 退会の応答（POST /members/me/withdraw） */
export interface MemberWithdrawResult {
  /** 退会できたら true */
  withdrawn: boolean
}

/** 会員 API の 4xx の detail（{code, message}） */
export interface MemberErrorDetail {
  /** 機械が読む識別子（email_not_confirmed・admin_account・member_not_initialized・member_withdrawn・member_conflict など） */
  code: string
  /** 説明（日本語） */
  message: string
}

/** 管理画面の会員一覧の 1 行 */
export interface AdminMemberListItem {
  /** 会員のユーザー ID */
  user_id: string
  /** メールアドレス */
  email: string | null
  /** 氏名 */
  name: string | null
  /** フリガナ */
  name_kana: string | null
  /** 会員登録の日時 */
  created_at: string | null
  /** 注文数（キャンセルを除く） */
  order_count: number | null
  /** 最終購入日時（キャンセルを除く） */
  last_order_at: string | null
}

/** 管理画面の会員一覧の検索（POST /admin/members/search）の本文 */
export interface AdminMemberSearchBody {
  /** 検索語（メール・氏名・フリガナの部分一致。空なら全件） */
  q: string
  /** ページ番号（1 から） */
  page: number
}

/** 管理画面の会員一覧の応答 */
export interface AdminMemberList {
  /** 1 ページ分の会員（登録の新しい順） */
  items: AdminMemberListItem[]
  /** 検索条件に合う全件数 */
  total: number
  /** ページ番号 */
  page: number
  /** 1 ページの件数 */
  page_size: number
}

/** 管理画面の会員詳細の会員情報 */
export interface AdminMemberInfo extends MemberProfileFields {
  /** 会員のユーザー ID */
  user_id: string
  /** メールアドレス（退会で Auth のユーザーを消したあとは null） */
  email: string | null
  /** メール確認の日時 */
  email_confirmed_at: string | null
  /** 最終ログインの日時 */
  last_sign_in_at: string | null
  /** 会員登録の日時 */
  created_at: string | null
  /** 会員情報の更新の日時 */
  updated_at: string | null
  /** 退会の日時（退会していなければ null） */
  withdrawn_at: string | null
}

/** 管理画面の会員詳細の注文 1 件 */
export interface AdminMemberOrder {
  /** 注文 ID */
  id: string
  /** 注文番号 */
  order_no: string | null
  /** 注文日時 */
  created_at: string
  /** 注文の状態 */
  status: string
  /** 合計（円） */
  total: number
  /** 受け取り方法 */
  delivery_method: string | null
  /** イベント受け取りのイベント名 */
  event_name: string | null
}

/** 管理画面の会員詳細の応答（GET /admin/members/{user_id}） */
export interface AdminMemberDetail {
  /** 会員情報 */
  member: AdminMemberInfo
  /** 注文（新しい順・最大 200 件） */
  orders: AdminMemberOrder[]
}

/** 退会の削除待ちの件数（GET /admin/members/deletions） */
export interface AdminMemberDeletions {
  /** Supabase Auth のユーザー削除が済んでいない件数 */
  pending: number
}

/** 退会の削除の再試行の結果（POST /admin/members/deletions/retry） */
export interface AdminMemberDeletionRetryResult {
  /** 試した件数 */
  processed: number
  /** 済んだ件数 */
  done: number
  /** 失敗した件数 */
  failed: number
  /** 管理者として登録されているので飛ばした件数 */
  skipped: number
  /** まだ残っている件数（数えられなければ null） */
  remaining: number | null
}

/** ポイント残高と有効期限（準備中の参照 API）。 */
export interface MemberPoints {
  /** 残高（ポイント） */
  balance: number
  /** 有効期限。未設定なら null */
  expires_at: string | null
}
