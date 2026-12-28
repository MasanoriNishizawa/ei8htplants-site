// どの機能にも属さないモックの API（管理者の確認・設計書の閲覧・モックに無い API の受け止め）を担当する
import { http, HttpResponse } from 'msw'
import { MOCK_DOC_CONTENTS, MOCK_DOC_TREE } from '../data'

/** 管理者の確認のハンドラー */
export const adminMeHandlers = [
  // 管理者の確認（管理画面に入るとき。モックでは常に管理者として 200 を返す）
  http.get('/api/admin/me', () => {
    return HttpResponse.json({ ok: true })
  }),
]

/** 設計書のハンドラー */
export const docsHandlers = [
  // 設計書の目次（管理画面「設計書」用）
  http.get('/api/docs/tree', () => {
    return HttpResponse.json(MOCK_DOC_TREE)
  }),

  // 設計書の本文。?path= のファイルを Markdown の文字列で返す（無ければ 404）
  http.get('/api/docs/content', ({ request }) => {
    // 本文取得のクエリを読む URL
    const url = new URL(request.url)
    // doc/ からのパス
    const path = url.searchParams.get('path') ?? ''
    // 指定されたパスに対応する Markdown 本文
    const content = MOCK_DOC_CONTENTS[path]
    if (!content) return new HttpResponse(null, { status: 404 })
    return new HttpResponse(content, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }),
]

/** モックに無い API を受け止めるハンドラー（必ず handlers.ts の一覧の最後に置く） */
export const fallbackHandlers = [
  // 上のどれにも当たらない /api/ の通信。開発用のモック（npm run mock）で本物のバックエンド（vite の中継先 8000）へ
  // 流れないよう、ここで止めて 501 を返す（モックに足りない API があれば、上にハンドラを足す）
  http.all('/api/*', ({ request }) => {
    return HttpResponse.json({ detail: `MSW のモックに無い API です: ${request.method} ${new URL(request.url).pathname}` }, { status: 501 })
  }),
]
