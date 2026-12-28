// ギャラリーの写真と取扱店のモックの API（一覧・追加・変更・削除）を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { notFound } from './common'
import type { GalleryBody, GalleryImage, Stockist, StockistBody } from '../../lib/api/api'

/** ギャラリー・取扱店のハンドラー */
export const galleryStockistHandlers = [
  // 公開ギャラリー。?brand= があれば、そのブランドの値と完全に一致する写真だけを返す
  http.get('/api/gallery', ({ request }) => {
    // ブランドの絞り込みにも使うリクエスト URL
    const url = new URL(request.url)
    // 絞り込むブランドの値（無ければ全部）
    const brand = url.searchParams.get('brand')
    // 指定ブランドで絞り込んだ写真、または写真全件
    const data = brand
      ? store.gallery.filter(g => g.brand === brand)
      : store.gallery
    return HttpResponse.json(data)
  }),

  // ギャラリーの写真の追加（本番と同じく、追加した行を返す。表示順は末尾）
  http.post('/api/gallery', async ({ request }) => {
    // 新しい写真の入力内容
    const body = (await request.json()) as GalleryBody
    // 応答とモックストアに登録する写真レコード
    const created: GalleryImage = { id: newMockId('gallery'), url: body.url, alt: body.alt ?? null, brand: body.brand ?? null, display_order: store.gallery.length + 1 }
    store.gallery.push(created)
    return HttpResponse.json(created)
  }),

  // ギャラリーの表示順の変更（無ければ 404）
  http.patch('/api/gallery/:id', async ({ params, request }) => {
    // 変更対象の写真が並んでいる位置
    const idx = store.gallery.findIndex((g) => g.id === params.id)
    if (idx < 0) return notFound()
    // 新しい表示順
    const { display_order } = (await request.json()) as { display_order: number }
    store.gallery[idx] = { ...store.gallery[idx], display_order }
    return HttpResponse.json(store.gallery[idx])
  }),

  // ギャラリーの写真の削除
  http.delete('/api/gallery/:id', ({ params }) => {
    store.gallery = store.gallery.filter((g) => g.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 取扱店の一覧
  http.get('/api/stockists', () => {
    return HttpResponse.json(store.stockists)
  }),

  // 取扱店の追加（追加した行を返す）
  http.post('/api/stockists', async ({ request }) => {
    // フォームから送られた取扱店の項目
    const body = (await request.json()) as StockistBody
    // 応答とモックストアに登録する取扱店レコード
    const created: Stockist = { id: newMockId('stockist'), name: body.name, area: body.area ?? null, address: body.address ?? null, url: body.url ?? null, brands: body.brands ?? [] }
    store.stockists.push(created)
    return HttpResponse.json(created)
  }),

  // 取扱店の更新（無ければ 404。更新後の行を返す）
  http.patch('/api/stockists/:id', async ({ params, request }) => {
    // 更新対象の取扱店が並んでいる位置
    const idx = store.stockists.findIndex((x) => x.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた変更内容
    const body = (await request.json()) as StockistBody
    store.stockists[idx] = { ...store.stockists[idx], ...body, brands: body.brands ?? store.stockists[idx].brands }
    return HttpResponse.json(store.stockists[idx])
  }),

  // 取扱店の削除
  http.delete('/api/stockists/:id', ({ params }) => {
    store.stockists = store.stockists.filter((x) => x.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),
]
