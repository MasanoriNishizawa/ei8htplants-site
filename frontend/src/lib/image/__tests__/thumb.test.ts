/** 縮小画像の属性（src・srcSet・sizes）を作る thumbProps のテスト */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { THUMB_SIZES, THUMB_WIDTHS, thumbProps } from '../thumb'

/** Supabase の公開 URL の前半 */
const BASE = 'https://abc123.supabase.co/storage/v1/object/public/images/'
/** アップロードした写真のファイル名 */
const NAME = '4df879b8-7ceb-4a99-a07b-dc1df7335839.jpg'

describe('thumbProps', () => {
  // 手元の環境の設定に左右されないよう、自分のプロジェクトの URL を決めておく
  beforeEach(() => { vi.stubEnv('VITE_SUPABASE_URL', 'https://abc123.supabase.co') })
  afterEach(() => { vi.unstubAllEnvs() })

  it.each([BASE + NAME, `${BASE}${NAME}?`])('アップロードした写真は縮小画像になる: %s', (url) => {
    const props = thumbProps(url, THUMB_SIZES.small)
    expect(props.src).toBe(`/img/thumb/960/${NAME}.webp`)
    expect(props.sizes).toBe(THUMB_SIZES.small)
    expect(props.srcSet?.split(', ')).toEqual(THUMB_WIDTHS.map((w) => `/img/thumb/${w}/${NAME}.webp ${w}w`))
  })

  it.each([
    '/img/logo-hue-800.png',
    `https://other999.supabase.co/storage/v1/object/public/images/${NAME}`,
    'blob:http://localhost/4df879b8',
    `${BASE}4df879b8-7ceb-4a99-a07b-dc1df7335839.gif`,
    `${BASE}folder/${NAME}`,
    `${BASE}${NAME}?download=1`,
    `https://example.com/storage/v1/object/public/images/${NAME}`,
  ])('対象でない画像は元の URL のまま: %s', (url) => {
    expect(thumbProps(url, THUMB_SIZES.full)).toEqual({ src: url })
  })
})
