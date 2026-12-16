// api.ts の認証つきリクエスト（authRequest・upload・uploadVideo）が付けるトークンの分岐のテスト
//   1. Supabase のセッションあり → そのセッションの JWT を付ける
//   2. セッションなし + ログイン省略モード（SKIP_ADMIN_AUTH）→ ダミートークンを付ける
//   3. セッションなし + 通常 → fetch せずに「401 Unauthorized」を投げる
// supabase と devAuth はテストごとに値を切り替えられるようモックし、fetch はスパイで受けて送られたヘッダーを確かめる
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** テストごとに切り替えるモックの状態 */
const state = vi.hoisted(() => ({
  /** getSession が返すアクセストークン（null ならセッションなし） */
  token: null as string | null,
  /** SKIP_ADMIN_AUTH の値 */
  skip: false,
  /** supabase クライアント自体が無い（環境変数未設定）状態にするか */
  noClient: false,
}))

// supabase: state.token に応じてセッションを返す。state.noClient なら null（未設定）
vi.mock('../../supabase', () => ({
  get supabase() {
    if (state.noClient) return null
    return {
      auth: {
        getSession: async () => ({
          data: { session: state.token ? { access_token: state.token } : null },
        }),
      },
    }
  },
}))

// devAuth: SKIP_ADMIN_AUTH を state.skip で切り替える
vi.mock('../../devAuth', () => ({
  get SKIP_ADMIN_AUTH() { return state.skip },
  DEV_SKIP_AUTH_TOKEN: 'dev-skip-admin-auth',
}))

import { api } from '../api'

/** fetch のスパイ */
let fetchSpy: ReturnType<typeof vi.spyOn>

/**
 * n 回目の fetch 呼び出しで送られた Authorization ヘッダーを取り出す
 * @param n - 呼び出しの番号（0 始まり）
 * @returns Authorization ヘッダーの値
 */
function authHeaderOf(n = 0): string | undefined {
  const init = fetchSpy.mock.calls[n][1] as RequestInit
  const headers = init.headers as Record<string, string>
  return headers?.Authorization
}

describe('認証つきリクエストのトークン', () => {
  beforeEach(() => {
    // 1. 状態を初期化する
    state.token = null
    state.skip = false
    state.noClient = false
    // 2. fetch を差し替える（どの URL にも 200 と JSON を返す）
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    )
  })

  afterEach(() => {
    // fetch と各テスト内で作る FormData.append の spy を、成功・失敗に関わらず復元する。
    vi.restoreAllMocks()
  })

  it('セッションがあれば、その JWT を Authorization に付けて送る', async () => {
    state.token = 'real-jwt'
    await api.reserve.list()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(authHeaderOf()).toBe('Bearer real-jwt')
  })

  it('イベントの管理APIもセッションJWTをAuthorizationに付けて送る', async () => {
    state.token = 'event-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ event_id: 'ev-1', sales: 12000 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await api.events.getFinances('ev-1')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/events/ev-1/finances')
    expect(authHeaderOf()).toBe('Bearer event-admin-jwt')
  })

  it('イベントの公開APIはAuthorizationを付けずに送る', async () => {
    await api.events.list()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/events?past=false')
    expect(authHeaderOf()).toBeUndefined()
  })

  it('ギャラリーの管理APIはセッションJWTをAuthorizationに付けて送る', async () => {
    state.token = 'gallery-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({
        id: 'gallery-1',
        url: 'https://example.com/gallery.jpg',
        alt: '植物の写真',
        brand: 'hue',
        display_order: 3,
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await api.gallery.add({ url: 'https://example.com/gallery.jpg', alt: '植物の写真', brand: 'hue' })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/gallery')
    expect(authHeaderOf()).toBe('Bearer gallery-admin-jwt')
  })

  it('取扱店の管理APIはセッションJWTをAuthorizationに付けて送る', async () => {
    state.token = 'stockist-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({
        id: 'stockist-1',
        name: '植物店',
        area: '東京',
        address: '東京都',
        url: 'https://example.com',
        brands: ['hue'],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await api.stockists.add({ name: '植物店', area: '東京', address: '東京都', url: 'https://example.com', brands: ['hue'] })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/stockists')
    expect(authHeaderOf()).toBe('Bearer stockist-admin-jwt')
  })

  it('サイト画像の保存APIはセッションJWTをAuthorizationに付けて送る', async () => {
    state.token = 'site-asset-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ key: 'hue/hero image', url: 'https://example.com/hero.jpg' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await api.siteAssets.save('hue/hero image', 'https://example.com/hero.jpg')

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/site-assets/hue%2Fhero%20image')
    expect(authHeaderOf()).toBe('Bearer site-asset-admin-jwt')
  })

  it('FE-AG-15: チャット履歴の管理APIはセッションJWTをAuthorizationに付けて送る', async () => {
    state.token = 'chat-log-admin-jwt'

    await api.chatLogs.list()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/chat-logs')
    expect(authHeaderOf()).toBe('Bearer chat-log-admin-jwt')
  })

  it('FE-AG-16: チャット履歴の管理APIは通常モードでセッションが無いと送信せず401を投げる', async () => {
    await expect(api.chatLogs.list()).rejects.toThrow('401 Unauthorized')

    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('FE-AG-17: コラボレーションの公開一覧はAuthorizationを付けずに送る', async () => {
    await api.collaborations.list()

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/collaborations')
    expect(authHeaderOf()).toBeUndefined()
  })

  it('FE-AG-18: コラボレーションの管理追加APIはセッションJWTをAuthorizationに付ける', async () => {
    state.token = 'collaboration-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ id: 'collab-1', title: '植物と器の展示' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    await api.collaborations.add({ title: '植物と器の展示' })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/collaborations')
    expect(authHeaderOf()).toBe('Bearer collaboration-admin-jwt')
  })

  it('FE-AG-19: コラボレーションの管理削除APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 管理者セッションに設定するJWTを用意し、削除成功のJSONを返すようにする。
    state.token = 'collaboration-delete-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. コラボレーションの削除APIを実行する。
    await api.collaborations.delete('collab-1')

    // 3. 対象URLへ1回だけ送信し、セッションJWTを付けたことを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/collaborations/collab-1')
    expect(authHeaderOf()).toBe('Bearer collaboration-delete-admin-jwt')
  })

  it('FE-AG-20: メディア掲載の公開一覧はAuthorizationを付けずに送る', async () => {
    // 1. 公開一覧の応答を返すモックのまま、メディア掲載一覧を取得する。
    const result = await api.mediaAppearances.list()

    // 2. 公開一覧URLへ1回だけ送信し、認証ヘッダーを付けないことを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/media-appearances')
    expect(authHeaderOf()).toBeUndefined()
    expect(result).toEqual([])
  })

  it('FE-AG-21: メディア掲載の管理追加APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 管理者セッションのJWTと追加後に返るレコードを用意する。
    state.token = 'media-appearance-admin-jwt'
    const response = {
      id: 'media-1',
      title: '植物のある暮らし',
      youtube_url: 'https://www.youtube.com/watch?v=abcdefghijk',
      description: null,
      published_at: null,
      display_order: 0,
      created_at: '2026-10-30T00:00:00Z',
    }
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 管理画面向けの追加APIを実行する。
    const result = await api.mediaAppearances.add({
      title: response.title,
      youtube_url: response.youtube_url,
    })

    // 3. 追加URLへの送信にセッションJWTが使われ、応答が返ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/media-appearances')
    expect(authHeaderOf()).toBe('Bearer media-appearance-admin-jwt')
    expect(result).toEqual(response)
  })

  it('FE-AG-22: メディア掲載の管理削除APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 削除用の管理者JWTと、削除成功の応答を用意する。
    state.token = 'media-appearance-delete-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 指定したメディア掲載の削除APIを実行する。
    const result = await api.mediaAppearances.delete('media-2')

    // 3. 対象URLへのDELETEと、セッションJWT付きの送信を確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/media-appearances/media-2')
    expect((fetchSpy.mock.calls[0][1] as RequestInit).method).toBe('DELETE')
    expect(authHeaderOf()).toBe('Bearer media-appearance-delete-admin-jwt')
    expect(result).toEqual({ ok: true })
  })

  it('FE-AG-23: 設計書本文の取得APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 設計書本文の取得に使う管理者JWTとMarkdown応答を用意する。
    state.token = 'docs-content-admin-jwt'
    const markdown = '# API仕様\n\n設計書本文'
    fetchSpy.mockImplementation(async () => ({
      ok: true,
      text: async () => markdown,
    } as Response))

    // 2. 日本語の相対パスを指定して、認証付き本文APIを呼び出す。
    const path = '02_DD/仕様書.md'
    const result = await api.docs.content(path)

    // 3. エンコード済みURLへ1回だけ送信し、セッションJWTと本文を受け取ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/docs/content?path=${encodeURIComponent(path)}`)
    expect(authHeaderOf()).toBe('Bearer docs-content-admin-jwt')
    expect(result).toBe(markdown)
  })

  it('FE-AG-24: 設計書ツリーの取得APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 管理者セッションのJWTと、JSON形式の設計書ツリー応答を用意する。
    state.token = 'docs-tree-admin-jwt'
    /** ツリー取得後に画面へ渡されるフォルダーとファイルの一覧 */
    const tree = [{
      type: 'dir',
      name: '02_DD',
      path: '02_DD',
      children: [{ type: 'file', name: '仕様.md', path: '02_DD/仕様.md' }],
    }]
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(tree), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 認証が必要な設計書ツリーAPIを呼び出す。
    const result = await api.docs.tree()

    // 3. ツリーURLへ1回だけ送信し、JWT付きJSON応答を返すことを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/docs/tree')
    expect(authHeaderOf()).toBe('Bearer docs-tree-admin-jwt')
    expect(result).toEqual(tree)
  })

  it('FE-AG-25: 鉢作家の公開一覧はAuthorizationを付けずに送る', async () => {
    // 1. 空の一覧応答を使って公開APIから鉢作家一覧を取得する。
    const result = await api.potArtists.list()

    // 2. 公開一覧URLに1回だけ送信し、Authorizationが無いことを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/pot-artists')
    expect(authHeaderOf()).toBeUndefined()
    expect(result).toEqual([])
  })

  it('FE-AG-26: 鉢作家の追加APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 管理者JWTと追加成功時のJSON応答を用意する。
    state.token = 'pot-artist-add-admin-jwt'
    const artist = { id: 'artist-1', name: '山田陶房', created_at: '2026-10-30T00:00:00Z' }
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(artist), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 認証付きで鉢作家を追加する。
    const result = await api.potArtists.add(artist.name)

    // 3. POST先とBearer JWT、サーバーが返した登録結果を確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/pot-artists')
    expect(authHeaderOf()).toBe('Bearer pot-artist-add-admin-jwt')
    expect(result).toEqual(artist)
  })

  it('FE-AG-27: 鉢作家の削除APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 管理者JWTと削除成功のJSON応答を用意する。
    state.token = 'pot-artist-delete-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 指定したIDの鉢作家を認証付きで削除する。
    const id = 'artist-2'
    const result = await api.potArtists.delete(id)

    // 3. 削除URLとHTTPメソッド、Bearer JWTおよび成功応答を確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/pot-artists/${id}`)
    expect((fetchSpy.mock.calls[0][1] as RequestInit).method).toBe('DELETE')
    expect(authHeaderOf()).toBe('Bearer pot-artist-delete-admin-jwt')
    expect(result).toEqual({ ok: true })
  })

  it('FE-AG-28: 価格計算記録の一覧APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 一覧取得に使う管理者JWTと、JSON配列の応答を用意する。
    state.token = 'price-calc-list-admin-jwt'
    /** 認証付き一覧APIから返る価格計算記録 */
    const entries = [{
      id: 'price-1',
      brand: 'habitat',
      plant_name: 'アガベ チタノタ',
      pot_artist_name: null,
      cost: 1500,
      selling_price: 3800,
      mode: 'purchase',
      created_at: '2026-10-30T00:00:00Z',
    }]
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(entries), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 管理者向けの価格計算記録一覧を取得する。
    const result = await api.priceCalcEntries.list()

    // 3. 一覧URLへJWTを付けて1回送信し、レコード配列を返すことを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/price-calc-entries')
    expect(authHeaderOf()).toBe('Bearer price-calc-list-admin-jwt')
    expect(result).toEqual(entries)
  })

  it('FE-AG-29: 価格計算記録の追加APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 追加APIへ設定する管理者JWTと登録成功の応答を用意する。
    state.token = 'price-calc-add-admin-jwt'
    /** APIが保存後に返す価格計算記録 */
    const entry = {
      id: 'price-2',
      brand: 'habitat',
      plant_name: 'アガベ チタノタ',
      pot_artist_name: '山田陶房',
      cost: 1500,
      selling_price: 3800,
      mode: 'purchase',
      created_at: '2026-10-30T00:00:00Z',
    }
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(entry), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 価格計算の登録内容を認証付きで送信する。
    const result = await api.priceCalcEntries.add({
      brand: entry.brand,
      plant_name: entry.plant_name,
      pot_artist_name: entry.pot_artist_name,
      cost: entry.cost,
      selling_price: entry.selling_price,
      mode: 'purchase',
    })

    // 3. 追加URLへJWTを付けて送信し、登録されたレコードが返ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/price-calc-entries')
    expect(authHeaderOf()).toBe('Bearer price-calc-add-admin-jwt')
    expect(result).toEqual(entry)
  })

  it('FE-AG-30: 価格計算記録の削除APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 削除APIに使う管理者JWTと削除成功のJSON応答を用意する。
    state.token = 'price-calc-delete-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 指定した価格計算記録IDを認証付きで削除する。
    const id = 'price-3'
    const result = await api.priceCalcEntries.delete(id)

    // 3. 対象記録のURLへJWTを付けてDELETEし、成功応答を受け取ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/price-calc-entries/${id}`)
    expect((fetchSpy.mock.calls[0][1] as RequestInit).method).toBe('DELETE')
    expect(authHeaderOf()).toBe('Bearer price-calc-delete-admin-jwt')
    expect(result).toEqual({ ok: true })
  })

  it('FE-AG-31: チャットQ&A一覧APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 一覧APIで使う管理者JWTと、Q&A一覧のJSON応答を用意する。
    state.token = 'chat-qa-list-admin-jwt'
    /** 管理画面用一覧APIから返るQ&A配列 */
    const entries = [{
      id: 'qa-1',
      question: '水やりの頻度は？',
      answer: '土が乾いてから与えます。',
      sort_order: 1,
      enabled: true,
    }]
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(entries), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 管理画面向けの全Q&A一覧を認証付きで取得する。
    const result = await api.chatQa.list()

    // 3. all=trueの一覧URLへJWTを付けて送信し、Q&A配列を返すことを確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/chat-qa?all=true')
    expect(authHeaderOf()).toBe('Bearer chat-qa-list-admin-jwt')
    expect(result).toEqual(entries)
  })

  it('FE-AG-32: チャットQ&A追加APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 追加APIに使う管理者JWTと、登録成功のQ&A応答を用意する。
    state.token = 'chat-qa-add-admin-jwt'
    /** APIが登録後に返すQ&Aレコード */
    const entry = {
      id: 'qa-2',
      question: '冬の管理方法は？',
      answer: '水やりを控えます。',
      sort_order: 2,
      enabled: true,
    }
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(entry), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 管理者向けのQ&A追加APIを実行する。
    const result = await api.chatQa.add({
      question: entry.question,
      answer: entry.answer,
      sort_order: entry.sort_order,
      enabled: entry.enabled,
    })

    // 3. 追加URLへJWTを付けて送信し、登録結果が返ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/chat-qa')
    expect(authHeaderOf()).toBe('Bearer chat-qa-add-admin-jwt')
    expect(result).toEqual(entry)
  })

  it('FE-AG-33: チャットQ&A更新APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 更新APIに使う管理者JWTと更新後のQ&Aレコードを用意する。
    state.token = 'chat-qa-update-admin-jwt'
    /** 更新対象のQ&A識別子 */
    const id = 'Q&A/植物 質問'
    /** 更新APIが返すQ&Aレコード */
    const entry = {
      id,
      question: '冬の水やりは？',
      answer: '控えめにします。',
      sort_order: 3,
      enabled: false,
    }
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify(entry), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 指定IDのQ&Aを認証付きで更新する。
    const result = await api.chatQa.update(id, {
      question: entry.question,
      answer: entry.answer,
      sort_order: entry.sort_order,
      enabled: entry.enabled,
    })

    // 3. エンコード済みURLへJWTを付けて送信し、更新結果を受け取ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/chat-qa/${encodeURIComponent(id)}`)
    expect(authHeaderOf()).toBe('Bearer chat-qa-update-admin-jwt')
    expect(result).toEqual(entry)
  })

  it('FE-AG-34: チャットQ&A削除APIはセッションJWTをAuthorizationに付ける', async () => {
    // 1. 削除APIに使う管理者JWTと削除成功応答を用意する。
    state.token = 'chat-qa-delete-admin-jwt'
    /** 削除対象のQ&A識別子 */
    const id = 'Q&A/植物 質問'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. 指定IDのQ&Aを認証付きで削除する。
    const result = await api.chatQa.delete(id)

    // 3. エンコード済み削除URLへJWTを付けて送信し、成功結果を受け取ることを確かめる。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe(`/api/chat-qa/${encodeURIComponent(id)}`)
    expect((fetchSpy.mock.calls[0][1] as RequestInit).method).toBe('DELETE')
    expect(authHeaderOf()).toBe('Bearer chat-qa-delete-admin-jwt')
    expect(result).toEqual({ ok: true })
  })

  it('FE-AG-35: 記事の公開一覧と詳細はセッションが無くても認証なしで取得できる', async () => {
    // 1. 公開一覧には配列、記事詳細には1件の記事を返す。
    /** 公開記事の詳細APIから返る記事 */
    const articleResponse = { id: 'article-1', title: '植物と暮らす', is_published: true }
    fetchSpy.mockImplementation(async (input: RequestInfo | URL) =>
      new Response(JSON.stringify(input === '/api/articles' ? [] : articleResponse), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )

    // 2. セッションを設定せずに公開記事APIを取得する。
    const list = await api.articles.list()
    const article = await api.articles.get('article-1')

    // 3. 2つの公開URLが認証なしで呼ばれ、JSON応答が返ることを確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(2)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/articles')
    expect(fetchSpy.mock.calls[1][0]).toBe('/api/articles/article-1')
    expect(authHeaderOf(0)).toBeUndefined()
    expect(authHeaderOf(1)).toBeUndefined()
    expect(list).toEqual([])
    expect(article).toEqual(articleResponse)
  })

  it('FE-AG-36: 記事の管理用全件取得・作成・更新・削除はセッションJWTを付ける', async () => {
    // 1. 記事管理APIに使う管理者JWTと、JSON応答を用意する。
    state.token = 'article-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    /** 作成・更新で共通して送る記事本文 */
    const body = {
      title: '管理記事',
      content: null,
      image_urls: [],
      tags: [],
      product_ids: [],
      is_published: false,
      display_order: 1,
    }

    // 2. 管理画面が利用する4種類の認証付き記事操作を呼び出す。
    await api.articles.list(true)
    await api.articles.create(body)
    await api.articles.update('article-1', body)
    await api.articles.delete('article-1')

    // 3. 各操作が1回ずつ実行され、同じセッションJWTを付けることを確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(4)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/articles?all=true')
    expect(fetchSpy.mock.calls[1][0]).toBe('/api/articles')
    expect(fetchSpy.mock.calls[2][0]).toBe('/api/articles/article-1')
    expect(fetchSpy.mock.calls[3][0]).toBe('/api/articles/article-1')
    // 呼び出し位置ごとに同じ管理者JWTが付いていることを確認する。
    for (let callIndex = 0; callIndex < 4; callIndex += 1) {
      expect(authHeaderOf(callIndex)).toBe('Bearer article-admin-jwt')
    }
  })

  it('FE-AG-37: 記事の管理APIはセッションが無いとfetchせず401になる', async () => {
    // 1. 記事の作成・更新に使う最小の本文を用意する。
    /** 管理APIの呼び出しで利用する記事本文 */
    const body = {
      title: '管理記事',
      content: null,
      image_urls: [],
      tags: [],
      product_ids: [],
      is_published: false,
      display_order: 1,
    }

    // 2. セッションの無い通常モードで各管理操作が401を拒否することを確認する。
    await expect(api.articles.list(true)).rejects.toThrow('401 Unauthorized')
    await expect(api.articles.create(body)).rejects.toThrow('401 Unauthorized')
    await expect(api.articles.update('article-1', body)).rejects.toThrow('401 Unauthorized')
    await expect(api.articles.delete('article-1')).rejects.toThrow('401 Unauthorized')

    // 3. 認証に失敗した操作はAPIサーバーへ送信されないことを確かめる。
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('セッションがあれば、ログイン省略モードでもダミーではなく JWT を付ける', async () => {
    state.token = 'real-jwt'
    state.skip = true
    await api.contact.list()
    expect(authHeaderOf()).toBe('Bearer real-jwt')
  })

  it('セッションが無くログイン省略モードなら、ダミートークンを付けて送る', async () => {
    state.skip = true
    await api.reserve.list()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(authHeaderOf()).toBe('Bearer dev-skip-admin-auth')
  })

  it('supabase が未設定（null）でもログイン省略モードならダミートークンを付けて送る', async () => {
    state.noClient = true
    state.skip = true
    await api.orders.list()
    expect(authHeaderOf()).toBe('Bearer dev-skip-admin-auth')
  })

  it('セッションが無く通常モードなら、fetch せずに 401 Unauthorized を投げる', async () => {
    await expect(api.reserve.list()).rejects.toThrow('401 Unauthorized')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('supabase が未設定（null）で通常モードなら、fetch せずに 401 Unauthorized を投げる', async () => {
    state.noClient = true
    await expect(api.contact.list()).rejects.toThrow('401 Unauthorized')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('画像アップロード（upload）も同じ分岐: ログイン省略モードならダミートークンで送る', async () => {
    state.skip = true
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ url: 'https://example.com/a.jpg' }), { status: 200 })
    )
    const url = await api.upload(new File(['x'], 'a.jpg', { type: 'image/jpeg' }))
    expect(url).toBe('https://example.com/a.jpg')
    expect(authHeaderOf()).toBe('Bearer dev-skip-admin-auth')
  })

  it('画像アップロード（upload）はセッションなし・通常モードなら 401 を投げて送らない', async () => {
    await expect(api.upload(new File(['x'], 'a.jpg'))).rejects.toThrow('401 Unauthorized')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('FE-API-73: 画像アップロードは画像用URLへ元のFileを認証付きmultipartで送り公開URLを返す', async () => {
    // 1. 画像アップロードの応答URLと管理者セッションのJWTを用意する。
    state.token = 'image-upload-jwt'
    const file = new File(['画像データ'], 'leaf.jpg', { type: 'image/jpeg' })
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ url: 'https://example.com/leaf.jpg' }), { status: 200 })
    )

    // 2. FormData.append に同じ File オブジェクトが file 名で渡されることを記録し、統合APIを呼び出す。
    const appendSpy = vi.spyOn(FormData.prototype, 'append')
    const url = await api.upload(file)
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    const form = init.body as FormData

    // 3. パス・認証・multipartの送信契約と、返却された公開URLを確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/upload')
    expect(authHeaderOf()).toBe('Bearer image-upload-jwt')
    expect(init.method).toBe('POST')
    expect(appendSpy).toHaveBeenCalledWith('file', file)
    expect(form.get('file')).toMatchObject({ name: 'leaf.jpg', type: 'image/jpeg' })
    expect(init.headers).not.toHaveProperty('Content-Type')
    expect(url).toBe('https://example.com/leaf.jpg')
  })

  it('動画アップロード（uploadVideo）もセッションがあれば JWT、無ければ省略モードでダミーを付ける', async () => {
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ url: 'https://example.com/v.mp4' }), { status: 200 })
    )
    // 1. セッションあり
    state.token = 'real-jwt'
    await api.uploadVideo(new File(['x'], 'v.mp4', { type: 'video/mp4' }))
    expect(authHeaderOf(0)).toBe('Bearer real-jwt')
    // 2. セッションなし + 省略モード
    state.token = null
    state.skip = true
    await api.uploadVideo(new File(['x'], 'v.mp4', { type: 'video/mp4' }))
    expect(authHeaderOf(1)).toBe('Bearer dev-skip-admin-auth')
    // 3. セッションなし + 通常モード
    state.skip = false
    await expect(api.uploadVideo(new File(['x'], 'v.mp4'))).rejects.toThrow('401 Unauthorized')
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('FE-API-74: 動画アップロードは動画用URLへ元のFileを認証付きmultipartで送り公開URLを返す', async () => {
    // 1. 動画アップロードの応答URLと管理者セッションのJWTを用意する。
    state.token = 'video-upload-jwt'
    const file = new File(['動画データ'], 'growth.mp4', { type: 'video/mp4' })
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ url: 'https://example.com/growth.mp4' }), { status: 200 })
    )

    // 2. FormData.append に同じ File オブジェクトが file 名で渡されることを記録し、統合APIを呼び出す。
    const appendSpy = vi.spyOn(FormData.prototype, 'append')
    const url = await api.uploadVideo(file)
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    const form = init.body as FormData

    // 3. パス・認証・multipartの送信契約と、返却された公開URLを確認する。
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/upload/video')
    expect(authHeaderOf()).toBe('Bearer video-upload-jwt')
    expect(init.method).toBe('POST')
    expect(appendSpy).toHaveBeenCalledWith('file', file)
    expect(form.get('file')).toMatchObject({ name: 'growth.mp4', type: 'video/mp4' })
    expect(init.headers).not.toHaveProperty('Content-Type')
    expect(url).toBe('https://example.com/growth.mp4')
  })

  it('FE-API-76: api.shipping.listRates() は GET /api/shipping/rates をセッションJWT付きで呼び、サイズ一覧・サイズ別の一覧・版を返す', async () => {
    // 1. 一覧の応答と管理者セッションのJWTを用意して呼ぶ。
    state.token = 'shipping-admin-jwt'
    fetchSpy.mockImplementation(async () =>
      new Response(JSON.stringify({ sizes: [60, 80], rates: [{ size: 60, prefecture: '北海道', fee: 1600 }], version: 'v1' }), { status: 200 })
    )
    const res = await api.shipping.listRates()
    // 2. URL・メソッド・認証ヘッダー・戻り値を確認する。
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/shipping/rates')
    expect((fetchSpy.mock.calls[0][1] as RequestInit).method ?? 'GET').toBe('GET')
    expect(authHeaderOf()).toBe('Bearer shipping-admin-jwt')
    expect(res).toEqual({ sizes: [60, 80], rates: [{ size: 60, prefecture: '北海道', fee: 1600 }], version: 'v1' })
  })

  it('FE-API-77: api.shipping.saveRates(body) は PUT /api/shipping/rates へサイズ付きのJSON本文をセッションJWT付きで送り保存後の一覧を返す', async () => {
    // 1. 保存後の応答と管理者セッションのJWTを用意して呼ぶ。
    state.token = 'shipping-admin-jwt'
    const body = { rates: [{ size: 80, prefecture: '東京都', fee: 1500 }], version: 'v1' }
    // 保存後の応答（サイズ一覧と新しい版が付く）
    const saved = { sizes: [60, 80], ...body, version: 'v2' }
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(saved), { status: 200 }))
    const res = await api.shipping.saveRates(body)
    // 2. URL・メソッド・本文・認証ヘッダー・戻り値を確認する。
    const init = fetchSpy.mock.calls[0][1] as RequestInit
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/shipping/rates')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual(body)
    expect(authHeaderOf()).toBe('Bearer shipping-admin-jwt')
    expect(res).toEqual(saved)
  })
})

describe('api.admin.me（管理者の確認）', () => {
  beforeEach(() => {
    state.token = 'admin-jwt'
    state.skip = false
    state.noClient = false
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('GET /api/admin/me を Bearer トークンつきで呼び、{ ok: true } を返す', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    )
    const res = await api.admin.me()
    expect(res).toEqual({ ok: true })
    expect(spy.mock.calls[0][0]).toBe('/api/admin/me')
    const init = spy.mock.calls[0][1] as RequestInit | undefined
    expect(init?.method ?? 'GET').toBe('GET')
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer admin-jwt')
  })

  it('403 は status 403 の ApiError で失敗する', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ detail: 'forbidden' }), { status: 403, headers: { 'Content-Type': 'application/json' } })
    )
    await expect(api.admin.me()).rejects.toMatchObject({ name: 'ApiError', status: 403 })
  })

  it('401 は status 401 の ApiError で失敗する', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ detail: 'unauthorized' }), { status: 401, headers: { 'Content-Type': 'application/json' } })
    )
    await expect(api.admin.me()).rejects.toMatchObject({ status: 401 })
  })

  it('セッションが無いときは fetch せずに「401 Unauthorized」で失敗する', async () => {
    state.token = null
    const spy = vi.spyOn(globalThis, 'fetch')
    await expect(api.admin.me()).rejects.toThrow('401 Unauthorized')
    expect(spy).not.toHaveBeenCalled()
  })

  /**
   * 引数のトークンを Authorization に付ける（セッションのトークンより優先する）ことの確認
   * 手順: 1. セッションのトークンと違う値を引数に渡す 2. fetch に渡った Authorization を見る
   * @returns なし（期待が外れると失敗）
   */
  it('FE-ADM-05: トークンを渡すと、そのトークンを Authorization に付ける（セッションのトークンは使わない）', async () => {
    // 1. セッションには admin-jwt があるが、引数には別のトークンを渡す
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    )
    await api.admin.me('explicit-token')
    // 2. 渡したトークンが付く
    const init = spy.mock.calls[0][1] as RequestInit
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer explicit-token')
  })

  /**
   * セッションが無いときの現状の動きの記録（引数のトークンがあっても、セッションが無ければ fetch せず 401）
   * @returns なし
   */
  it('FE-ADM-06: セッションが無いときは、トークンを渡しても fetch せず「401 Unauthorized」（現状の動き）', async () => {
    // TODO: known issue — api.admin.me(token) は authRequest 経由なので、getSession が空だと渡したトークンがあっても 401 になる。呼び出し側は直前に getSession で取るので実害は無い
    state.token = null
    const spy = vi.spyOn(globalThis, 'fetch')
    await expect(api.admin.me('explicit-token')).rejects.toThrow('401 Unauthorized')
    expect(spy).not.toHaveBeenCalled()
  })
})
