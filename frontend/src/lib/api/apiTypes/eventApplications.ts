/** 応募の状態（applied = 応募中、accepted = 出店確定、rejected = 落選） */
export type EventApplicationStatus = 'applied' | 'accepted' | 'rejected'

/** イベントの応募 1 件（管理画面「応募一覧」。API から受け取る形） */
export interface EventApplication {
  /** 応募の ID（UUID） */
  id: string
  /** イベント名 */
  name: string
  /** 開始日（YYYY-MM-DD） */
  start_date: string
  /** 終了日（YYYY-MM-DD。1 日だけなら null） */
  end_date: string | null
  /** 開催時間の文字（例: 10:00〜17:00） */
  time: string | null
  /** 会場名 */
  location: string
  /** 会場の住所 */
  address: string | null
  /** 出店料（円） */
  booth_fee: number | null
  /** ブースサイズ（例: 3m×3m） */
  booth_size: string | null
  /** 出店するブランド名の一覧 */
  brands: string[]
  /** 主催者の公式サイトの URL */
  official_url: string | null
  /** 応募の締切日（YYYY-MM-DD） */
  apply_deadline: string | null
  /** 結果の発表日（YYYY-MM-DD） */
  result_date: string | null
  /** メモ */
  notes: string | null
  /** 状態 */
  status: EventApplicationStatus
  /** 出店確定でできたイベントの ID（出店前は null） */
  event_id: string | null
  /** 作成日時 */
  created_at?: string
  /** 更新日時 */
  updated_at?: string
}

/** 応募の登録・更新で送る内容（状態とイベント ID は専用の操作で変えるので送らない） */
export interface EventApplicationBody {
  /** イベント名（必須） */
  name: string
  /** 開始日（必須） */
  start_date: string
  /** 終了日 */
  end_date?: string | null
  /** 開催時間の文字 */
  time?: string | null
  /** 会場名（必須） */
  location: string
  /** 会場の住所 */
  address?: string | null
  /** 出店料（円） */
  booth_fee?: number | null
  /** ブースサイズ */
  booth_size?: string | null
  /** 出店するブランド名 */
  brands: string[]
  /** 公式サイトの URL */
  official_url?: string | null
  /** 応募の締切日 */
  apply_deadline?: string | null
  /** 結果の発表日 */
  result_date?: string | null
  /** メモ */
  notes?: string | null
}

/** 「出店」操作（accept）の応答 */
export interface EventApplicationAcceptResult {
  /** 応募の ID */
  application_id: string
  /** 作られたイベントの ID（非公開で作られる） */
  event_id: string
  /** 更新後の応募 */
  application: EventApplication
}
