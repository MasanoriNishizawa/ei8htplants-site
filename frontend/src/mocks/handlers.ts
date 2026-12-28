// MSW のモックの API。/api/〜 への通信を受けて data.ts の固定データを返す（本物のバックエンドにはつながない）。
// ブラウザ用（browser.ts）と Vitest 用（node.ts）で同じハンドラを使う
// ハンドラーの中身は機能ごとに handlers/ 以下へ、共有する状態は state.ts へ分けてあり、ここでは決まった順に連結するだけ
import { memberHandlers } from './memberHandlers'
import { eventHandlers } from './handlers/events'
import { galleryStockistHandlers } from './handlers/galleryStockists'
import { productHandlers, restockHandlers } from './handlers/products'
import { shippingHandlers } from './handlers/shipping'
import { contactHandlers, contactAdminHandlers } from './handlers/contact'
import { reserveHandlers, reserveAdminHandlers } from './handlers/reserve'
import { contentHandlers } from './handlers/content'
import { orderHandlers } from './handlers/orders'
import { eventApplicationHandlers } from './handlers/eventApplications'
import { adminMeHandlers, docsHandlers, fallbackHandlers } from './handlers/system'
import { priceCalcHandlers } from './handlers/priceCalc'
import { chatHandlers } from './handlers/chat'
import { siteAssetHandlers } from './handlers/siteAssets'
import { prHandlers } from './handlers/pr'

// 保存したモックのデータを初期状態に戻す関数（テストの setup.ts がここから import する）
export { resetSavedMockData } from './state'

/**
 * モックの API の一覧。上から順に URL を照らし合わせるので、具体的なパスを :id より前に置く。
 * MSW は先に一致したものを使うので、並び順を変えない
 */
export const handlers = [
  ...eventHandlers,
  ...galleryStockistHandlers,
  ...productHandlers,
  ...shippingHandlers,
  ...restockHandlers,
  ...contactHandlers,
  ...reserveHandlers,
  ...contentHandlers,
  ...contactAdminHandlers,
  ...orderHandlers,
  ...reserveAdminHandlers,
  ...eventApplicationHandlers,
  ...adminMeHandlers,
  ...priceCalcHandlers,
  ...chatHandlers,
  ...siteAssetHandlers,
  ...docsHandlers,
  ...prHandlers,

  // 会員 API・管理者の会員 API・開発用の Supabase Auth の代わり（mocks/memberHandlers.ts）
  ...memberHandlers,
  ...fallbackHandlers,
]
