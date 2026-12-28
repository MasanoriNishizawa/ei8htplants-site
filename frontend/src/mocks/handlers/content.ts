// 読み物のモックの API（ジャーナルの記事・コラボレーション・メディア出演の一覧と追加・変更・削除）を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { notFound, nowIso } from './common'
import type { Article, ArticleBody, Collaboration, CollaborationPayload, MediaAppearance, MediaAppearanceBody } from '../../lib/api/api'

/** 記事・コラボレーション・メディア出演のハンドラー */
export const contentHandlers = [
  // ジャーナルの記事の一覧（?all=true なら非公開も含む全件、無ければ公開中だけ）
  http.get('/api/articles', ({ request }) => {
    // 公開状態で絞るかを指定するクエリ
    const all = new URL(request.url).searchParams.get('all') === 'true'
    return HttpResponse.json(all ? store.articles : store.articles.filter((a) => a.is_published))
  }),

  // 記事 1 件（無ければ 404）
  http.get('/api/articles/:id', ({ params }) => {
    // パスの ID に一致する記事
    const article = store.articles.find((a) => a.id === params.id)
    if (!article) return notFound()
    return HttpResponse.json(article)
  }),

  // 記事の作成（作成した行を返す。公開にしたら公開日時を入れる）
  http.post('/api/articles', async ({ request }) => {
    // 新しい記事の入力内容
    const body = (await request.json()) as ArticleBody
    // 応答とモックストアに登録する記事レコード
    const created: Article = { ...body, id: newMockId('article'), content: body.content ?? null, published_at: body.is_published ? nowIso() : null, created_at: nowIso() }
    store.articles.push(created)
    return HttpResponse.json(created)
  }),

  // 記事の更新（無ければ 404。更新後の行を返す）
  http.put('/api/articles/:id', async ({ params, request }) => {
    // 更新対象の記事が並んでいる位置
    const idx = store.articles.findIndex((a) => a.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた記事の変更内容と、更新前の公開日時を引き継ぐ元レコード
    const body = (await request.json()) as ArticleBody
    // 公開日時などの既存値を引き継ぐ更新前の記事
    const prev = store.articles[idx]
    store.articles[idx] = { ...prev, ...body, content: body.content ?? null, published_at: body.is_published ? (prev.published_at ?? nowIso()) : prev.published_at }
    return HttpResponse.json(store.articles[idx])
  }),

  // 記事の削除
  http.delete('/api/articles/:id', ({ params }) => {
    store.articles = store.articles.filter((a) => a.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // コラボレーションの一覧
  http.get('/api/collaborations', () => {
    return HttpResponse.json(store.collaborations)
  }),

  // コラボレーションの追加（追加した行を返す）
  http.post('/api/collaborations', async ({ request }) => {
    // 新しいコラボレーションの入力内容
    const body = (await request.json()) as CollaborationPayload
    // 応答とモックストアに登録するコラボレーションレコード
    const created: Collaboration = {
      id: newMockId('collab'),
      title: body.title,
      partner_name: body.partner_name ?? null,
      description: body.description ?? null,
      video_url: body.video_url ?? null,
      image_url: body.image_url ?? null,
      event_date: body.event_date ?? null,
      display_order: store.collaborations.length,
      created_at: nowIso(),
    }
    store.collaborations.push(created)
    return HttpResponse.json(created)
  }),

  // コラボレーションの削除
  http.delete('/api/collaborations/:id', ({ params }) => {
    store.collaborations = store.collaborations.filter((c) => c.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // メディア出演の一覧
  http.get('/api/media-appearances', () => {
    return HttpResponse.json(store.media)
  }),

  // メディア出演の追加（追加した行を返す）
  http.post('/api/media-appearances', async ({ request }) => {
    // 新しいメディア掲載情報の入力内容
    const body = (await request.json()) as MediaAppearanceBody
    // 応答とモックストアに登録する掲載レコード
    const created: MediaAppearance = {
      id: newMockId('media'),
      title: body.title,
      youtube_url: body.youtube_url,
      description: body.description ?? null,
      published_at: body.published_at ?? null,
      display_order: body.display_order ?? 0,
      created_at: nowIso(),
    }
    store.media.unshift(created)
    return HttpResponse.json(created)
  }),

  // メディア出演の削除
  http.delete('/api/media-appearances/:id', ({ params }) => {
    store.media = store.media.filter((m) => m.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),
]
