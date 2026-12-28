// 会員の画面（/member/...）で共通に使う見た目の値（インラインスタイル）。
// サイトの書体・色の変数（--font-heading・--c-ink・--c-border・--c-green）に合わせた、落ち着いた雑誌風の値。角は丸めない

/** 入力欄（枠線だけの四角い欄。お問い合わせ画面と同じ） */
export const memberInputStyle: React.CSSProperties = {
  width: '100%',
  padding: '10px 12px',
  border: '1px solid var(--c-border)',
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
  display: 'block', fontSize: 12, letterSpacing: '0.14em', color: 'var(--c-muted)', marginBottom: 6,
}

/** 白い枠（フォーム・情報の入れ物。お問い合わせ画面のフォームと同じ） */
export const memberPanelStyle: React.CSSProperties = {
  background: 'var(--c-surface)', border: '1px solid var(--c-border)', borderRadius: 0, padding: 'clamp(20px, 5vw, 40px)', marginBottom: 24,
}

/** 枠の中の小見出し（小さめの大文字・下に薄い線） */
export const memberSectionTitleStyle: React.CSSProperties = {
  fontFamily: 'var(--font-heading)', fontSize: 20, fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', color: 'var(--c-ink)', margin: '0 0 16px',
}

/** 主のボタン（濃い塗り。お問い合わせ画面の送信ボタンと同じ） */
export const memberPrimaryButtonStyle: React.CSSProperties = {
  width: '100%', padding: 16, background: 'var(--c-accent, var(--c-green))', color: '#FFFFFF', border: 'none', fontSize: 15, letterSpacing: '0.16em',
  cursor: 'pointer', fontFamily: 'inherit', marginTop: 24, borderRadius: 0,
}

/** 副のボタン（白地に枠線） */
export const memberSecondaryButtonStyle: React.CSSProperties = {
  padding: '10px 24px', background: 'transparent', color: 'var(--c-ink)', border: '1px solid var(--c-border)', fontSize: 13, letterSpacing: '0.14em',
  cursor: 'pointer', fontFamily: 'inherit', borderRadius: 0,
}

/** 文字のリンク（濃い文字・下線） */
export const memberTextLinkStyle: React.CSSProperties = {
  color: 'var(--c-muted)', fontSize: 13, letterSpacing: '0.1em', textDecoration: 'underline', textUnderlineOffset: 4,
}
