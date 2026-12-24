import type { CSSProperties } from 'react'
import { formatYen } from '../../lib/format'
import { POINT_UNIT, formatPoints, formatPointsDate } from '../../lib/points/pointsLabels'

/** ポイント入力欄の枠に親画面から渡す状態と翻訳関数 */
interface CheckoutPointsBoxProps {
  /** 入力欄の id（label と結び付ける） */
  inputId: string
  /** 残高（ポイント。負のこともある） */
  balance: number
  /** 有効期限（ISO 形式。無ければ null） */
  expiresAt: string | null
  /** 使える上限（100 の倍数。0 なら使えない） */
  max: number
  /** 入力中の文字列 */
  value: string
  /** 入力が規則（整数・100 単位・上限以下）に合っていないか */
  invalid: boolean
  /** 入力したポイントが商品代金（小計）より大きいか（true のときだけ「商品代金以上のポイントは使用できません」を出す。省略は false） */
  overSubtotal?: boolean
  /** 入力できない状態か（注文の送信中・送料が決まっていないとき） */
  disabled: boolean
  /** 値引き後のお支払い金額（送料込み。送料が決まっていなければ null） */
  payTotal: number | null
  /** 入力が変わったときの処理 */
  onChange: (value: string) => void
  /** 日本語と英語を切り替える翻訳関数 */
  t: (ja: string, en: string) => string
  /** 本文用の書体 */
  sans: string
}

/**
 * 購入画面の「ポイントを使う」枠。残高・有効期限・使うポイントの入力・値引き後のお支払い金額と、ポイントの使い方の説明を出す。
 * ポイントは送料には使えない。入力は 100 ポイント単位で、残高と上限を超えられない。
 * 1. 見出し・残高と有効期限を出す
 * 2. 使えるポイントがあれば入力欄・上限の案内・入力の誤りの案内・値引き後のお支払い金額を、無ければ使えない理由を出す
 *    （入力の誤りは、商品代金より大きいときだけ「商品代金以上のポイントは使用できません」、それ以外は従来の案内）
 * 3. お客様向けのポイントの使い方の説明を、いつも枠の最後に出す
 * @param props 残高・有効期限・上限・入力値・状態・翻訳関数・書体
 * @returns ポイントの枠
 */
export default function CheckoutPointsBox({ inputId, balance, expiresAt, max, value, invalid, overSubtotal = false, disabled, payTotal, onChange, t, sans }: CheckoutPointsBoxProps) {
  /** 小さな案内文の見た目（灰色の小さめの文字） */
  const noteStyle: CSSProperties = { fontFamily: sans, fontSize: 12, color: '#717171', lineHeight: 1.8, margin: '4px 0 0' }
  return (
    // 白地に薄い枠線の枠（会員の案内の枠と同じ見た目）
    <div style={{ border: '1px solid #e8e3da', background: '#fff', padding: '16px 20px', margin: '0 0 24px', fontFamily: sans }}>
      <p style={{ fontSize: 14, color: '#1c1c1c', margin: '0 0 8px' }}>{t('ポイントを使う', 'Use points')}</p>
      {/* 残高と有効期限 */}
      <p style={{ ...noteStyle, margin: 0 }}>
        {t('保有ポイント', 'Your points')}: {formatPoints(balance)}
        {expiresAt && balance > 0 ? t(`（有効期限 ${formatPointsDate(expiresAt)}）`, ` (expires ${formatPointsDate(expiresAt)})`) : ''}
      </p>
      {max > 0 ? (
        <>
          {/* 使うポイントの入力（半角数字・100 ポイント単位） */}
          <label htmlFor={inputId} style={{ display: 'block', fontSize: 13, color: '#1c1c1c', margin: '12px 0 6px' }}>{t('使うポイント', 'Points to use')}</label>
          <input
            id={inputId}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={value}
            disabled={disabled}
            aria-invalid={invalid}
            aria-describedby={`${inputId}-note`}
            placeholder="0"
            onChange={(e) => onChange(e.target.value.trim())}
            style={{ width: 160, padding: 10, border: `1px solid ${invalid ? '#c0392b' : '#ddd'}`, fontSize: 15 }}
          />
          <span style={{ fontSize: 13, color: '#717171', marginLeft: 8 }}>pt</span>
          <p id={`${inputId}-note`} style={noteStyle}>
            {t(
              `${POINT_UNIT} ポイント単位・最大 ${formatPoints(max)}まで（1 ポイント = 1 円）。送料にはご利用いただけません。`,
              `In units of ${POINT_UNIT}, up to ${formatPoints(max)} (1 point = 1 yen). Points cannot be used for shipping.`,
            )}
          </p>
          {/* 入力が規則に合わないときの案内（赤字）。商品代金より大きいときだけ専用の文、それ以外（100 単位でない・残高や上限を超える・数字でない）は従来の文 */}
          {invalid && (
            <p role="alert" style={{ ...noteStyle, color: '#c0392b' }}>
              {overSubtotal
                ? t('商品代金以上のポイントは使用できません。', 'You cannot use more points than the item total.')
                : t(`半角の数字で、${POINT_UNIT} ポイント単位（${formatPoints(max)}まで）で入力してください。`, `Enter digits only, in units of ${POINT_UNIT} (up to ${formatPoints(max)}).`)}
            </p>
          )}
          {/* 値引き後のお支払い金額 */}
          {payTotal !== null && (
            <p style={{ fontSize: 13, color: '#1c1c1c', margin: '10px 0 0' }}>{t('ポイント利用後のお支払い金額', 'Amount to pay after using points')}: {formatYen(payTotal)}</p>
          )}
        </>
      ) : (
        <p style={noteStyle}>
          {payTotal === null
            ? t('お届け先と送料が決まると、ポイントをご利用いただけます。', 'You can use points once the delivery address and shipping fee are set.')
            : balance < 0
              ? t('ポイントの残高がマイナスのため、いまはご利用いただけません。', 'Your points balance is negative, so points cannot be used right now.')
              : balance < POINT_UNIT
              ? t(`ポイントは ${POINT_UNIT} ポイントからご利用いただけます。`, `Points can be used from ${POINT_UNIT} points.`)
              : t('送料のみのご注文などでは、ポイントをご利用いただけません。', 'Points cannot be used for this order.')}
        </p>
      )}
      {/* お客様向けのポイントの使い方の説明（灰色の小さめの文字。入力欄の有無に関係なく、いつも出す） */}
      <div data-testid="points-guide" style={{ marginTop: 12 }}>
        <p style={noteStyle}>
          {t('ポイントは 100 ポイント単位で使えます（1 ポイント = 1 円）。送料にはポイントを使えません。', 'Points can be used in units of 100 (1 point = 1 yen). Points cannot be used for shipping.')}
        </p>
        <p style={noteStyle}>
          {t('イベント受け取りとまとめて発送は送料がかからないため、商品代金の全額をポイントでお支払いいただけます。', 'Event pickup and combined shipping have no shipping fee at checkout, so you can pay the full item total with points.')}
        </p>
        <p style={noteStyle}>
          {t(
            '商品代金が 100 円単位でないときは、端数分をカードでお支払いいただきます。カードのご請求は「0 円か 100 円以上」になるため、使えるポイントが商品代金より少なくなることがあります。',
            'If the item total is not a multiple of 100 yen, the remainder is paid by card. Card charges must be either 0 yen or at least 100 yen, so the points you can use may be less than the item total.',
          )}
        </p>
      </div>
    </div>
  )
}
