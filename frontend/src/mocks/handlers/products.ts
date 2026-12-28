// 商品のモックの API（一覧・1 件・作成・更新・削除・一括公開・在庫）と、再入荷通知の API を担当する
import { http, HttpResponse } from 'msw'
import { newMockId, store } from '../state'
import { notFound, nowIso } from './common'
import type { Product, ProductBody, ProductBrand } from '../../lib/api/api'
// api.ts を経由せず apiTypes から値を読み込む（api.ts が先に読まれるとテストで devAuth のモックが効かなくなるため）
import { PRODUCT_BRANDS } from '../../lib/api/apiTypes'

/** 商品のハンドラー */
export const productHandlers = [
  // 商品の一覧（モックでは ?all=true の有無にかかわらず全件）
  // ?brand=<key> のときはそのブランドの商品だけ返す（未指定は全件）
  http.get('/api/products', ({ request }) => {
    // 絞り込むブランド（クエリに無ければ null。空文字のクエリも「付いている」ものとして扱う）
    const brand = new URL(request.url).searchParams.get('brand')
    // 3 つのブランド以外の値は本番と同じく 422 を返す
    if (brand !== null && !PRODUCT_BRANDS.includes(brand as ProductBrand)) return HttpResponse.json({ detail: 'invalid brand' }, { status: 422 })
    const rows = brand !== null ? store.products.filter((p) => (p.brands ?? []).includes(brand as ProductBrand)) : store.products
    return HttpResponse.json(rows)
  }),

  // 商品 1 件（無ければ 404）
  http.get('/api/products/:id', ({ params }) => {
    // パスの ID に一致する商品
    const product = store.products.find(p => p.id === params.id)
    if (!product) return new HttpResponse(null, { status: 404 })
    return HttpResponse.json(product)
  }),

  // 商品の作成（作成した行を返す）
  http.post('/api/products', async ({ request }) => {
    // 新商品の入力内容
    const body = (await request.json()) as ProductBody
    // 応答とモックストアに登録する商品レコード
    const created: Product = { ...body, brands: body.brands ?? ['ei8htplants'], id: newMockId('product'), description: body.description ?? null, created_at: nowIso(), shipping_size: body.shipping_size ?? 60 }
    store.products.push(created)
    return HttpResponse.json(created)
  }),

  // 商品の更新（無ければ 404。更新後の行を返す）
  http.put('/api/products/:id', async ({ params, request }) => {
    // 更新対象の商品が並んでいる位置
    const idx = store.products.findIndex((p) => p.id === params.id)
    if (idx < 0) return notFound()
    // フォームから送られた商品情報
    const body = (await request.json()) as ProductBody
    store.products[idx] = { ...store.products[idx], ...body, description: body.description ?? null }
    return HttpResponse.json(store.products[idx])
  }),

  // 商品の削除
  http.delete('/api/products/:id', ({ params }) => {
    store.products = store.products.filter((p) => p.id !== params.id)
    return HttpResponse.json({ ok: true })
  }),

  // 商品の公開・非公開の一括設定（公開状態だけを変える。見つからない ID は missing_ids で返す）
  http.patch('/api/products/bulk-publish', async ({ request }) => {
    // 対象の ID と設定する公開状態
    const { ids, is_published } = (await request.json()) as { ids: string[]; is_published: boolean }
    // 更新した商品の行
    const products: Product[] = []
    // 見つからなかった ID
    const missing_ids: string[] = []
    for (const id of ids) {
      const idx = store.products.findIndex((p) => p.id === id)
      if (idx < 0) { missing_ids.push(id); continue }
      store.products[idx] = { ...store.products[idx], is_published }
      products.push(store.products[idx])
    }
    return HttpResponse.json({ products, missing_ids })
  }),

  // 商品の在庫の変更（無ければ 404。更新後の行を返す）
  http.patch('/api/products/:id/stock', async ({ params, request }) => {
    // 在庫数を変更する商品が並んでいる位置
    const idx = store.products.findIndex((p) => p.id === params.id)
    if (idx < 0) return notFound()
    // 更新後の在庫数
    const { stock } = (await request.json()) as { stock: number }
    store.products[idx] = { ...store.products[idx], stock }
    return HttpResponse.json(store.products[idx])
  }),
]

/** 再入荷通知のハンドラー（handlers.ts では送料のハンドラーの後ろに並べる） */
export const restockHandlers = [
  // 再入荷通知の登録（保存はせず成功を返す。メールアドレスの形式が明らかに違うときは 422）
  http.post('/api/restock-subscriptions', async ({ request }) => {
    /** 再入荷通知フォームから送られた内容 */
    const body = (await request.json()) as { product_id?: string; email?: string }
    if (!body.product_id || !body.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) {
      return HttpResponse.json({ detail: 'invalid email' }, { status: 422 })
    }
    return HttpResponse.json({ ok: true })
  }),

  // 再入荷通知の確認（token が 'valid' なら成功、それ以外（'invalid' など）は 404）
  http.post('/api/restock-subscriptions/confirm', async ({ request }) => {
    /** 確認ページから送られた token */
    const body = (await request.json()) as { token?: string }
    if (body.token === 'valid') return HttpResponse.json({ ok: true, product_name: 'モックの鉢' })
    return notFound()
  }),
]
