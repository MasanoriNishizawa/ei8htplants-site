/** 広報の提案のチャンネル（発信先） */
export type PrChannel = 'instagram' | 'x' | 'threads' | 'article'

/** 広報の提案のブランド */
export type PrBrand = 'ei8htplants' | 'habitat-oides' | 'hue'

/** 広報の提案の状態（提案中・採用済み・却下・記事化済み） */
export type PrStatus = 'proposed' | 'adopted' | 'rejected' | 'drafted'

/** 提案の根拠として使った情報の参照 */
export interface PrSourceRef {
  /** 参照の種類（例: 'product'・'event'） */
  type: string
  /** 参照先の ID */
  id: string
}

/** AI が作った発信案 1 件 */
export interface PrProposal {
  /** 提案の ID */
  id: string
  /** 対象の日付（YYYY-MM-DD） */
  target_date: string
  /** チャンネル */
  channel: PrChannel
  /** ブランド */
  brand: PrBrand
  /** 題 */
  title: string
  /** 本文（記事は「## 見出し」の行と段落を空行で区切ったテキスト） */
  body: string
  /** ハッシュタグ（先頭の # なし） */
  hashtags: string[]
  /** 根拠（なぜこの案か） */
  rationale: string
  /** 根拠にした情報の参照 */
  source_refs: PrSourceRef[]
  /** 画像の案 */
  image_idea: string
  /** 話題の重複を見分けるキー */
  topic_key: string
  /** 状態 */
  status: PrStatus
  /** 却下の理由（却下以外は null） */
  reject_reason: string | null
  /** 管理者が編集したか */
  edited: boolean
  /** 記事の下書きにしたときの記事 ID（まだなら null） */
  article_id: string | null
  /** 作った実行の ID */
  run_id: string | null
  /** 作成した日時（ISO 形式） */
  created_at: string
  /** 更新した日時（ISO 形式） */
  updated_at: string
}

/** 提案の一覧の絞り込み条件（指定しない項目は送らない） */
export interface PrProposalFilter {
  /** 状態 */
  status?: PrStatus
  /** ブランド */
  brand?: PrBrand
  /** チャンネル */
  channel?: PrChannel
  /** 対象日（YYYY-MM-DD） */
  date?: string
}

/** 提案の編集で送る内容（1 つ以上を指定する） */
export interface PrProposalEditBody {
  /** 題 */
  title?: string
  /** 本文 */
  body?: string
  /** ハッシュタグ（# なし） */
  hashtags?: string[]
}

/** 記事の下書き化の結果 */
export interface PrMakeArticleResult {
  /** 作った（すでにあった）記事の ID */
  article_id: string
  /** 今回新しく作ったか（false ならすでに作成済み） */
  created: boolean
}

/** 提案の生成の入力 */
export interface PrGenerateBody {
  /** 操作ごとに画面が作る UUID（再送は同じ ID。二重生成を防ぐ） */
  request_id: string
  /** 作るブランド（省略で有効な全ブランド） */
  brands?: PrBrand[]
  /** 記事も作るか */
  include_article?: boolean
  /** 記事の案だけ作るか（true なら Instagram・X・Threads は作らず、include_article は見られない。既定 false） */
  articles_only?: boolean
  /** 今回書いてほしい内容（話題・切り口・伝えたいこと。500 文字まで。省略で AI が決める） */
  direction?: string
}

/** ブランドごとの生成結果 */
export interface PrBrandResult {
  /** ブランド */
  brand: string
  /** 結果の状態 */
  status?: string
  /** 保存した件数 */
  saved?: number
}

/** 提案の生成の結果 */
export interface PrGenerateResult {
  /** 全体の結果（成功・一部成功・重複した要求） */
  status: 'succeeded' | 'partial' | 'duplicate'
  /** 実行の ID */
  run_id: string
  /** 対象の日付 */
  target_date: string
  /** 保存した提案の数 */
  proposals_saved: number
  /** 条件に合わず捨てた数 */
  discarded_count: number
  /** 捨てた理由ごとの件数 */
  discard_reasons: Record<string, number>
  /** ブランドごとの結果 */
  brand_results: Record<string, string>
  /** 重複したときの、前の実行の状態 */
  previous_status?: string
}

/** 広報の実行の履歴 1 件 */
export interface PrRun {
  /** 実行の ID */
  id: string
  /** 対象の日付 */
  target_date: string
  /** 種類（自動・手動） */
  kind: string
  /** 同じ日の通し番号 */
  seq: number
  /** 状態 */
  status: string
  /** 試行の回数 */
  attempt_no: number
  /** 保存した提案の数 */
  proposals_saved: number
  /** 捨てた数 */
  discarded_count: number
  /** 捨てた理由ごとの件数 */
  discard_reasons: Record<string, number>
  /** ブランドごとの結果 */
  brand_results: Record<string, string>
  /** AI の呼び出し回数 */
  gemini_calls: number
  /** 入力のトークン数 */
  input_tokens: number
  /** 出力のトークン数 */
  output_tokens: number
  /** 失敗の概要（成功なら null） */
  error_summary: string | null
  /** 開始した日時 */
  started_at: string | null
  /** 終了した日時 */
  finished_at: string | null
  /** 作成した日時 */
  created_at: string
}

/** 広報の状態（GET /api/pr/status） */
export interface PrStatusInfo {
  /** 広報用の鍵が設定されているか */
  configured: boolean
  /** 使っているモデル名 */
  model: string
  /** 集計の月（YYYY-MM） */
  month: string
  /** 今月の呼び出し回数 */
  monthly_calls: number
  /** 今月の呼び出し回数の上限 */
  monthly_limit: number
  /** 今日の日付 */
  today: string
  /** 今日の手動生成の回数 */
  manual_used_today: number
  /** 今日の手動生成の上限 */
  manual_limit: number
  /** 今日の手動生成の残り */
  manual_remaining_today: number
  /** 今日の提案があるか */
  has_proposals_today: boolean
  /** 今日の提案の数 */
  proposals_today: number
  /** 有効なブランド */
  enabled_brands: string[]
  /** 直近の実行（無ければ null） */
  latest_run: PrRun | null
}
