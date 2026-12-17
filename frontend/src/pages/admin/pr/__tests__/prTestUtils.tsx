/**
 * 広報ページのテストで共通に使う部品（テストの補助。テストケースは持たない）
 * - 認証を省略するため、各テストファイルの先頭で vi.mock('../../../../lib/devAuth', ...) する
 * - 状態・実行の履歴のテスト用データを作る
 */
import type { PrRun, PrStatusInfo } from '../../../../lib/api/api'
import { todayJst } from '../../../../lib/localDate'

/**
 * 実行の履歴 1 件を作る
 * @param over - 上書きする項目
 * @returns テスト用の実行
 */
export function makeRun(over: Partial<PrRun> = {}): PrRun {
  return {
    id: 'run-1', target_date: todayJst(), kind: 'auto', seq: 1, status: 'succeeded', attempt_no: 1,
    proposals_saved: 3, discarded_count: 1, discard_reasons: {}, brand_results: {}, gemini_calls: 4,
    input_tokens: 0, output_tokens: 0, error_summary: null,
    started_at: '2026-01-02T00:30:00Z', finished_at: '2026-01-02T00:31:00Z', created_at: '2026-01-02T00:30:00Z',
    ...over,
  }
}

/**
 * 広報の状態を作る（既定は鍵あり・残り 3 回）
 * @param over - 上書きする項目
 * @returns テスト用の状態
 */
export function makeInfo(over: Partial<PrStatusInfo> = {}): PrStatusInfo {
  return {
    configured: true, model: 'mock', month: todayJst().slice(0, 7), monthly_calls: 3, monthly_limit: 100, today: todayJst(),
    manual_used_today: 0, manual_limit: 3, manual_remaining_today: 3, has_proposals_today: true, proposals_today: 3,
    enabled_brands: ['ei8htplants', 'habitat-oides', 'hue'], latest_run: null,
    ...over,
  }
}
