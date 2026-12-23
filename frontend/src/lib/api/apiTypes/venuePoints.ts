// 会場でのポイント付与（管理画面の「会場ポイント」）の API の型。backend/app/routes/venue_points.py の応答と合わせる。

/** 確認の応答で、付与を止める理由（target_admin=管理者のアカウント・self_grant=自分自身・points_disabled=ポイント機能が停止中・zero_points=付与率が 0% で付与できない） */
export type VenueBlockedReason = 'target_admin' | 'self_grant' | 'points_disabled' | 'zero_points'

/** 直近 10 分以内の会場での付与 1 件（二重付与の警告に使う） */
export interface VenueRecentGrant {
  /** 付与の日時（ISO 形式） */
  created_at: string
  /** 購入金額（円） */
  amount_yen: number
  /** 使ったポイント（0 なら使用なし。古い応答では無いことがある） */
  used_points?: number
  /** 付与したポイント */
  points: number
  /** 取り消し済みか */
  revoked: boolean
}

/** 会員証の QR の確認の応答（POST /admin/venue-points/resolve） */
export interface VenueResolveResult {
  /** 会員の表示名（頭 1 文字＋伏せ字。例: 山＊＊） */
  display_name: string
  /** 現在の残高（ポイント） */
  balance: number
  /** トークンの残り秒数 */
  ttl_seconds: number
  /** この QR に結びついた、会員が選んだ使用ポイント（0 なら付与のみ。管理者は変えられない） */
  use_points: number
  /** ポイント機能が ON か */
  enabled: boolean
  /** 付与率（100 = 1%） */
  rate_bp: number
  /** 付与ポイントが 1 以上になる最小の購入金額（円）。付与率が 0% で付与できないときは null */
  min_amount_yen: number | null
  /** 1 回の金額の上限（円） */
  max_amount_yen: number
  /** 付与してよいか */
  grantable: boolean
  /** 付与できない理由（付与できるなら null） */
  blocked_reason: VenueBlockedReason | null
  /** 付与できない理由の文言（付与できるなら null） */
  blocked_message: string | null
  /** 直近 10 分の会場での付与 */
  recent: VenueRecentGrant[]
}

/** 付与（と使用）の本文（POST /admin/venue-points/grant） */
export interface VenueGrantBody {
  /** QR から読み取ったトークン */
  token: string
  /** 購入金額（円。1〜100000 の整数） */
  amount_yen: number
  /** QR に結びついた使用ポイント（確認の応答の use_points をそのまま送る。サーバーが QR の値と照らし合わせる） */
  used_points: number
  /** 画面が見せた付与ポイント（floor((amount_yen − used_points) × rate_bp / 10000)） */
  expected_points: number
  /** 付与の操作ごとの UUID（再送では同じ値） */
  operation_id: string
  /** イベントの ID（任意） */
  event_id?: string
}

/** 付与の結果 */
export interface VenueGrantResult {
  /** applied=付与した / duplicate=同じ操作がすでに済んでいた */
  result: 'applied' | 'duplicate'
  /** 付与したポイント */
  points: number
  /** 使ったポイント（duplicate のときは記録された値） */
  used_points: number
  /** 使用と付与のあとの残高（duplicate で会員が退会済みのときは null） */
  balance: number | null
  /** 付与の記録の ID */
  grant_id: string
  /** 会員の表示名 */
  display_name: string
  /** 会員の名前の頭文字（任意。サーバーが返すときだけ） */
  name_initial?: string
}

/** 取り消しの結果 */
export interface VenueRevokeResult {
  /** revoked=取り消した / duplicate=すでに取り消し済み */
  result: 'revoked' | 'duplicate'
  /** 取り消したポイント */
  points_revoked: number
  /** 会員に戻した使用ポイント（使用を含む付与のとき。古い応答では無いことがある） */
  points_refunded?: number
  /** 取り消し後の残高（取得できないときは null） */
  balance: number | null
}

/** 付与の一覧の 1 件 */
export interface VenueGrantListItem {
  /** 付与の記録の ID */
  id: string
  /** 会員の表示名（頭 1 文字＋伏せ字） */
  display_name: string
  /** 会員が退会済みか */
  member_withdrawn: boolean
  /** 購入金額（円） */
  amount_yen: number
  /** 付与時の付与率（100 = 1%） */
  rate_bp: number
  /** 付与したポイント */
  points: number
  /** 使ったポイント（0 なら使用なし） */
  used_points: number
  /** 操作した管理者のユーザー ID */
  actor_id: string | null
  /** 自分の操作か */
  by_me: boolean
  /** イベントの ID */
  event_id: string | null
  /** 付与の日時（ISO 形式） */
  created_at: string
  /** 取り消し済みか */
  revoked: boolean
  /** 取り消しの日時 */
  revoked_at: string | null
  /** 取り消した管理者のユーザー ID */
  revoked_by: string | null
  /** 取り消しの理由 */
  revoke_reason: string | null
  /** いま取り消せるか（24 時間以内で、取り消し済みでない） */
  revocable: boolean
}

/** 付与の一覧の応答（GET /admin/venue-points?page=N） */
export interface VenueGrantList {
  /** 1 ページ分（新しい順） */
  items: VenueGrantListItem[]
  /** ページ番号（1 から） */
  page: number
  /** 1 ページの件数（20） */
  page_size: number
  /** 次のページがあるか */
  has_more: boolean
}
