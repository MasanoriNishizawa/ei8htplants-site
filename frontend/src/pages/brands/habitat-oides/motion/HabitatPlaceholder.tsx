import { usePageImageEditMode } from '../../../../lib/pageImages/pageImageEdit'

/** HabitatPlaceholder の引数 */
interface HabitatPlaceholderProps {
  /** 空いている枠のキー（data-testid に使う。例: 'habitat-object-02'） */
  slotKey: string
  /** 大きさ・位置を決める追加のクラス */
  className?: string
}

/**
 * 画像がまだない枠の場所を、大きさだけ保って空けておく（文字は出さない）。
 * 薄い点線の枠を見せるのは、管理画面の編集モードのときだけ（写真を入れる場所が分かるように）。
 * お客様が見る画面では枠線を出さず、透明な空きにする（点線の四角が「謎の物体」に見えないように）。
 * 管理画面で画像を保存するか、habitatMotionSlots.ts の localSrc を書くと、ここが画像に置き換わる。
 * @param props.slotKey - 空いている枠のキー
 * @param props.className - 大きさ・位置を決める追加のクラス
 * @returns 薄い枠の要素（読み上げの対象外）
 */
export default function HabitatPlaceholder({ slotKey, className }: HabitatPlaceholderProps) {
  // 管理画面のプレビュー（編集モード）かどうか。編集モードのときだけ点線の枠を見せる
  const editMode = usePageImageEditMode()
  return (
    <div
      className={['habitat-placeholder', editMode ? 'habitat-placeholder--edit' : null, className].filter(Boolean).join(' ')}
      data-testid={`habitat-placeholder-${slotKey}`}
      aria-hidden="true"
    />
  )
}
