import { cloneElement, isValidElement, useId } from 'react'

/** Field の項目名に使う見た目（小さな大文字・ゆるい字間・下に 6px の余白） */
const fieldLabelStyle: React.CSSProperties = { display: 'block', fontSize: 12, letterSpacing: 1, color: 'var(--c-muted)', textTransform: 'uppercase', marginBottom: 6 }

/**
 * ラベル付きフォームフィールドのラッパーコンポーネント（イベント公開ページの編集画面で共通に使う）
 * 1. 中身が input・textarea・select の1つだけなら、useId で作った id を付けて label の htmlFor で結び付ける
 *    （項目名を押すと入力欄に移り、読み上げでも項目名が入力欄の名前になる）
 * 2. それ以外（画像の選択・表示だけの欄など）は、結び付ける先が無いので項目名を文字として出す
 * @param props.label - フィールド上部に表示するラベルテキスト
 * @param props.children - フィールドの入力要素（単独の入力欄、または画像選択 UI など）
 * @returns 項目名と入力要素を含むフォーム領域
 */
export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  /** 入力欄に付ける id（label の htmlFor と結び付ける） */
  const id = useId()
  /** 中身が input・textarea・select の1つだけなら true */
  const single = isValidElement<{ id?: string }>(children)
    && typeof children.type === 'string'
    && ['input', 'textarea', 'select'].includes(children.type)
  return (
    <div style={{ marginBottom: 14 }}>
      {single ? (
        <>
          {/* 1. 項目名と入力欄を id で結び付ける */}
          <label htmlFor={id} style={fieldLabelStyle}>{label}</label>
          {cloneElement(children, { id })}
        </>
      ) : (
        <>
          {/* 2. 結び付ける先が無い欄は項目名を通常の文字で出す */}
          <span style={fieldLabelStyle}>{label}</span>
          {children}
        </>
      )}
    </div>
  )
}
