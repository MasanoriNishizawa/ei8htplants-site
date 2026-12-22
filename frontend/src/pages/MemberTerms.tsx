import { useT } from '../lib/lang/lang'
import PageMeta from '../components/PageMeta'

// 見出しの書体（プライバシーポリシーと同じ）
const SERIF = "'Cormorant Garamond', 'Noto Serif JP', serif"
// 本文の書体
const SANS = "'Noto Sans JP', sans-serif"
// ページ背景色
const BG = '#faf9f7'

/** 制定日（改定したら更新する。公開の日が決まったら直す） */
const MEMBER_TERMS_DATE = { ja: '制定日：2026年12月21日　改定日：2026年12月23日', en: 'Established December 21, 2026; revised December 23, 2026' }

/** 本文の1行。文字列なら段落、{ text, href } ならリンク付きの段落 */
type Line = string | { text: string; href: string }

/** 1つの条（見出しと本文。本文は ja / en それぞれの行の配列） */
interface Section {
  /** 見出し（日本語） */
  title: string
  /** 見出し（英語） */
  titleEn: string
  /** 本文の行（日本語） */
  body: Line[]
  /** 本文の行（英語） */
  bodyEn: Line[]
}

// 会員規約の各条。会員機能の内容（退会・会員証など）を変えたら、ここも見直すこと
const sections: Section[] = [
  {
    title: '第1条（適用）',
    titleEn: 'Article 1 (Scope)',
    body: ['この規約は、ei8ht plants（以下「当店」）が運営する公式サイト（https://ei8htplants.com）の会員サービス（以下「本サービス」）の利用条件を定めるものです。会員登録をした方（以下「会員」）には、この規約が適用されます。'],
    bodyEn: ['These terms set out the conditions of use of the member service (the "Service") of the official website (https://ei8htplants.com) operated by ei8ht plants ("we"). These terms apply to everyone who has registered as a member (a "Member").'],
  },
  {
    title: '第2条（会員登録）',
    titleEn: 'Article 2 (Registration)',
    body: [
      '1. 登録できるのは、ご本人です。未成年の方は、保護者の同意を得たうえで登録してください。',
      '2. 登録には、メールアドレスとパスワードが必要です。届いた確認メールのリンクを開くと、登録が完了します。',
      '3. 登録する情報は、正確で最新のものにしてください。',
      '4. 1 つのメールアドレスで登録できるアカウントは 1 つです。',
    ],
    bodyEn: [
      '1. Only the person themselves may register. Minors must obtain the consent of a parent or guardian before registering.',
      '2. An email address and a password are required. Registration is completed when you open the link in the confirmation email we send you.',
      '3. Please keep the information you register accurate and up to date.',
      '4. One email address can be used for one account only.',
    ],
  },
  {
    title: '第3条（ID とパスワードの管理）',
    titleEn: 'Article 3 (Managing Your ID and Password)',
    body: ['会員は、自分のメールアドレスとパスワードを、自分の責任で管理してください。第三者に使わせたり、貸したり、譲ったりしてはいけません。パスワードが知られたおそれがあるときは、すぐにパスワードを変更し、当店にご連絡ください。管理が不十分だったことで生じた損害について、当店は責任を負いません（当店に故意または重大な過失がある場合を除きます）。'],
    bodyEn: ['Members are responsible for managing their own email address and password. Do not let a third party use them, and do not lend or transfer them. If you suspect your password has become known to someone else, change it immediately and contact us. We are not liable for damage caused by inadequate management (except where we are intentionally or grossly negligent).'],
  },
  {
    title: '第4条（会員証）',
    titleEn: 'Article 4 (Member Card)',
    body: ['会員証の QR コードは、会員ご本人を確認するためのものです。表示から 5 分で無効になります。画面を他人に見せたり、画像を共有したりしないでください。'],
    bodyEn: ['The QR code of the member card is used to confirm that you are the Member. It becomes invalid 5 minutes after it is shown. Do not show the screen to others or share the image.'],
  },
  {
    title: '第5条（禁止事項）',
    titleEn: 'Article 5 (Prohibited Acts)',
    body: [
      '次の行為はできません。',
      '・他人になりすます、または虚偽の情報を登録すること',
      '・本サービスやサイトの運営を妨げること、不正にアクセスすること',
      '・他人の個人情報を取得しようとすること',
      '・法令または公序良俗に反すること',
      '・そのほか、当店が不適切と判断すること',
    ],
    bodyEn: [
      'The following acts are prohibited:',
      '- Impersonating another person or registering false information',
      '- Interfering with the Service or the operation of the Site, or accessing it without authorization',
      '- Attempting to obtain another person\'s personal information',
      '- Violating laws or public order and morals',
      '- Any other act that we judge to be inappropriate',
    ],
  },
  {
    title: '第6条（退会）',
    titleEn: 'Article 6 (Withdrawal)',
    body: [
      '会員は、会員ページからいつでも退会できます。退会すると、登録した情報はプライバシーポリシーの「9. 会員の退会と情報の扱い」のとおり消え、元に戻せません。退会しても、すでに成立したご注文の取引には影響しません。',
      { text: 'プライバシーポリシー', href: '/official/privacy' },
    ],
    bodyEn: [
      'Members can withdraw at any time from the member page. When you withdraw, the information you registered is deleted as described in Section 9 "Member Withdrawal and Handling of Information" of the Privacy Policy, and this cannot be undone. Withdrawal does not affect orders that have already been concluded.',
      { text: 'Privacy Policy', href: '/official/privacy' },
    ],
  },
  {
    title: '第7条（利用の停止）',
    titleEn: 'Article 7 (Suspension of Use)',
    body: ['会員が第5条に違反したときは、当店は、事前の通知なく、利用を停止し、または会員登録を取り消すことがあります。'],
    bodyEn: ['If a Member violates Article 5, we may suspend their use of the Service or cancel their membership without prior notice.'],
  },
  {
    title: '第8条（サービスの変更・停止）',
    titleEn: 'Article 8 (Changes to or Suspension of the Service)',
    body: ['当店は、保守や障害のとき、そのほか必要なときに、本サービスの内容を変更し、または一時的に止めることがあります。これによって会員に生じた損害について、当店は責任を負いません（当店に故意または重大な過失がある場合を除きます）。'],
    bodyEn: ['We may change the Service or suspend it temporarily for maintenance, in the event of a failure, or whenever otherwise necessary. We are not liable for damage caused to Members as a result (except where we are intentionally or grossly negligent).'],
  },
  {
    title: '第9条（ポイントについて）',
    titleEn: 'Article 9 (Points)',
    body: [
      '1. ポイントは3ブランド（ei8ht plants・Habitat Oides・HUE）共通で、会員だけが貯めて使えます。ログインせずに購入した場合（ゲスト購入）は、ポイントを貯めることも使うこともできません。',
      '2. ポイントは、ご購入が確定したとき（決済が完了したとき）に付与します。付与の対象は、商品の代金（小計）からポイントで支払った分を引いた金額で、送料は対象外です。付与率は運営が定める率とし、変更することがあります。現在の率は、サイトでご案内します。',
      '3. 1ポイントは1円として、100ポイントから100ポイント単位で、商品代金のお支払いに使えます。送料には使えません。',
      '4. ポイントの有効期限は、最後にご購入された日から1年です。期限を過ぎたポイントは失効します。ご購入のたびに（ポイントを使った場合も、付与された場合も）期限は延びます。ただし、キャンセルによるポイントの返却では、期限は延びません。',
      '5. ご注文をキャンセルしたときは、その注文で付与されたポイントは取り消し、使われたポイントはお返しします。お代金の返金は、別の手続きで行います。一部だけの返品の場合は、運営が個別にポイントを調整することがあります。付与されたポイントをすでに使っていた場合などは、残高がマイナスになることがあります。マイナスの間は、ポイントを使えません。',
      '6. 退会すると、ポイントは失効し、元に戻せません。',
      '7. ポイントを現金に換えたり、他の人に譲ったりすることはできません。不正な方法でポイントを得た、または使ったときは、ポイントを取り消し、または利用を停止することがあります。',
      '8. 当店は、必要なときに、ポイント制度の内容を変更し、または終了することがあります。その場合は、事前にお知らせし、一定の期間を設けます。',
      '9. 会員証（QRコード）を使った会場でのポイントの付与・利用は、現在は行っていません。今後、会場でも使えるようにする場合は、お知らせします。',
    ],
    bodyEn: [
      '1. Points are shared across the three brands (ei8ht plants, Habitat Oides and HUE), and only Members can earn and use them. Points cannot be earned or used for purchases made without logging in (guest purchases).',
      '2. Points are granted when your purchase is confirmed (when payment is completed). Points are calculated on the product subtotal minus the amount paid with points; shipping charges are not included. The earning rate is set by us and may change. The current rate is announced on the Site.',
      '3. One point is worth one yen. Points can be used to pay for products in increments of 100, starting at 100 points. They cannot be used for shipping charges.',
      '4. Points expire one year after the date of your most recent purchase. Points past their expiry date are forfeited. The expiry date is extended with each purchase, whether you used points or earned them. However, a return of points due to a cancellation does not extend the expiry date.',
      '5. When an order is cancelled, points granted for that order are cancelled and points used for it are returned. Refunds of payment are handled separately. For a partial return, we may adjust points individually. If points that were granted have already been used, the balance may become negative; points cannot be used while the balance is negative.',
      '6. When you withdraw, your points are forfeited and cannot be restored.',
      '7. Points cannot be exchanged for cash or transferred to another person. If points are obtained or used by improper means, we may cancel the points or suspend their use.',
      '8. We may change or end the points program whenever necessary. In that case, we will announce it in advance and allow a reasonable period.',
      '9. Earning or using points at events with the QR code of the member card is not available at present. If we make points available at events in the future, we will announce it.',
    ],
  },
  {
    title: '第10条（個人情報）',
    titleEn: 'Article 10 (Personal Information)',
    body: ['会員の個人情報は、プライバシーポリシーに従って取り扱います。', { text: 'プライバシーポリシー', href: '/official/privacy' }],
    bodyEn: ['Members\' personal information is handled in accordance with the Privacy Policy.', { text: 'Privacy Policy', href: '/official/privacy' }],
  },
  {
    title: '第11条（規約の変更）',
    titleEn: 'Article 11 (Changes to These Terms)',
    body: ['当店は、必要なときに、この規約を変更できます。変更後の規約は、このページに載せたときから効力を生じます。'],
    bodyEn: ['We may change these terms whenever necessary. The revised terms take effect when they are posted on this page.'],
  },
  {
    title: '第12条（準拠法・裁判所）',
    titleEn: 'Article 12 (Governing Law and Jurisdiction)',
    body: ['この規約は日本の法律に従います。争いが生じたときは、さいたま地方裁判所を第一審の専属的な合意管轄の裁判所とします。'],
    bodyEn: ['These terms are governed by the laws of Japan. In the event of a dispute, the Saitama District Court shall have exclusive jurisdiction in the first instance by agreement.'],
  },
]

/**
 * 本文の1行を描画する（リンク付きの行は外部ならリンクを新しいタブで開く）
 * @param line - 行の内容
 * @param key - React の key
 * @returns 段落要素
 */
function renderLine(line: Line, key: number) {
  // 段落の共通スタイル（行間を広めにして読みやすくする）
  const p: React.CSSProperties = { margin: '0 0 10px', lineHeight: 2, fontSize: 14, color: '#444' }
  if (typeof line === 'string') return <p key={key} style={p}>{line}</p>
  // http で始まる外部のリンクか（サイト内のリンクは同じタブで開く）
  const external = line.href.startsWith('http')
  return (
    <p key={key} style={p}>
      <a
        href={line.href}
        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
        style={{ color: '#4a6741', textDecoration: 'underline', textUnderlineOffset: 3, wordBreak: 'break-all' }}
      >
        {line.text}
      </a>
    </p>
  )
}

/**
 * 会員規約のページ（/official/member-terms）。会員登録・退会・禁止事項などの利用条件を掲載する
 * @returns 会員規約の画面
 */
export default function MemberTerms() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  return (
    <>
      <PageMeta
        title={t('会員規約', 'Member Terms')}
        description={t('ei8ht plants の会員規約（会員サービスの利用条件）', 'ei8ht plants Member Terms of Use')}
      />

      <div style={{ background: BG, minHeight: '100vh' }}>
        {/* 見出しの帯（白背景・下線） */}
        <div style={{ borderBottom: '1px solid #e8e3da', background: '#fff' }}>
          <div style={{ maxWidth: 800, margin: '0 auto', padding: '52px 24px 44px' }}>
            <p style={{ fontFamily: SANS, fontSize: 12, letterSpacing: '3px', textTransform: 'uppercase', color: 'var(--c-muted)', margin: '0 0 12px' }}>
              Terms
            </p>
            <h1 style={{ fontFamily: SERIF, fontSize: 'clamp(22px, 3.5vw, 32px)', fontWeight: 300, margin: 0, color: '#1c1c1c', letterSpacing: '0.04em', lineHeight: 1.4 }}>
              {t('会員規約', 'Member Terms')}
            </h1>
          </div>
        </div>

        {/* 本文（各条を順に並べる） */}
        <div style={{ maxWidth: 800, margin: '0 auto', padding: '48px 24px 100px', fontFamily: SANS }}>
          {sections.map((s) => (
            <section key={s.title} style={{ marginBottom: 44 }}>
              <h2 style={{ fontFamily: SERIF, fontSize: 19, fontWeight: 400, color: '#1c1c1c', margin: '0 0 16px', paddingBottom: 10, borderBottom: '1px solid #e8e3da', letterSpacing: '0.03em' }}>
                {t(s.title, s.titleEn)}
              </h2>
              {t(s.body, s.bodyEn).map(renderLine)}
            </section>
          ))}
          {/* 制定日と運営者（右寄せ） */}
          <p style={{ textAlign: 'right', fontSize: 13, color: 'var(--c-muted)', margin: 0 }}>
            {t(MEMBER_TERMS_DATE.ja, MEMBER_TERMS_DATE.en)}
            <br />
            {t('ei8ht plants（運営責任者：西澤 政徳）', 'ei8ht plants (Representative: Masanori Nishizawa)')}
          </p>
        </div>
      </div>
    </>
  )
}
