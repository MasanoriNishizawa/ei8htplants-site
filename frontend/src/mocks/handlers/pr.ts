// 管理画面「広報」のモックの API（提案の一覧・編集・採用・却下・記事の下書き化・生成・実行の履歴・状態）を担当する
import { http, HttpResponse } from 'msw'
import { todayJst } from '../../lib/localDate'
import { newMockId, store } from '../state'
import { notFound, nowIso } from './common'
import type { PrGenerateBody, PrProposalEditBody, PrStatusInfo } from '../../lib/api/api'

/** 広報のハンドラー */
export const prHandlers = [
  // 広報: 提案の一覧（status・brand・channel・date で絞る）
  http.get('/api/pr/proposals', ({ request }) => {
    // 絞り込みのクエリ
    const q = new URL(request.url).searchParams
    return HttpResponse.json(store.prProposals.filter((p) =>
      (!q.get('status') || p.status === q.get('status'))
      && (!q.get('brand') || p.brand === q.get('brand'))
      && (!q.get('channel') || p.channel === q.get('channel'))
      && (!q.get('date') || p.target_date === q.get('date'))))
  }),

  // 広報: 提案の編集（無ければ 404。記事化済みは 409）
  http.patch('/api/pr/proposals/:id', async ({ params, request }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    if (target.status === 'drafted') return HttpResponse.json({ detail: '記事の下書きにした案は編集できません' }, { status: 409 })
    // 送られた変更内容
    const body = (await request.json()) as PrProposalEditBody
    Object.assign(target, body, { edited: true, updated_at: nowIso() })
    return HttpResponse.json(target)
  }),

  // 広報: 採用
  http.post('/api/pr/proposals/:id/adopt', ({ params }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    target.status = 'adopted'
    return HttpResponse.json(target)
  }),

  // 広報: 却下
  http.post('/api/pr/proposals/:id/reject', async ({ params, request }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    // 送られた理由
    const body = (await request.json()) as { reason?: string }
    target.status = 'rejected'
    target.reject_reason = body.reason ?? null
    return HttpResponse.json(target)
  }),

  // 広報: 記事の下書き化（記事以外は 400。2 回目は created=false）
  http.post('/api/pr/proposals/:id/make-article', ({ params }) => {
    // 対象の提案
    const target = store.prProposals.find((p) => p.id === params.id)
    if (!target) return notFound()
    if (target.channel !== 'article') return HttpResponse.json({ detail: '記事の案ではありません' }, { status: 400 })
    if (target.article_id) return HttpResponse.json({ article_id: target.article_id, created: false })
    target.article_id = newMockId('article')
    target.status = 'drafted'
    return HttpResponse.json({ article_id: target.article_id, created: true })
  }),

  // 広報: 提案の生成（保存した件数だけ返す簡易版。実行の履歴にも足す）
  http.post('/api/pr/generate', async ({ request }) => {
    // 送られた入力
    const body = (await request.json()) as PrGenerateBody
    // 実行の ID
    const runId = newMockId('run')
    store.prRuns.unshift({
      id: runId, target_date: todayJst(), kind: 'manual', seq: store.prRuns.length + 1, status: 'succeeded', attempt_no: 1,
      proposals_saved: 1, discarded_count: 0, discard_reasons: {}, brand_results: {}, gemini_calls: 1, input_tokens: 0,
      output_tokens: 0, error_summary: null, started_at: nowIso(), finished_at: nowIso(), created_at: nowIso(),
    })
    store.prProposals.push({
      id: newMockId('pr'), target_date: todayJst(), channel: body.articles_only ? 'article' : 'threads', brand: body.brands?.[0] ?? 'hue', title: '追加の案',
      body: body.articles_only ? '記事だけの案です。' : 'もう一案です。', hashtags: [], rationale: '手動で作成', source_refs: [], image_idea: '', topic_key: '',
      status: 'proposed', reject_reason: null, edited: false, article_id: null, run_id: runId, created_at: nowIso(), updated_at: nowIso(),
    })
    return HttpResponse.json({
      status: 'succeeded', run_id: runId, target_date: todayJst(), proposals_saved: 1, discarded_count: 0, discard_reasons: {}, brand_results: {},
    })
  }),

  // 広報: 実行の履歴
  http.get('/api/pr/runs', () => HttpResponse.json(store.prRuns)),

  // 広報: 状態
  http.get('/api/pr/status', () => {
    // 今日の提案の数
    const today = store.prProposals.filter((p) => p.target_date === todayJst()).length
    // 返す状態
    const info: PrStatusInfo = {
      configured: true, model: 'mock', month: todayJst().slice(0, 7), monthly_calls: 3, monthly_limit: 100, today: todayJst(),
      manual_used_today: 0, manual_limit: 3, manual_remaining_today: 3, has_proposals_today: today > 0, proposals_today: today,
      enabled_brands: ['ei8htplants', 'habitat-oides', 'hue'], latest_run: store.prRuns[0] ?? null,
    }
    return HttpResponse.json(info)
  }),
]
