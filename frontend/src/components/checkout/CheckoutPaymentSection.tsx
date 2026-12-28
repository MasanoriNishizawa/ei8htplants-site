import type { CSSProperties } from 'react'
import ContactLink from '../shop/ContactLink'
import { formatYen } from '../../lib/format'

/** 注文ボタンの表示状態（送信中だけ loading） */
export type CheckoutPaymentStatus = 'idle' | 'loading' | 'error'

/** 支払い表示に親画面から渡す状態と翻訳関数 */
interface CheckoutPaymentSectionProps {
  /** Square カードフォームが初期化済みか */
  sdkReady: boolean
  /**
   * 全額ポイント払い（支払い合計 0 円）でカードの入力が要らないか（省略は false）。
   * true の間はカード入力欄を畳み（Square の入力欄は取り付けたまま残す）、カードの決済が無いことを案内し、
   * カード入力欄の準備ができていなくても注文ボタンを押せるようにする
   */
  cardNotRequired?: boolean
  /** 読み込み・注文処理中に表示するエラー。空文字なら表示しない */
  errorMsg: string
  /** 注文送信の状態 */
  status: CheckoutPaymentStatus
  /** 送料の表・商品の最新情報を取り直している間 true（注文ボタンを押せなくする。省略は false） */
  submitDisabled?: boolean
  /** 送料を含めた注文合計 */
  total: number
  /** 日本語と英語を切り替える翻訳関数 */
  t: (ja: React.ReactNode, en: React.ReactNode) => React.ReactNode
  /** 見出し用の書体 */
  serif: string
  /** 本文用の書体 */
  sans: string
}

/**
 * 注文フォーム内の支払い案内と注文確定操作を表示する。
 * Square SDK のカード入力欄は親画面が用意する同じ ID の要素へ取り付ける。
 * 1. 支払い見出し・カードマウント領域・読込案内・エラーを既存順で表示する。
 *    全額ポイント払い（cardNotRequired）のときは、カードマウント領域を畳んで「カードの入力は不要」の案内を出す。
 * 2. キャンセル方針、注文確定ボタン、決済注意書きを続けて表示する。
 *    全額ポイント払いのときは、注意書きを「カードの決済は行われません」にする。
 * @param props Square の準備状態、カード入力が不要か、エラー、送信状態、合計、翻訳関数、書体
 * @returns 親の form 内に置く支払い表示要素
 */
export default function CheckoutPaymentSection({
  sdkReady,
  cardNotRequired = false,
  errorMsg,
  status,
  submitDisabled = false,
  total,
  t,
  serif,
  sans,
}: CheckoutPaymentSectionProps) {
  /** 「お支払い」の区切り見出しの見た目 */
  const paymentSectionTitle: CSSProperties = {
    fontFamily: serif, fontSize: 16, fontWeight: 'var(--font-heading-weight)', color: '#1c1c1c',
    borderBottom: '1px solid #e8e3da', paddingBottom: 16, marginBottom: 24, letterSpacing: '0.05em',
  }

  return (
    <>
      {/* 支払い方法の見出し */}
      <p style={paymentSectionTitle}>{t('お支払い', 'Payment')}</p>
      {/* 全額ポイント払いのときの案内（本文の文字色・小さめの文字）。カードの入力が要らないことを伝える */}
      {cardNotRequired && (
        <p style={{ fontFamily: sans, fontSize: 13, color: 'var(--c-body)', lineHeight: 1.8, margin: '0 0 16px' }}>
          {t('お支払い金額が 0 円のため、カード情報の入力は不要です。ポイントで全額お支払いいただきます。', 'Your payment total is ¥0, so no card details are needed. The full amount is paid with points.')}
        </p>
      )}
      {/* Square SDK がカード入力欄を取り付ける既存のマウント先。
          全額ポイント払いの間は、取り付けたカード入力欄を消さないよう要素は残したまま、高さ 0・はみ出しを隠す・枠線と余白なしにして畳む
          （外すと Square の入力欄が消え、ポイントの入力を変えてカード払いに戻ったときに入力できなくなるため） */}
      <div
        id="square-card-container"
        aria-hidden={cardNotRequired || undefined}
        // 畳んでいる間は Tab キーでも入れないようにする（見えない入力欄にキーボードで移ってしまうのを防ぐ）
        inert={cardNotRequired || undefined}
        style={cardNotRequired
          ? { height: 0, minHeight: 0, overflow: 'hidden', border: 'none', padding: 0, margin: 0 }
          : { border: '1px solid #ddd', padding: '16px 16px', marginBottom: 8, minHeight: 60, background: '#fff' }}
      />
      {/* カード入力欄の読み込み中の案内と、エラー文（全額ポイント払いの間は読み込み中の案内を出さない） */}
      {!cardNotRequired && !sdkReady && !errorMsg && (
        <p style={{ fontFamily: sans, fontSize: 12, color: 'var(--c-muted)', marginBottom: 16 }}>{t('カード入力フォームを読み込み中...', 'Loading card form...')}</p>
      )}
      {errorMsg && (
        <p role="alert" style={{ fontFamily: sans, fontSize: 13, color: '#c0392b', marginBottom: 16, lineHeight: 1.7 }}>{errorMsg}</p>
      )}

      {/* キャンセル不可の案内 */}
      <div style={{ background: '#f9f9f7', border: '1px solid #e8e3da', padding: '16px 16px', marginBottom: 16 }}>
        <p style={{ fontFamily: sans, fontSize: 12, color: '#555', margin: 0, lineHeight: 2 }}>
          {t(
            <>ご注文確定後のキャンセル・返品はお承りしておりません。<br />商品の不良・破損があった場合のみ、到着後7日以内に<ContactLink style={{ color: '#1c1c1c' }}>お問い合わせページ</ContactLink>よりご連絡ください。</>,
            <>Cancellations and returns are not accepted after an order is placed.<br />If an item arrives damaged or defective, please <ContactLink style={{ color: '#1c1c1c' }}>contact us</ContactLink> within 7 days of receipt.</>
          )}
        </p>
      </div>

      {/* 注文の確定ボタン（合計を添える。送信中・カード入力欄の準備前は押せない。全額ポイント払いならカード入力欄の準備を待たない） */}
      <button
        type="submit"
        disabled={status === 'loading' || (!sdkReady && !cardNotRequired) || submitDisabled}
        style={{
          width: '100%', padding: '16px 0', border: 'none', marginTop: 8,
          background: status === 'loading' ? '#a0a098' : 'var(--c-accent, #1c1c1c)',
          color: '#FFFFFF', fontFamily: sans, fontSize: 13, letterSpacing: '2px',
          cursor: status === 'loading' ? 'default' : 'pointer',
        }}
      >
        {status === 'loading' ? t('処理中...', 'Processing...') : t(`注文を確定する  ${formatYen(total)}`, `Place Order  ${formatYen(total)}`)}
      </button>
      {/* ボタンの下の注意書き（灰色・中央寄せ）。全額ポイント払いならカードの決済が無いことを、そうでなければ従来の決済の案内を出す */}
      <p style={{ fontFamily: sans, fontSize: 12, color: 'var(--c-muted)', marginTop: 16, textAlign: 'center', lineHeight: 1.9 }}>
        {cardNotRequired
          ? t(
            <>ポイントで全額お支払いのため、カードの決済は行われません。<br />ご注文確定と同時にポイントが使われます。</>,
            <>The full amount is paid with points, so your card will not be charged.<br />Points are used when the order is placed.</>
          )
          : t(
            <>ご注文確定と同時に決済が行われます。<br />カード情報は Square により安全に処理されます。</>,
            <>Payment is charged upon order confirmation.<br />Your card details are securely handled by Square.</>
          )}
      </p>
    </>
  )
}
