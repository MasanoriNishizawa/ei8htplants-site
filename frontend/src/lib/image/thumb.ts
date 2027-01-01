/*
 * 写真を、表示する大きさに縮めた画像（サーバーの /img/thumb/...）で読み込むための部品
 *
 * 対象は Supabase のバケット images に置いた写真（ファイル名が UUID の jpg・png・webp）だけ。
 * それ以外（プロジェクト内の画像・外部の URL・gif・blob:）は、元の URL のまま使う。
 */

/** 作れる幅（px）。バックエンドの routes/image_thumb.py の ALLOWED_WIDTHS と同じにする */
export const THUMB_WIDTHS = [160, 480, 960, 1600, 2400] as const

/** srcset を使えない古いブラウザ向けの幅（px） */
const FALLBACK_WIDTH = 960

/** 縮められる写真の URL の形（1 つ目のかっこがプロジェクトの URL、2 つ目がファイル名）。Supabase の公開 URL は末尾に ? が付くことがある */
const SOURCE_RE = /^(https:\/\/[a-z0-9-]+\.supabase\.co)\/storage\/v1\/object\/public\/images\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp))\??$/

/** よく使う枠の幅（img の sizes に入れる値） */
export const THUMB_SIZES = {
  /** 2 列 → 600px 以上で 3 列の商品カード */
  productCard: '(min-width: 1200px) 384px, (min-width: 600px) 33vw, 50vw',
  /** 2 列 → 600px 以上で 4 列の記事カード */
  articleCard: '(min-width: 1200px) 288px, (min-width: 600px) 25vw, 50vw',
  /** ジャーナルの先頭の大きな記事（860px 以上で文字と横並び） */
  journalFeatured: '(min-width: 1200px) 660px, (min-width: 860px) 60vw, 100vw',
  /** ジャーナルの記事カード（1 列 → 600px 以上で 2 列 → 960px 以上で 3 列） */
  journalCard: '(min-width: 1200px) 352px, (min-width: 960px) 33vw, (min-width: 600px) 50vw, 100vw',
  /** トップのジャーナルの先頭の記事（1 段の幅いっぱい） */
  homeJournalFeatured: '(min-width: 1200px) 1200px, 100vw',
  /** トップのジャーナルの残りの記事（1 列 → 700px 以上で 2 列） */
  homeJournalCard: '(min-width: 1200px) 584px, (min-width: 700px) 50vw, 100vw',
  /** 商品ページの左の列（スマホは画面の幅いっぱい） */
  productMain: '(min-width: 900px) 640px, 100vw',
  /** カート・写真まとめなどの小さな枠 */
  small: '120px',
  /** 画面の幅いっぱいの写真 */
  full: '100vw',
  /** 縦長の枠に切り抜いて敷く写真（スマホでは、切り落とす分だけ画面より広い写真が要る） */
  cover: '(max-width: 700px) 200vw, 100vw',
} as const

/** img にそのまま渡す属性 */
export interface ThumbProps {
  /** 画像の URL */
  src: string
  /** 幅ごとの画像の一覧（縮められない写真では付けない） */
  srcSet?: string
  /** 表示する幅（縮められない写真では付けない） */
  sizes?: string
}

/**
 * 写真の URL から、img に渡す src・srcSet・sizes を作る。
 * sizes は src より先に渡す必要があるため、返した値は img の属性として展開して使う（<img {...thumbProps(url, sizes)} />）。
 * @param url - 元の写真の URL
 * @param sizes - 表示する幅（THUMB_SIZES のどれか、または sizes の書式の文字列）
 * @returns img に渡す属性。縮められない写真なら src だけ
 */
export function thumbProps(url: string, sizes: string): ThumbProps {
  // 1. 対象の写真でなければ、元の URL のまま返す
  const [, origin, name] = SOURCE_RE.exec(url) ?? []
  // サーバーが読めるのは自分のプロジェクトの写真だけなので、別のプロジェクトの URL も元のままにする（設定が無い開発・テストでは確かめない）
  const ownOrigin = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.replace(/\/+$/, '')
  if (!name || (ownOrigin && ownOrigin !== origin)) return { src: url }
  /**
   * 幅 1 つ分の URL を作る。
   * @param width - 幅（px）
   * @returns 縮小画像のパス
   */
  const at = (width: number) => `/img/thumb/${width}/${name}.webp`
  // 2. 幅ごとの一覧を作る（どれを読むかは、画面の幅と細かさに合わせてブラウザが選ぶ）
  return { sizes, srcSet: THUMB_WIDTHS.map((w) => `${at(w)} ${w}w`).join(', '), src: at(FALLBACK_WIDTH) }
}
