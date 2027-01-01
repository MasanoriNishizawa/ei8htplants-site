import type { CartItem } from '../../lib/cart/cart'
import { formatYen } from '../../lib/format'
import type { ShippingLine } from '../../lib/shop/shippingSizes'
import { thumbProps, THUMB_SIZES } from '../../lib/image/thumb'

/** 注文内容サマリーに必要な表示データと操作をまとめた型 */
interface CheckoutOrderSummaryProps {
  /** 商品ごとの価格・画像・数量 */
  items: CartItem[]
  /** 商品金額の小計 */
  subtotal: number
  /** 送料を含めた合計 */
  total: number
  /** 選択中のお届け先都道府県 */
  prefecture: string
  /** 商品（行）ごとの送料の内訳（カートの順）。未確定なら null */
  shippingLines: ShippingLine[] | null
  /** 送料の合計。未確定なら null */
  shippingFee: number | null
  /** 使うポイント（円と同じ数。0 または省略なら行を出さない）。total にはすでに引いた値を渡す */
  pointsUsed?: number
  /** 送料取得の状態 */
  shippingStatus: 'idle' | 'loading' | 'error'
  /** 送料を再取得する操作 */
  onRetryShipping: () => void
  /** 日本語と英語を切り替える翻訳関数 */
  t: (ja: string, en: string) => string
  /** 見出しなどに使う明朝体の指定 */
  serif: string
  /** 本文に使うゴシック体の指定 */
  sans: string
}

/** 注文商品の一覧、小計、送料、合計を表示する。送料の再取得操作は親へ渡す。
 * @param props 注文内容、送料状態、翻訳関数、書体、送料再取得操作
 * @returns 注文内容サマリーの表示
 */
export default function CheckoutOrderSummary({
  items,
  subtotal,
  total,
  prefecture,
  shippingLines,
  shippingFee,
  pointsUsed = 0,
  shippingStatus,
  onRetryShipping,
  t,
  serif,
  sans,
}: CheckoutOrderSummaryProps) {
  return (
    <div style={{ background: '#fff', border: '1px solid #e8e3da', padding: 32 }}>
      {/* 注文概要を白い面と境界線で区切り、項目ごとの余白を整える */}
      <p style={{ fontFamily: serif, fontSize: 14, color: '#1c1c1c', margin: '0 0 24px', letterSpacing: '0.05em', borderBottom: '1px solid #e8e3da', paddingBottom: 16 }}>
        {t('ご注文内容', 'Order Summary')}
      </p>
      {/* 商品画像・商品名・数量・商品ごとの金額を横並びで表示する一覧 */}
      <div style={{ marginBottom: 24 }}>
        {items.map((i) => (
          <div key={i.product.id} style={{ display: 'flex', gap: 16, marginBottom: 16, alignItems: 'flex-start' }}>
            <div style={{ width: 60, height: 60, flexShrink: 0, background: '#f0ede8', overflow: 'hidden' }}>
              {i.product.image_urls[0] && (
                <img loading="lazy" decoding="async" {...thumbProps(i.product.image_urls[0], THUMB_SIZES.small)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
              )}
            </div>
            <div style={{ flex: 1 }}>
              <p style={{ fontFamily: sans, fontSize: 13, color: '#1c1c1c', margin: '0 0 0px', lineHeight: 1.5 }}>{i.product.name}</p>
              <p style={{ fontFamily: sans, fontSize: 12, color: 'var(--c-muted)', margin: 0 }}>× {i.quantity}</p>
            </div>
            <p style={{ fontFamily: serif, fontSize: 14, color: '#1c1c1c', margin: 0, whiteSpace: 'nowrap' }}>{formatYen(i.product.price * i.quantity)}</p>
          </div>
        ))}
      </div>
      {/* 小計・送料・合計と、送料の確認状態や再取得操作を表示する金額欄 */}
      <div style={{ borderTop: '1px solid #e8e3da', paddingTop: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8, fontFamily: sans, fontSize: 13, color: '#717171' }}>
          <span>{t('小計', 'Subtotal')}</span><span>{formatYen(subtotal)}</span>
        </div>
        {shippingLines ? (
          /* 送料の内訳。商品（行）ごとに 1 項目ずつ「送料（80サイズ × 2個）」と金額を並べる */
          <div style={{ marginBottom: 24 }}>
            {shippingLines.map((line, idx) => (
              /* キーは商品 ID と行の添字の組（同じ商品が複数行あっても重ならない） */
              <div key={`${line.productId}-${idx}`} data-testid="shipping-line" style={{ display: 'flex', justifyContent: 'space-between', gap: 16, marginBottom: 8, fontFamily: sans, fontSize: 13, color: '#717171' }}>
                <span>
                  {t('送料', 'Shipping')}（{t(`${line.size}サイズ × ${line.quantity}個`, `Size ${line.size} × ${line.quantity}`)}）
                  {/* 商品名は小さく添える（長い名前は折り返す） */}
                  <span style={{ display: 'block', fontSize: 12, color: 'var(--c-muted)' }}>{line.name}</span>
                </span>
                <span style={{ whiteSpace: 'nowrap' }}>{formatYen(line.fee)}</span>
              </div>
            ))}
            {/* 送料の合計とお届け先 */}
            <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: sans, fontSize: 13, color: '#717171', borderTop: '1px dashed #e8e3da', paddingTop: 8 }}>
              <span>{t('送料合計', 'Shipping total')}{prefecture ? `（${prefecture}）` : ''}</span>
              <span data-testid="shipping-total">{shippingFee !== null ? formatYen(shippingFee) : '—'}</span>
            </div>
          </div>
        ) : (
          /* 送料が未確定（都道府県の未選択・取得中・失敗）のときは、従来どおり 1 行で「—」を出す */
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24, fontFamily: sans, fontSize: 13, color: '#717171' }}>
            <span>{t('送料', 'Shipping')}{prefecture ? `（${prefecture}）` : ''}</span>
            <span>{shippingFee !== null ? formatYen(shippingFee) : '—'}</span>
          </div>
        )}
        {/* ポイントを使うときの値引きの行（商品の小計から引く。送料には使えない） */}
        {pointsUsed > 0 && shippingFee !== null && (
          <div data-testid="points-discount-line" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 16, fontFamily: sans, fontSize: 13, color: '#717171' }}>
            <span>{t('ポイント利用', 'Points used')}</span><span>-{formatYen(pointsUsed)}</span>
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: serif, fontSize: 19, color: '#1c1c1c' }}>
          <span>{t('合計', 'Total')}</span>
          <span>{shippingFee !== null ? formatYen(total) : '—'}</span>
        </div>
        {/* 送料が未確定のときの案内。未選択・取得中・取得失敗で文言を分ける */}
        {shippingFee === null && shippingStatus !== 'error' && (
          <p style={{ fontFamily: sans, fontSize: 12, color: 'var(--c-muted)', marginTop: 8, textAlign: 'right' }}>
            {shippingStatus === 'loading'
              ? t('送料を確認中...', 'Calculating shipping...')
              : t('都道府県選択後に確定', 'Determined after selecting prefecture')}
          </p>
        )}
        {shippingStatus === 'error' && (
          <div role="alert" style={{ marginTop: 8, textAlign: 'right' }}>
            <p style={{ fontFamily: sans, fontSize: 12, color: '#c0392b', margin: '0 0 8px', lineHeight: 1.7 }}>
              {t('送料を取得できませんでした。通信状況をご確認ください。', 'Could not get the shipping fee. Please check your connection.')}
            </p>
            {/* 送料の再取得ボタン（文字だけの小さなボタン） */}
            <button
              type="button"
              onClick={onRetryShipping}
              style={{ fontFamily: sans, fontSize: 12, color: '#1c1c1c', background: 'none', border: '1px solid #ddd', padding: '8px 16px', cursor: 'pointer' }}
            >
              {t('送料を再取得', 'Retry shipping')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
