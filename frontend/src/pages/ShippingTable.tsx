import { api } from '../lib/api/api'
import type { ShippingTableResponse } from '../lib/api/api'
import { useApi } from '../hooks/useApi'
import { useT } from '../lib/lang/lang'
import PageMeta from '../components/PageMeta'
import LoadError from '../components/loadError/LoadError'
import PageLoading from '../components/loadError/PageLoading'
import { formatYen } from '../lib/format'
import { MAX_SIDE_CM, MAX_SIDE_CM_FRAGILE } from '../lib/shop/shippingSizes'
import { SERIF, SANS } from './home/homeTypography'

/** ページの背景色（生成り） */
const BG = '#faf9f7'

/**
 * 公開ページ「送料表」。発送サイズ（列）× 都道府県（行）の送料を表にして見せる
 * 1. 開いたときに GET /api/shipping/table で送料とサイズの目安を取得する
 * 2. 取得中は読み込み表示、失敗したら再読み込みつきの案内を出す
 * 3. 取得できたら、説明・表（横にスクロール。都道府県の列は左に固定）・サイズの説明を出す
 * @returns 送料表のページ
 */
export default function ShippingTable() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 送料表の取得状態（data: 取得結果 / loading / error / reload: 再読み込み）
  const { data, loading, error, reload } = useApi<ShippingTableResponse>(() => api.shipping.getTable(), [])

  /** 「サイズ/都道府県」→ 送料 の引き当て表 */
  const feeOf = new Map<string, number>()
  /** 都道府県名の一覧（北から順。最初のサイズの並びを使う） */
  const prefectures: string[] = []
  if (data) {
    for (const r of data.rates) {
      feeOf.set(`${r.size}/${r.prefecture}`, r.fee)
      if (r.size === data.sizes[0]) prefectures.push(r.prefecture)
    }
  }

  return (
    <>
      <PageMeta title={t('送料表', 'Shipping Rates')} description={t('ei8ht plants 送料表（発送サイズ・都道府県別）', 'ei8ht plants shipping rates by package size and prefecture')} />
      <div style={{ background: BG, minHeight: '100vh' }}>
        {/* ページの見出し（白い帯。特定商取引法のページと同じ作り） */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 960, margin: '0 auto', padding: '52px 24px 44px' }}>
            <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', textTransform: 'uppercase', color: 'var(--c-muted)', margin: '0 0 12px' }}>Shipping</p>
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(22px, 3.5vw, 32px)', fontWeight: 300, margin: 0, color: '#1c1c1c', letterSpacing: '0.04em', lineHeight: 1.4 }}>
              {t('送料表', 'Shipping Rates')}
            </h1>
          </div>
        </div>

        {/* 本文の枠 */}
        <div style={{ maxWidth: 960, margin: '0 auto', padding: '48px 24px 100px' }}>
          {loading && !data && <PageLoading />}
          {!loading && error && <LoadError onRetry={reload} />}

          {data && (
            <>
              {/* 表の上の説明 */}
              <p style={{ fontFamily: SANS, fontSize: 14, color: '#3a3a3a', lineHeight: 2, margin: '0 0 24px' }}>
                {t(
                  '商品ごとに設定した発送サイズとお届け先の都道府県により、送料が決まります。商品を複数お買い上げの場合は、1 個ごとの送料を合計します。',
                  'Shipping is determined by the package size set for each item and the destination prefecture. When you buy multiple items, the shipping for each item is added together.',
                )}
              </p>

              {/* スマホだけ出す案内（表が横にスクロールできることを知らせる。index.css の .scroll-hint） */}
              <p className="scroll-hint" style={{ fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', margin: '0 0 8px' }}>
                {t('表は横にスクロールできます', 'Scroll the table sideways to see all columns')}
              </p>

              {/* 表の外枠。横にはみ出す分は横スクロールにする */}
              <div style={{ overflowX: 'auto', border: '1px solid #e8e3da', background: '#fff' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: SANS, fontSize: 13, minWidth: 560 }}>
                  <caption style={{ captionSide: 'top', textAlign: 'left', padding: '12px 14px', fontSize: 12, color: '#717171' }}>
                    {t('金額は税込・円です（1 個あたり）', 'Amounts are in yen, tax included (per item)')}
                  </caption>
                  <thead>
                    <tr style={{ borderBottom: '2px solid #e8e3da' }}>
                      {/* 左上の角。横スクロールしても左に固定する */}
                      <th scope="col" style={{ position: 'sticky', left: 0, background: '#fff', textAlign: 'left', padding: '10px 14px', fontWeight: 500, color: '#1c1c1c', whiteSpace: 'nowrap' }}>
                        {t('都道府県', 'Prefecture')}
                      </th>
                      {data.sizes.map((size) => (
                        <th key={size} scope="col" style={{ textAlign: 'right', padding: '10px 14px', fontWeight: 500, color: '#1c1c1c', whiteSpace: 'nowrap' }}>
                          {t(`${size} サイズ`, `Size ${size}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {prefectures.map((pref) => (
                      <tr key={pref} style={{ borderBottom: '1px solid #f0ede8' }}>
                        {/* 都道府県名（左に固定） */}
                        <th scope="row" style={{ position: 'sticky', left: 0, background: '#fff', textAlign: 'left', padding: '10px 14px', fontWeight: 400, color: '#1c1c1c', whiteSpace: 'nowrap' }}>{pref}</th>
                        {data.sizes.map((size) => {
                          /** この都道府県・サイズの送料 */
                          const fee = feeOf.get(`${size}/${pref}`)
                          return (
                            <td key={size} style={{ textAlign: 'right', padding: '10px 14px', color: '#3a3a3a', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                              {fee !== undefined ? formatYen(fee) : '—'}
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* 表の下のサイズの説明（3 辺の合計と重さの目安） */}
              <ul style={{ listStyle: 'none', margin: '28px 0 0', padding: 0, fontFamily: SANS, fontSize: 13, color: '#3a3a3a', lineHeight: 2 }}>
                {data.size_info.map((info) => (
                  <li key={info.size}>
                    {t(
                      `${info.size} サイズ: 3 辺の合計 ${info.max_edge_cm}cm 以内・${info.max_kg}kg 以内`,
                      `Size ${info.size}: total of 3 sides within ${info.max_edge_cm}cm, within ${info.max_kg}kg`,
                    )}
                  </li>
                ))}
              </ul>
              {/* ヤマト運輸の規格の注記（一辺の長さの上限）。小さな補足文字 */}
              <p style={{ fontFamily: SANS, fontSize: 12, color: '#777', lineHeight: 1.9, margin: '12px 0 0' }}>
                {t(
                  `一辺の長さは ${MAX_SIDE_CM}cm までです。上下逆さまにできないなど輸送状態に定めがある荷物は、一辺 ${MAX_SIDE_CM_FRAGILE}cm までです。`,
                  `Each side must be ${MAX_SIDE_CM}cm or less. For parcels that must be kept upright or have other handling conditions, each side must be ${MAX_SIDE_CM_FRAGILE}cm or less.`,
                )}
              </p>
            </>
          )}
        </div>
      </div>
    </>
  )
}
