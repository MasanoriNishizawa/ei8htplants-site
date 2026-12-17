import { Link } from 'react-router-dom'
import { useT } from '../lib/lang/lang'
import PageMeta from '../components/PageMeta'

/** 見出しに使う明朝体 */
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
/** 表の文字に使うゴシック体 */
const SANS = "'Noto Sans JP', sans-serif"
/** ページの背景色（生成り） */
const BG = '#faf9f7'

/**
 * 表に並べる項目（label / labelEn: 項目名の日英、value / valueEn: 内容の日英。
 * 配列のときは 1 要素を 1 行として出し、空文字は空行にする）
 */
const rows: { label: string; labelEn: string; value: string | string[]; valueEn: string | string[]; shippingLink?: boolean }[] = [
  { label: '販売業者', labelEn: 'Seller', value: 'ei8ht plants', valueEn: 'ei8ht plants' },
  { label: '運営責任者', labelEn: 'Representative', value: '西澤 政徳', valueEn: 'Masanori Nishizawa' },
  { label: '所在地', labelEn: 'Address', value: '埼玉県入間市高倉4丁目9番地', valueEn: '4-9 Takakura, Iruma, Saitama, Japan' },
  {
    label: '連絡先',
    labelEn: 'Contact',
    value: [
      'メールアドレス：info@ei8htplants.com',
      'お問い合わせフォーム：https://ei8htplants.com/official/contact',
      '※ 電話番号は消費者からの請求により遅滞なく開示いたします。',
    ],
    valueEn: [
      'Email: info@ei8htplants.com',
      'Contact form: https://ei8htplants.com/official/contact',
      '※ Phone number will be disclosed promptly upon request by a consumer.',
    ],
  },
  { label: '販売価格', labelEn: 'Prices', value: '各商品ページに記載（税込）', valueEn: 'Listed on each product page (tax included)' },
  {
    label: '商品代金以外の必要料金',
    labelEn: 'Additional Fees',
    // 送料表のページへのリンクを内容の下に付ける
    shippingLink: true,
    value: [
      '送料：商品ごとの発送サイズ（60〜200 サイズ）とお届け先の都道府県により異なります。購入手続きで、お届け先を選ぶと確定します。',
    ],
    valueEn: [
      'Shipping: varies by each item\'s package size (sizes 60 to 200) and the destination prefecture. The cost is confirmed at checkout once you select the destination.',
    ],
  },
  {
    label: '支払方法',
    labelEn: 'Payment Methods',
    value: 'クレジットカード決済（Visa / Mastercard / American Express / JCB）',
    valueEn: 'Credit card (Visa / Mastercard / American Express / JCB)',
  },
  { label: '支払時期', labelEn: 'Payment Timing', value: 'ご注文確定と同時に決済が行われます。', valueEn: 'Payment is charged upon order confirmation.' },
  { label: '商品の引渡し時期', labelEn: 'Delivery', value: 'ご注文確認後、3〜5営業日以内に発送いたします。', valueEn: 'Orders are shipped within 3–5 business days of confirmation.' },
  {
    label: '返品・キャンセルについて',
    labelEn: 'Returns & Cancellations',
    value: [
      '【お客様都合による返品・キャンセル】',
      '決済完了後のキャンセル・返品はお承りしておりません。',
      '',
      '【不良品・破損の場合】',
      '商品の不良・破損・誤配送があった場合は、到着後7日以内に上記連絡先へお問い合わせください。',
      '確認後、交換または返金にて対応いたします。',
      '返送料はei8ht plantsが負担いたします。',
    ],
    valueEn: [
      '[Customer-initiated returns / cancellations]',
      'Cancellations and returns are not accepted after payment is completed.',
      '',
      '[Defective or damaged items]',
      'If an item arrives defective, damaged, or incorrectly shipped, please contact us within 7 days of receipt.',
      'We will arrange an exchange or refund upon confirmation.',
      'Return shipping costs will be covered by ei8ht plants.',
    ],
  },
  { label: '販売数量', labelEn: 'Stock', value: '各商品ページに記載の在庫数の範囲内', valueEn: 'Within the stock quantity shown on each product page' },
]

/**
 * 特定商取引法に基づく表示ページ。販売業者情報・支払方法・返品ポリシー等を掲載する
 * @returns 特定商取引法の表示の画面
 */
export default function LegalPage() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  return (
    <>
      <PageMeta title={t('特定商取引法に基づく表示', 'Specified Commercial Transaction Act')} description={t('ei8ht plants 特定商取引法に基づく表示', 'ei8ht plants – Specified Commercial Transaction Act disclosure')} />

      <div style={{ background: BG, minHeight: '100vh' }}>
        {/* ページの見出し（白い帯） */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 800, margin: '0 auto', padding: '52px 24px 44px' }}>
            <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', textTransform: 'uppercase', color: 'var(--c-muted)', margin: '0 0 12px' }}>
              Legal
            </p>
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(22px, 3.5vw, 32px)', fontWeight: 300, margin: 0, color: '#1c1c1c', letterSpacing: '0.04em', lineHeight: 1.4 }}>
              {t('特定商取引法に基づく表示', 'Specified Commercial Transaction Act')}
            </h1>
          </div>
        </div>

        {/* 項目名と内容の表 */}
        <div style={{ maxWidth: 800, margin: '0 auto', padding: '56px 24px 100px' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              {rows.map((row) => {
                /**
                 *  内容を描画する。配列なら 1 要素ずつ改行し、空文字は空行にする
                 * @param val - 表示する項目内容。配列の場合は各要素を個別の行として描画する
                 * @returns 項目内容を行ごとに分けた JSX 要素。
                 */
                const renderLines = (val: string | string[]) =>
                  Array.isArray(val)
                    ? val.map((line, i) =>
                        line === '' ? <br key={i} /> : <span key={i} style={{ display: 'block' }}>{line}</span>
                      )
                    : val
                return (
                  <tr key={row.label} style={{ borderBottom: '1px solid #e8e3da' }}>
                    <th style={{
                      fontFamily: SANS, fontSize: 13, fontWeight: 500, color: '#1c1c1c',
                      textAlign: 'left', verticalAlign: 'top',
                      padding: '22px 24px 22px 0',
                      // 狭い画面では見出しも折り返す（nowrap だと「返品・キャンセルについて」で横にはみ出す）
                      width: '30%',
                    }}>
                      {t(row.label, row.labelEn)}
                    </th>
                    <td style={{
                      fontFamily: SANS, fontSize: 14, color: '#3a3a3a',
                      lineHeight: 2, padding: '22px 0',
                      // URL・メールアドレスのような区切りの無い長い文字列も、枠の幅で折り返す
                      overflowWrap: 'anywhere',
                    }}>
                      {t(<>{renderLines(row.value)}</>, <>{renderLines(row.valueEn)}</>)}
                      {/* 送料の行だけ、サイズ・都道府県別の送料表への案内を付ける */}
                      {row.shippingLink && (
                        <Link to="/official/shipping" style={{ display: 'inline-block', color: '#1c1c1c', textDecoration: 'underline' }}>
                          {t('送料表を見る', 'View shipping rates')}
                        </Link>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
