// お問い合わせのモックの API（公開ページからの送信、管理画面の一覧・既読・返信）を担当する
import { http, HttpResponse } from 'msw'
import { notFound } from './common'

/** お問い合わせの送信のハンドラー */
export const contactHandlers = [
  // お問い合わせの送信（何もせず成功を返す）
  http.post('/api/contact', () => {
    return HttpResponse.json({ ok: true })
  }),
]

/** 管理画面のお問い合わせのハンドラー（handlers.ts では読み物のハンドラーの後ろに並べる） */
export const contactAdminHandlers = [
  // お問い合わせの一覧（管理画面。空）
  http.get('/api/contacts', () => {
    return HttpResponse.json([])
  }),

  // お問い合わせの既読の切り替え（モックにはお問い合わせが無いので 404）
  http.patch('/api/contacts/:id', () => notFound()),

  // お問い合わせへの返信（何もせず成功を返す。メールは送らない）
  http.post('/api/contacts/:id/reply', () => {
    return HttpResponse.json({ ok: true })
  }),
]
