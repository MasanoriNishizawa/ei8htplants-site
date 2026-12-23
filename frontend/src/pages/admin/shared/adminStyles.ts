import type { CSSProperties } from 'react'

/**
 * 管理画面で共通に使うインラインスタイルの定数。
 * 同じ値の定義を画面ごとに持たないよう、ここに集める（値が少しずつ違うものは各画面に残す）
 */

/** エラー文を赤い枠で目立たせる表示（文字は赤・淡い赤の背景と枠・下に 16px の余白） */
export const errorBoxStyle: CSSProperties = {
  color: '#c0392b', fontSize: 13, margin: '0 0 16px', padding: '8px 14px',
  background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0',
}

/** フォームの標準の入力欄（幅いっぱい・文字 15px・白背景・細い枠） */
export const inputStyle: CSSProperties = {
  padding: '10px 14px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 15,
  fontFamily: 'inherit', background: '#ffffff', width: '100%', boxSizing: 'border-box',
}

/** 狭い欄で使う小さめの入力欄（幅いっぱい・文字 14px・白背景。出演者・ラインナップなどの編集用） */
export const compactInputStyle: CSSProperties = {
  width: '100%', padding: '9px 12px', border: '1px solid #dddde8', borderRadius: 4,
  fontSize: 14, fontFamily: 'inherit', background: '#fff', boxSizing: 'border-box',
}

/** 注文・会員の一覧で使う、絞り込み・選択用の小さな入力欄（文字 13px・押せる見た目のカーソル） */
export const compactControlStyle: CSSProperties = {
  padding: '6px 10px', border: '1px solid #dddde8', fontSize: 13,
  fontFamily: 'inherit', color: 'var(--c-ink)', background: '#fff',
  cursor: 'pointer', outline: 'none',
}
