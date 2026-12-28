// 管理画面の価格計算のモックの API（価格計算の記録・鉢の作家）を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { nowIso } from './common'
import type { PotArtist, PriceCalcEntry, PriceCalcEntryBody } from '../../lib/api/api'

/** 価格計算の記録・鉢の作家のハンドラー */
export const priceCalcHandlers = [
  // 価格計算の記録の一覧（/admin/price-calc 用。新しい順）
  http.get('/api/price-calc-entries', () => {
    return HttpResponse.json(store.priceCalc)
  }),

  // 価格計算の記録の追加（追加した行を返す）
  http.post('/api/price-calc-entries', async ({ request }) => {
    // 新しい価格計算記録の入力内容
    const body = (await request.json()) as PriceCalcEntryBody
    // mode は省略できる（本番の API と同じく、省略時は null で保存する）
    const created: PriceCalcEntry = { ...body, mode: body.mode ?? null, id: newMockId('price'), created_at: nowIso() }
    store.priceCalc.unshift(created)
    return HttpResponse.json(created)
  }),

  // 価格計算の記録の削除
  http.delete('/api/price-calc-entries/:id', ({ params }) => {
    store.priceCalc = store.priceCalc.filter((e) => e.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 鉢の作家の一覧（/admin/price-calc 用）
  http.get('/api/pot-artists', () => {
    return HttpResponse.json(store.potArtists)
  }),

  // 鉢の作家の追加（追加した行を返す）
  http.post('/api/pot-artists', async ({ request }) => {
    // 新しい作家の表示名
    const { name } = (await request.json()) as { name: string }
    // 応答とモックストアに登録する作家レコード
    const created: PotArtist = { id: newMockId('artist'), name, created_at: nowIso() }
    store.potArtists.push(created)
    return HttpResponse.json(created)
  }),

  // 鉢の作家の削除
  http.delete('/api/pot-artists/:id', ({ params }) => {
    store.potArtists = store.potArtists.filter((a) => a.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),
]
