// 画像・動画のアップロードと、サイト画像（各ページの画像の枠）のモックの API を担当する
import { http, HttpResponse } from 'msw'
import { ei8htPageImages, habitatMotionImages, hueColorStudyImages, hueExtraImages, officialPageImages } from '../state'

/**
 * モックで読み書きできるサイト画像の URL を、キーから取り出す。
 * @param key - site_assets のキー
 * @returns 保存済み URL（未設定なら ''）。モックにないキーなら undefined
 */
function mockSiteAssetUrl(key: string): string | undefined {
  // 1. HUE の6枠（hue-color-01〜06）は並び順の配列から読む
  const hueIndex = /^hue-color-0([1-6])$/.exec(key)?.[1]
  if (hueIndex) return hueColorStudyImages[Number(hueIndex) - 1]
  // 1-2. HUE の hue-color-study はキーの辞書から読む
  if (key in hueExtraImages) return hueExtraImages[key]
  // 2. Habitat Oides の14枠はキーの辞書から読む
  if (key in habitatMotionImages) return habitatMotionImages[key]
  // 3. ei8ht plants の7枠もキーの辞書から読む
  if (key in ei8htPageImages) return ei8htPageImages[key]
  // 3-2. 公式サイトの4枠もキーの辞書から読む
  if (key in officialPageImages) return officialPageImages[key]
  // 4. どれでもなければ、モックにないキー
  return undefined
}

/** アップロード・サイト画像のハンドラー */
export const siteAssetHandlers = [
  // 画像・動画のアップロード（Storage には保存せず、public/img のローカル画像の URL を返す）
  http.post('/api/upload', () => {
    return HttpResponse.json({ url: '/img/logo-habitatoides.png' })
  }),
  http.post('/api/upload/video', () => {
    return HttpResponse.json({ url: '/img/mock-video.mp4' })
  }),

  // サイト画像の一括取得（?prefix= で始まるキーを、キー名の昇順で返す。未設定の枠も url: '' で含める）
  // 本物の API と同じく、prefix が空か、当てはまるキーが1つもなければ 404。
  // prefix=hue-color- のときは、本物と同じく hue-color-01〜06 と hue-color-study の7件を返す（昇順なので study が最後）
  http.get('/api/site-assets', ({ request }) => {
    // キーの頭の文字列（例: 'habitat-'）
    const prefix = new URL(request.url).searchParams.get('prefix') ?? ''
    // モックで扱う全キー（HUE の6枠と hue-color-study + Habitat Oides の14枠 + ei8ht plants の7枠 + 公式サイトの4枠）
    const allKeys = [
      ...Array.from({ length: 6 }, (_, index) => `hue-color-${String(index + 1).padStart(2, '0')}`),
      ...Object.keys(hueExtraImages),
      ...Object.keys(habitatMotionImages),
      ...Object.keys(ei8htPageImages),
      ...Object.keys(officialPageImages),
    ]
    // prefix で始まるキー（昇順）
    const keys = prefix ? allKeys.filter((key) => key.startsWith(prefix)).sort() : []
    if (keys.length === 0) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    return HttpResponse.json(keys.map((key) => ({ key, url: mockSiteAssetUrl(key) ?? '' })))
  }),

  // サイト画像の1件取得（HUE の6枚の写真・Habitat Oides の14枠・ei8ht plants の7枠・公式サイトの4枠）
  http.get('/api/site-assets/:key', ({ params }) => {
    // 保存済み URL（モックにないキーなら undefined）
    const url = mockSiteAssetUrl(String(params.key))
    if (url === undefined) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    return HttpResponse.json({ key: params.key, url })
  }),
  // サイト画像の保存（管理画面から URL を設定。'' なら画像を外す）
  http.put('/api/site-assets/:key', async ({ params, request }) => {
    // 保存先のキー
    const key = String(params.key)
    if (mockSiteAssetUrl(key) === undefined) return HttpResponse.json({ detail: 'Site asset not found' }, { status: 404 })
    // 管理画面から保存された公開画像 URL
    const body = await request.json() as { url: string }
    // 1. HUE の枠は並び順の配列へ、1-2. hue-color-study と 2. ei8ht plants の枠と 2-2. 公式サイトの枠と 3. Habitat Oides の枠はそれぞれのキーの辞書へ保存する
    const hueIndex = /^hue-color-0([1-6])$/.exec(key)?.[1]
    if (hueIndex) hueColorStudyImages[Number(hueIndex) - 1] = body.url
    else if (key in hueExtraImages) hueExtraImages[key] = body.url
    else if (key in ei8htPageImages) ei8htPageImages[key] = body.url
    else if (key in officialPageImages) officialPageImages[key] = body.url
    else habitatMotionImages[key] = body.url
    return HttpResponse.json({ key, url: body.url })
  }),
]
