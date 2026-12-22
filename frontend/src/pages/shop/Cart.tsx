import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, ApiError } from '../../lib/api/api'
import { reconcileCartProducts, type CartProductLookupResult, type CartNotice } from '../../lib/cart/checkout/reconcileCartProducts'
import { useCart } from '../../lib/cart/cart'
import { useT } from '../../lib/lang/lang'
import { formatYen } from '../../lib/format'
import { useShopScope } from '../../lib/shop/shopScope'
import PageMeta from '../../components/PageMeta'
import PointsPromo from '../../components/member/PointsPromo'

/** 見出しに使う明朝体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 本文に使うゴシック体 */
const SANS = "'Noto Sans JP', sans-serif"
/** ページの背景色（生成り） */
const BG = '#faf9f7'

/** 数量の増減ボタン（＋ / −）の見た目。小さな枠付きの四角 */
const QTY_BTN: React.CSSProperties = {
  width: 28, height: 28, background: '#fff', border: '1px solid #ddd', color: '#1c1c1c',
  fontFamily: SANS, fontSize: 14, lineHeight: 1, cursor: 'pointer', padding: 0,
}

/**
 * カートページ。購入手続き（チェックアウト）の前に、カートの商品の確認・数量の変更・削除ができる。
 * 1. 開いたときに商品の最新情報（価格・在庫）でカートを取り直す
 * 2. 商品一覧（数量の増減・削除）と小計を表示する
 * 3. 「購入手続きへ進む」でチェックアウトへ、「買い物を続ける」でショップへ移る
 * @returns カートの画面（空なら案内とショップへのリンク）
 */
export default function Cart() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // カートの中身と、数量の変更・削除・最新情報での更新の関数
  const { items, remove, updateQty, syncProducts } = useCart()
  // どのブランドのショップとして動いているか（購入手続き・ショップのパス）
  const scope = useShopScope()
  // 最新の商品情報と比べて変わった点のお知らせ
  const [notices, setNotices] = useState<CartNotice[]>([])

  // ページを開いたときに 1 回だけ、カートの商品を最新の情報に取り直す（Checkout と同じ流れ）
  useEffect(() => {
    if (items.length === 0) return
    // 1. 開いた時点のカートを控える（比べる元）
    const snapshot = items
    // 画面を離れたあとに届いた結果は使わない
    let cancelled = false
    // 2. 商品ごとに最新の情報を取る。削除済み（404）は 'gone'、通信の失敗などは null（カートからは消さない）
    Promise.all(snapshot.map((i) => api.products.get(i.product.id).catch((e: unknown): 'gone' | null =>
      e instanceof ApiError && e.status === 404 ? 'gone' : null,
    ))).then((results: CartProductLookupResult[]) => {
      if (cancelled) return
      // 3. 照合して、削除対象を外し、最新情報を反映し、お知らせを出す
      const { latest, removedIds, notices: found } = reconcileCartProducts(snapshot, results)
      removedIds.forEach((productId) => remove(productId))
      syncProducts(latest)
      setNotices(found)
    })
    return () => { cancelled = true }
    // 開いたときの 1 回だけ確認する（更新のたびに取り直すと繰り返してしまう）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * お知らせ 1 件を今の言語の文章にする
   * @param n - お知らせ
   * @returns 表示する文章
   */
  const noticeText = (n: CartNotice): string => {
    if (n.kind === 'soldout') {
      return t(`「${n.name}」は売り切れのためカートから削除しました`, `"${n.name}" has been removed from your cart as it is sold out`)
    }
    if (n.kind === 'removed') {
      return t(`「${n.name}」は販売を終了したためカートから削除しました`, `"${n.name}" has been removed from your cart as it is no longer available`)
    }
    if (n.kind === 'unchecked') {
      return t(
        `「${n.name}」の最新の在庫・価格を確認できませんでした。通信状況をご確認のうえ、ページを再読み込みしてください`,
        `Could not check the latest stock and price of "${n.name}". Please check your connection and reload the page.`,
      )
    }
    if (n.kind === 'stock') {
      return t(`「${n.name}」の在庫が${n.stock}点になりました（数量を変更しました）`, `"${n.name}" now has only ${n.stock} in stock (quantity updated)`)
    }
    return t(
      `「${n.name}」の価格が ${formatYen(n.oldPrice)} から ${formatYen(n.newPrice)} に変わりました。合計は新しい価格で計算しています`,
      `The price of "${n.name}" has changed from ${formatYen(n.oldPrice)} to ${formatYen(n.newPrice)}. The total reflects the new price.`,
    )
  }

  // 商品金額の合計（送料は購入手続きで都道府県を選んだあとに決まる）
  const subtotal = items.reduce((s, i) => s + i.product.price * i.quantity, 0)

  // お知らせの枠（黄色の背景でカートの変更を目立たせる）
  const noticeBox = notices.length > 0 && (
    <div role="status" style={{ background: '#fff8e1', border: '1px solid #f0c040', padding: '16px 20px', marginBottom: 28, fontFamily: SANS }}>
      {notices.map((n, i) => (
        <p key={i} style={{ fontSize: 13, color: '#856404', margin: i === 0 ? 0 : '8px 0 0' }}>{noticeText(n)}</p>
      ))}
    </div>
  )

  // カートが空なら一覧の代わりに案内を出す
  if (items.length === 0) {
    return (
      <>
        <PageMeta title={t('カート', 'Cart')} description={t('カート', 'Cart')} />
        <div style={{ padding: '80px 24px', textAlign: 'center' }}>
          {/* 全部が売り切れで空になったときも、理由が分かるようにお知らせを出す */}
          {noticeBox && <div style={{ maxWidth: 560, margin: '0 auto', textAlign: 'left' }}>{noticeBox}</div>}
          <p style={{ color: 'var(--c-muted)', marginBottom: 20 }}>{t('カートに商品がありません。', 'Your cart is empty.')}</p>
          <Link to={scope.shopPath} style={{ color: 'var(--c-ink)', fontSize: 13, letterSpacing: 1 }}>{t('ショップへ戻る', 'Go to Shop')}</Link>
        </div>
      </>
    )
  }

  return (
    <>
      <PageMeta title={t('カート', 'Cart')} description={t('カート', 'Cart')} />
      <div style={{ background: BG, minHeight: '100vh' }}>
        {/* ヘッダー（Checkout と同じ見出しの作り） */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 720, margin: '0 auto', padding: '32px 24px' }}>
            <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', color: 'var(--c-muted)', margin: '0 0 8px', textTransform: 'uppercase' }}>ei8ht plants</p>
            <h1 style={{ fontFamily: SERIF, fontSize: 26, fontWeight: 300, margin: 0, color: '#1c1c1c', letterSpacing: '0.06em' }}>{t('カート', 'Cart')}</h1>
          </div>
        </div>

        <div style={{ maxWidth: 720, margin: '0 auto', padding: '48px 24px 80px' }}>
          {/* 売り切れ・在庫・価格の変更のお知らせ */}
          {noticeBox}

          {/* 商品の一覧（白い面）。1 行ごとに画像・商品名・単価・数量の増減・小計・削除 */}
          <ul style={{ listStyle: 'none', margin: 0, padding: 28, background: '#fff', border: '1px solid #e8e3da' }}>
            {items.map((i, idx) => (
              <li
                key={i.product.id}
                data-testid="cart-row"
                style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap', paddingTop: idx === 0 ? 0 : 20, marginTop: idx === 0 ? 0 : 20, borderTop: idx === 0 ? 'none' : '1px solid #e8e3da' }}
              >
                {/* 商品画像（80px の正方形） */}
                <div style={{ width: 80, height: 80, flexShrink: 0, background: '#f0ede8', overflow: 'hidden' }}>
                  {i.product.image_urls[0] && (
                    <img loading="lazy" decoding="async" src={i.product.image_urls[0]} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                  )}
                </div>
                {/* 商品名・単価・数量の増減 */}
                <div style={{ flex: 1, minWidth: 160 }}>
                  <p style={{ fontFamily: SANS, fontSize: 14, color: '#1c1c1c', margin: '0 0 4px', lineHeight: 1.5 }}>{i.product.name}</p>
                  <p style={{ fontFamily: SANS, fontSize: 12, color: '#717171', margin: '0 0 10px' }}>{formatYen(i.product.price)}</p>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      aria-label={t(`${i.product.name} の数量を減らす`, `Decrease quantity of ${i.product.name}`)}
                      onClick={() => updateQty(i.product.id, i.quantity - 1)}
                      style={QTY_BTN}
                    >
                      −
                    </button>
                    <span data-testid="cart-qty" style={{ fontFamily: SANS, fontSize: 13, minWidth: 24, textAlign: 'center', fontVariantNumeric: 'tabular-nums' }}>{i.quantity}</span>
                    <button
                      type="button"
                      aria-label={t(`${i.product.name} の数量を増やす`, `Increase quantity of ${i.product.name}`)}
                      // 在庫数が上限（上限に達したら押せない）
                      disabled={i.quantity >= i.product.stock}
                      onClick={() => updateQty(i.product.id, i.quantity + 1)}
                      style={{ ...QTY_BTN, cursor: i.quantity >= i.product.stock ? 'not-allowed' : 'pointer', opacity: i.quantity >= i.product.stock ? 0.4 : 1 }}
                    >
                      +
                    </button>
                  </div>
                </div>
                {/* 小計と削除ボタン（右寄せ） */}
                <div style={{ textAlign: 'right', marginLeft: 'auto' }}>
                  <p style={{ fontFamily: SERIF, fontSize: 15, color: '#1c1c1c', margin: '0 0 10px', whiteSpace: 'nowrap' }}>{formatYen(i.product.price * i.quantity)}</p>
                  <button
                    type="button"
                    aria-label={t(`${i.product.name} をカートから削除`, `Remove ${i.product.name} from cart`)}
                    onClick={() => remove(i.product.id)}
                    style={{ fontFamily: SANS, fontSize: 12, color: '#717171', background: 'none', border: 'none', borderBottom: '1px solid #bbb', padding: 0, cursor: 'pointer' }}
                  >
                    {t('削除', 'Remove')}
                  </button>
                </div>
              </li>
            ))}
          </ul>

          {/* 商品小計と、購入手続き・買い物を続けるへの導線 */}
          <div style={{ background: '#fff', border: '1px solid #e8e3da', borderTop: 'none', padding: 28 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: SERIF, fontSize: 19, color: '#1c1c1c' }}>
              <span>{t('商品小計', 'Subtotal')}</span>
              <span data-testid="cart-subtotal">{formatYen(subtotal)}</span>
            </div>
            <p style={{ fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', margin: '6px 0 24px', textAlign: 'right' }}>
              {t('送料はご注文手続きで都道府県を選ぶと確定します', 'Shipping is determined at checkout after selecting your prefecture')}
            </p>
            {/* 未ログインのときだけ、会員登録するとポイントが貯まる案内（ポイント機能が ON のときのみ） */}
            <PointsPromo variant="short" style={{ fontFamily: SANS, fontSize: 12, textAlign: 'right', margin: '-12px 0 24px' }} />
            <Link
              to={scope.checkoutPath}
              style={{ display: 'block', textAlign: 'center', background: 'var(--c-ink)', color: '#fffdf9', textDecoration: 'none', padding: '14px 24px', fontFamily: SANS, fontSize: 13, letterSpacing: '1px' }}
            >
              {t('購入手続きへ進む', 'Proceed to Checkout')}
            </Link>
            <p style={{ textAlign: 'center', margin: '18px 0 0' }}>
              <Link to={scope.shopPath} style={{ fontFamily: SANS, fontSize: 12, color: 'var(--c-muted)', letterSpacing: '1px' }}>
                {t('買い物を続ける', 'Continue Shopping')}
              </Link>
            </p>
          </div>
        </div>
      </div>
    </>
  )
}
