import type { Product, ProductBulkPublishResult, ProductBody, ProductUpdateBody, ProductBrand } from '../apiTypes'
import type { JsonRequest, AuthJsonRequest } from './requestTypes'

/**
 * ショップの商品領域の API 操作を作成する。通信と認証は api.ts の共通関数へ委ねる。
 * 1. 公開一覧と商品詳細は認証不要の request を使う
 * 2. 管理一覧と作成・更新・削除・在庫変更は認証付き authRequest を使う
 * 3. 既存の URL・HTTP メソッド・JSON 本文・応答型を保って操作を返す
 * @param request - 認証不要の共通 JSON リクエスト
 * @param authRequest - 認証付きの共通 JSON リクエスト
 * @param tryAuthRequest - ログイン中ならトークンを付け、未ログインなら認証なしで送る共通 JSON リクエスト（管理者プレビュー用。省略時は request と同じ）
 * @returns api.products として公開する商品操作
 */
export function createProductsApi(request: JsonRequest, authRequest: AuthJsonRequest, tryAuthRequest: JsonRequest = request) {
  return {
    /**
     * 商品一覧を取得する。
     * 1. all が true なら認証付きで ?all=true を付けた一覧 URL を呼び出す
     * 2. それ以外は認証不要で公開商品一覧の URL を呼び出す
     * 3. brand を渡したときは ?brand=<key> を付け、そのブランドの商品だけを取得する（未指定は全件）
     * @param all - true なら非公開商品も含む全件を取得する
     * @param brand - 絞り込むブランド（省略すると全ブランドの商品）
     * @returns 商品一覧
     */
    list: (all = false, brand?: ProductBrand) => {
      /** 付けるクエリ文字列の項目（all・brand） */
      const query = new URLSearchParams()
      if (all) query.set('all', 'true')
      if (brand) query.set('brand', brand)
      /** クエリがあるときだけ付ける「?...」 */
      const qs = query.toString() ? `?${query.toString()}` : ''
      return all ? authRequest<Product[]>(`/products${qs}`) : request<Product[]>(`/products${qs}`)
    },
    /**
     * 商品を 1 件取得する。
     * 1. 受け取った ID を既存どおり URL に補間する
     * 2. preview が false なら認証不要の共通リクエストで商品詳細を取得する
     * 3. preview が true なら、cache: 'no-store' を付け、ログイン中はトークンを付けて取得する（管理者には非公開の商品も返る）。未ログインなら認証なしで取得する
     * @param id - 取得する商品の ID
     * @param preview - 管理者のプレビューとして取得するか（既定は false。公開ページでは Supabase を読み込まないよう、プレビュー時だけ認証を試す）
     * @param fresh - true ならブラウザ・CDN のキャッシュを使わず、必ずサーバーから取る（送料変更の 409 のあとの再取得用。既定は false）
     * @returns 商品
     */
    get: (id: string, preview = false, fresh = false) => preview
      // プレビューは公開時のキャッシュを使わず、毎回サーバーへ取りに行く（cache: 'no-store'）
      ? tryAuthRequest<Product>(`/products/${id}`, { cache: 'no-store' })
      : fresh
        // 最新の価格・発送サイズが必要なときは、キャッシュ（60/300 秒）を避けて取りに行く
        ? request<Product>(`/products/${id}`, { cache: 'no-store' })
        : request<Product>(`/products/${id}`),
    /**
     * 管理画面から商品を作成する。
     * 1. 商品本文を既存どおり JSON 文字列にする
     * 2. 認証付きで POST し、作成結果を返す
     * @param body - 作成する商品の内容
     * @returns 作成された商品
     */
    create: (body: ProductBody) =>
      authRequest<Product>('/products', { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 管理画面から商品を更新する。
     * 1. 受け取った ID を既存どおり URL に補間する
     * 2. 商品本文を JSON 文字列にし、認証付きで PUT する
     * @param id - 更新する商品の ID
     * @param body - 更新する商品の内容
     * @returns 更新された商品
     */
    update: (id: string, body: ProductUpdateBody) =>
      authRequest<Product>(`/products/${id}`, { method: 'PUT', body: JSON.stringify(body) }),
    /**
     * 管理画面から商品を削除する。
     * 1. 受け取った ID を既存どおり URL に補間する
     * 2. 認証付きで DELETE し、削除結果を返す
     * @param id - 削除する商品の ID
     * @returns 削除結果
     */
    delete: (id: string) =>
      authRequest<{ ok: boolean }>(`/products/${id}`, { method: 'DELETE' }),
    /**
     * 複数の商品の公開・非公開を一括で設定する（管理者のみ。ids は 1〜200 件）。
     * 1. { ids, is_published } を JSON 本文にする
     * 2. 認証付きで PATCH /products/bulk-publish を呼ぶ
     * @param ids - 対象の商品 ID
     * @param isPublished - true なら公開、false なら非公開にする
     * @returns 更新された商品の行と、見つからなかった ID
     */
    bulkPublish: (ids: string[], isPublished: boolean) =>
      authRequest<ProductBulkPublishResult>('/products/bulk-publish', { method: 'PATCH', body: JSON.stringify({ ids, is_published: isPublished }) }),
    /**
     * 管理画面から商品の在庫数を変更する。
     * 1. 在庫数を既存どおり { stock } の JSON 本文にする
     * 2. 商品 ID の在庫 URL へ認証付き PATCH を送り、更新後の商品を返す
     * @param id - 在庫数を変更する商品の ID
     * @param stock - 変更後の在庫数
     * @returns 在庫数を更新した商品
     */
    updateStock: (id: string, stock: number) =>
      authRequest<Product>(`/products/${id}/stock`, { method: 'PATCH', body: JSON.stringify({ stock }) }),
    /**
     * 売り切れ商品の再入荷通知を登録する（ログイン不要）。
     * 1. 商品 ID・メールアドレス・表示言語を JSON 本文にする
     * 2. 認証不要で POST /restock-subscriptions を呼び、{ ok } を返す
     * @param body - 商品 ID・メールアドレス・通知メールの言語
     * @returns 登録結果
     */
    subscribeRestock: (body: { product_id: string; email: string; lang: 'ja' | 'en' }) =>
      request<{ ok: boolean }>('/restock-subscriptions', { method: 'POST', body: JSON.stringify(body) }),
    /**
     * 再入荷通知の確認リンク（メール内）の token を送り、登録を確定する（二重オプトインの最後の段階）。
     * 1. token を { token } の JSON 本文にする
     * 2. 認証不要で POST /restock-subscriptions/confirm を呼ぶ（GET では確定しない＝メールの先読み対策）
     * 無効・期限切れの token はバックエンドが 404 を返し、ここでは例外になる
     * @param token - 確認メールのリンクに付いていた token
     * @returns 登録結果と、登録した商品の名前
     */
    confirmRestock: (token: string) =>
      request<{ ok: boolean; product_name: string }>('/restock-subscriptions/confirm', { method: 'POST', body: JSON.stringify({ token }) }),
  }
}
