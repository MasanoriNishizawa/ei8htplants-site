// AI チャットのモックの API（Q&A の管理・履歴・公開のチャットの返事）を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { notFound } from './common'
import type { ChatLog, ChatQA, ChatQABody } from '../../lib/api/api'

/** AI チャットのハンドラー */
export const chatHandlers = [
  // AI チャットの Q&A の一覧（?all=true なら無効も含む全件、無ければ有効なものだけ。表示順）
  http.get('/api/chat-qa', ({ request }) => {
    // 無効な Q&A も含めて返すかを決めるクエリ
    const all = new URL(request.url).searchParams.get('all') === 'true'
    /** 表示順に並べた Q&A */
    const sorted = [...store.chatQa].sort((a, b) => a.sort_order - b.sort_order)
    return HttpResponse.json(all ? sorted : sorted.filter((q) => q.enabled))
  }),

  // Q&A の追加（追加した行を返す）
  http.post('/api/chat-qa', async ({ request }) => {
    // 新しい Q&A の入力内容
    const body = (await request.json()) as ChatQABody
    // 応答とモックストアに登録する Q&A レコード
    const created: ChatQA = { ...body, id: newMockId('qa') }
    store.chatQa.push(created)
    return HttpResponse.json(created)
  }),

  // Q&A の更新（無ければ 404。更新後の行を返す）
  http.patch('/api/chat-qa/:id', async ({ params, request }) => {
    // 更新対象の Q&A が並んでいる位置
    const idx = store.chatQa.findIndex((q) => q.id === params.id)
    if (idx < 0) return notFound()
    // 更新項目に既存 ID を付けた Q&A レコード
    store.chatQa[idx] = { ...((await request.json()) as ChatQABody), id: store.chatQa[idx].id }
    return HttpResponse.json(store.chatQa[idx])
  }),

  // Q&A の削除
  http.delete('/api/chat-qa/:id', ({ params }) => {
    store.chatQa = store.chatQa.filter((q) => q.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // AI チャットの履歴（管理画面。新しい順。モックの 1 件だけ）
  http.get('/api/chat-logs', () => {
    /** モックの履歴 */
    const logs: ChatLog[] = [
      { id: 'mock-log-1', user_message: '次のイベントはいつですか？', ai_reply: 'イベント一覧ページをご覧ください。（モックの返事）', ip_hash: null, created_at: '2026-10-01T10:00:00Z' },
    ]
    return HttpResponse.json(logs)
  }),

  // 公開の AI チャット（AI には接続せず、決まった返事を返す）
  http.post('/api/chat', () => {
    return HttpResponse.json({ reply: 'これはモックの返事です。（開発用のモックでは AI に接続しません）' })
  }),
]
