import type { PageContent } from '../../../lib/api/api'

/** ゲスト・出展者の1件（名前・肩書き・プロフィール・画像・Instagram。API の保存形式のまま） */
export type GuestItem = NonNullable<PageContent['guests']>[number]
