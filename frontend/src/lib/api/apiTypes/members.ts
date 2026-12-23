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
  /** 使ったポイント（整数。古い注文など値が無いときは null） */
  points_used: number | null
  /** 付与されたポイント（整数。値が無いときは null） */
  points_awarded: number | null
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
  /** お問い合わせ番号（複数口なら 1 個口ごと。古い応答には無い） */
  tracking_numbers?: string[]
  /** tracking_numbers と同じ長さ・順番の確認 URL（無いものは null。古い応答には無い） */
  tracking_urls?: (string | null)[]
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
  /** 有効期限までの秒数（付与のみは 300、ポイントの使用つきは 120） */
  ttl_seconds: number
  /** この QR に結びついた、会場で使うポイント（0 なら付与のみ。100 の倍数） */
  use_points: number
}

/** 会員証の一時トークンの発行の本文（POST /members/me/card-token） */
export interface MemberCardTokenBody {
  /** 会場で使うポイント（0 なら付与のみ。100 の倍数・残高以下。省略は 0） */
  use_points: number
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

/** 会員本人のポイント残高と有効期限（GET /members/me/points） */
export interface MemberPoints {
  /** 残高（ポイント。負のこともある。期限切れは 0） */
  balance: number
  /** 有効期限。未設定なら null */
  expires_at: string | null
  /** ポイント機能が有効か（false なら購入画面はポイントの欄を出さない） */
  enabled: boolean
}

/** ポイント履歴の種類（kind）。DB と API が実際に返す 7 つ（hold=ご利用の確保・release=確保の取り消し・grant=付与・revoke=付与の取り消し・refund=ご利用分の返却・expire=有効期限切れ・adjust=調整・venue_grant=会場での付与・venue_revoke=会場での付与の取り消し・venue_use=会場でのポイント使用・venue_use_refund=会場でのポイント使用の戻し） */
export type PointKind = 'hold' | 'release' | 'grant' | 'revoke' | 'refund' | 'expire' | 'adjust' | 'venue_grant' | 'venue_revoke' | 'venue_use' | 'venue_use_refund'

/** 会員本人のポイント履歴の 1 件（理由・操作した管理者は含まれない） */
export interface MemberPointHistoryItem {
  /** 種類 */
  kind: PointKind
  /** 増減（増えるなら正、減るなら負） */
  delta: number
  /** この操作のあとの残高 */
  balance_after: number
  /** 日時（ISO 形式） */
  created_at: string
}

/** 会員本人のポイント履歴の応答（GET /members/me/points/history?page=N） */
export interface MemberPointHistory {
  /** 1 ページ分（新しい順） */
  items: MemberPointHistoryItem[]
  /** ページ番号（1 から） */
  page: number
  /** 1 ページの件数（20） */
  page_size: number
  /** 次のページがあるか */
  has_more: boolean
}

/** 管理画面で見る会員のポイント口座（GET /admin/members/{user_id}/points） */
export interface AdminMemberPoints {
  /** 残高（期限切れなら 0） */
  balance: number
  /** 有効期限。未設定なら null */
  expires_at: string | null
  /** 最後の購入日時。無ければ null */
  last_purchase_at: string | null
  /** 期限が切れているか */
  expired: boolean
}

/** 管理画面で見るポイント履歴の 1 件 */
export interface AdminPointHistoryItem {
  /** 台帳の ID */
  id: string | number
  /** 種類 */
  kind: PointKind
  /** 増減 */
  delta: number
  /** この操作のあとの残高 */
  balance_after: number
  /** 理由（手動調整のとき） */
  reason: string | null
  /** 操作した管理者のユーザー ID（システムの操作なら null） */
  actor_id: string | null
  /** 日時（ISO 形式） */
  created_at: string
}

/** 管理画面のポイント履歴の応答（GET /admin/members/{user_id}/points/history?page=N） */
export interface AdminPointHistory {
  /** 1 ページ分（新しい順） */
  items: AdminPointHistoryItem[]
  /** ページ番号（1 から） */
  page: number
  /** 1 ページの件数 */
  page_size: number
  /** 次のページがあるか */
  has_more: boolean
}

/** ポイントの手動調整の本文（POST /admin/members/{user_id}/points/adjust） */
export interface AdminPointAdjustBody {
  /** 増減の数（0 不可・絶対値 100000 まで。負なら減らす） */
  delta: number
  /** 理由（1〜200 文字。個人情報を書かない） */
  reason: string
  /** 画面が作る UUID（二度押し・再送で二重にならないよう、同じ操作では同じ値を送る） */
  operation_id: string
}

/** ポイントの手動調整の応答 */
export interface AdminPointAdjustResult {
  /** applied: 反映した / duplicate: 同じ operation_id で反映済み */
  result: 'applied' | 'duplicate'
  /** 反映後の残高 */
  balance: number
}

/** ポイント設定の変更履歴の 1 件 */
export interface PointRateHistoryItem {
  /** 付与率（100 = 1%） */
  rate_bp: number
  /** スイッチの状態 */
  enabled: boolean
  /** 変更した管理者のユーザー ID */
  changed_by: string | null
  /** 変更日時（ISO 形式） */
  changed_at: string
}

/** ポイント設定（GET /admin/points/settings） */
export interface PointSettings {
  /** ポイント機能のスイッチ */
  enabled: boolean
  /** 付与率（100 = 1%。0〜1000） */
  rate_bp: number
  /** 最終更新日時 */
  updated_at: string | null
  /** 最終更新した管理者のユーザー ID */
  updated_by: string | null
  /** 決済の途中でポイントを確保したままの件数 */
  held_count: number
  /** 変更履歴（最大 20 件） */
  history: PointRateHistoryItem[]
}

/** ポイントの概要（GET /admin/points/summary）。期限切れの口座は残高の集計に入らない。個人情報は含まない */
export interface AdminPointsSummary {
  /** 残高が正の会員の人数 */
  members_with_balance: number
  /** 発行済みの残高の合計（pt） */
  total_balance: number
  /** 30 日以内に期限が切れる分 */
  expiring_30d: {
    /** 対象の会員数 */
    members: number
    /** 対象のポイント合計 */
    points: number
  }
  /** 会場での付与の合計（pt） */
  venue_total_granted: number
  /** 会場での付与の購入金額の合計（円） */
  venue_total_amount_yen: number
  /** 会場で使われたポイントの合計（pt。取り消して戻した分は除く） */
  venue_total_used: number
  /** 残高がマイナスの会員数 */
  negative_members: number
}

/** ポイント設定の更新の本文（PUT /admin/points/settings。少なくとも 1 つ送る） */
export interface PointSettingsUpdate {
  /** 付与率（0〜1000） */
  rate_bp?: number
  /** スイッチ */
  enabled?: boolean
}

/** ポイント設定の更新の応答 */
export interface PointSettingsUpdateResult {
  /** 更新後のスイッチ */
  enabled: boolean
  /** 更新後の付与率 */
  rate_bp: number
  /** 確保したままの件数 */
  held_count: number
  /** OFF にして確保したままの件数があるときの警告文（無ければ null） */
  warning: string | null
}
