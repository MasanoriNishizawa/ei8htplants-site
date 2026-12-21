// 会員の画面（/member/...）で共通に使う見た目の値（インラインスタイル）。
// 公開サイトのお問い合わせ画面（pages/Contact.tsx）と同じ書体・余白・色に合わせる

/** 入力欄（枠線だけの四角い欄。お問い合わせ画面と同じ） */
export const memberInputStyle: React.CSSProperties = {
  width: '100%',
  padding: '10px 12px',
  border: '1px solid #ddd',
  fontSize: 16,
  fontFamily: 'inherit',
  outline: 'none',
  background: '#fff',
  boxSizing: 'border-box',
  color: 'var(--c-ink)',
  borderRadius: 0,
}

/** 入力欄の見出し（小さめの大文字・灰色） */
export const memberLabelStyle: React.CSSProperties = {
  display: 'block', fontSize: 12, letterSpacing: '1.5px', textTransform: 'uppercase', color: 'var(--c-muted)', marginBottom: 6,
}

/** 白い枠（フォーム・情報の入れ物。お問い合わせ画面のフォームと同じ） */
export const memberPanelStyle: React.CSSProperties = {
  background: '#ffffff', border: '1px solid var(--c-border)', borderRadius: 4, padding: 'clamp(20px, 5vw, 40px)', marginBottom: 24,
}

/** 枠の中の小見出し（小さめの大文字・下に薄い線） */
export const memberSectionTitleStyle: React.CSSProperties = {
  fontSize: 12, letterSpacing: 2, textTransform: 'uppercase', color: 'var(--c-muted)', margin: '0 0 16px', paddingBottom: 8, borderBottom: '1px solid #f0f0f0',
}

/** 主のボタン（濃い塗り。お問い合わせ画面の送信ボタンと同じ） */
export const memberPrimaryButtonStyle: React.CSSProperties = {
  width: '100%', padding: 16, background: 'var(--c-ink)', color: '#fff', border: 'none', fontSize: 15, letterSpacing: '1.5px',
  cursor: 'pointer', fontFamily: 'inherit', marginTop: 24, borderRadius: 4,
}

/** 副のボタン（白地に枠線） */
export const memberSecondaryButtonStyle: React.CSSProperties = {
  padding: '10px 20px', background: '#fff', color: 'var(--c-ink)', border: '1px solid var(--c-border)', fontSize: 14, letterSpacing: '0.06em',
  cursor: 'pointer', fontFamily: 'inherit', borderRadius: 4,
}

/** 文字のリンク（濃い文字・下線） */
export const memberTextLinkStyle: React.CSSProperties = {
  color: 'var(--c-ink)', fontSize: 14, letterSpacing: '0.04em', textDecoration: 'underline', textUnderlineOffset: 3,
}
