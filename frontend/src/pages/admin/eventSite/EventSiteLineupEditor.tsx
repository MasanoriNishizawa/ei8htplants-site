import type { EventSiteLineupItem } from '../../../lib/api/apiTypes/events'
import EventSiteImageInput from './EventSiteImageInput'
import { Field } from './EventSiteField'
import { compactInputStyle } from '../shared/adminStyles'

/**
 * ラインナップ一覧の表示・編集 UI を担当し、変更操作を親フォームへ通知する。
 * 編集データ・保存状態・API 呼び出しは親が引き続き管理する。
 * 1. 親から受け取った行を既存のカード構造と入力順で表示する
 * 2. 項目編集、追加、削除を対応するコールバックで親へ通知する
 * @param props.items - 編集中のラインナップ一覧
 * @param props.onItemChange - 指定行の部分更新を親へ通知する関数
 * @param props.onRemove - 指定行の削除を親へ通知する関数
 * @param props.onAdd - 空の行の追加を親へ通知する関数
 * @returns ラインナップ編集カードの内容
 */
export default function EventSiteLineupEditor({
  items,
  onItemChange,
  onRemove,
  onAdd,
}: {
  items: EventSiteLineupItem[]
  onItemChange: (index: number, patch: Partial<EventSiteLineupItem>) => void
  onRemove: (index: number) => void
  onAdd: () => void
}) {
  return (
    <>
      {(items ?? []).map((item, i) => (
        <div key={i} style={{ border: '1px solid #e4e4ee', borderRadius: 4, padding: '16px 16px 4px', marginBottom: 12 }}>
          {/* 何件目かと、この1件の削除ボタン */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <span style={{ fontSize: 12, color: 'var(--c-muted)', letterSpacing: 1 }}>ラインナップ {i + 1}</span>
            <button onClick={() => onRemove(i)} style={{ padding: '4px 10px', border: '1px solid #f0b8ae', borderRadius: 2, fontSize: 12, color: '#c0392b', background: 'none', cursor: 'pointer' }}>削除</button>
          </div>
          <Field label="名称">
            <input value={item.title} onChange={(e) => onItemChange(i, { title: e.target.value })} style={compactInputStyle} />
          </Field>
          <Field label="説明">
            <textarea value={item.description ?? ''} onChange={(e) => onItemChange(i, { description: e.target.value })} rows={3} style={{ ...compactInputStyle, resize: 'vertical' }} />
          </Field>
          <Field label="画像">
            <EventSiteImageInput value={item.image_url ?? ''} onChange={(v) => onItemChange(i, { image_url: v })} />
          </Field>
        </div>
      ))}
      <button onClick={onAdd}
        style={{ padding: '9px 20px', border: '1px dashed #b0b0c4', borderRadius: 4, fontSize: 13, color: 'var(--c-muted)', background: 'none', cursor: 'pointer', width: '100%' }}>
        + ラインナップを追加
      </button>
    </>
  )
}
