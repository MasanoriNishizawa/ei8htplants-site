import { CARRIERS } from './orderPresentation'
import { errorBoxStyle, compactControlStyle } from '../shared/adminStyles'
import { MobileModalStyle, useMobileModal } from '../shared/useMobileModal'

/** 発送情報モーダルへ親から渡す制御値と操作 */
interface ShipInfoModalProps {
  /** 現在選択している配送会社 */
  carrier: string
  /** お問い合わせ番号の入力欄（1 個口ごとに 1 つ。任意） */
  trackingNumbers: string[]
  /** 発送更新エラー。空文字なら表示しない */
  error: string
  /** 発送情報を保存中か */
  updating: boolean
  /** モーダルを閉じる操作 */
  onClose: () => void
  /** 配送会社の変更を親へ通知する */
  onCarrierChange: (carrier: string) => void
  /** お問い合わせ番号の欄全体の変更（入力・追加・削除）を親へ通知する */
  onTrackingNumbersChange: (trackingNumbers: string[]) => void
  /** 発送確定処理を親へ依頼する */
  onConfirm: () => void
}

/** 発送情報入力モーダルを表示し、入力値と確定操作を親へ渡す。
 * @param props - 入力値、処理状態、親が所有する操作callback
 * @returns 発送情報入力モーダル
 */
export function ShipInfoModal({
  carrier, trackingNumbers, error, updating, onClose, onCarrierChange,
  onTrackingNumbersChange, onConfirm,
}: ShipInfoModalProps) {
  /** オーバーレイへの参照（開いている間だけ描画されるので常に有効。スマホの背景スクロール停止・入力欄の表示に使う） */
  const overlayRef = useMobileModal(true)
  /** 追跡番号の欄の上限（サーバーの上限と同じ 10 件） */
  const MAX_TRACKING = 10
  /** n 番目の欄の値を書き換える */
  const setAt = (index: number, value: string) => onTrackingNumbersChange(trackingNumbers.map((v, i) => i === index ? value : v))
  /** 欄を 1 つ足す（上限まで） */
  const addField = () => { if (trackingNumbers.length < MAX_TRACKING) onTrackingNumbersChange([...trackingNumbers, '']) }
  /** n 番目の欄を削除する（最初の 1 つには削除ボタンを出さない） */
  const removeAt = (index: number) => onTrackingNumbersChange(trackingNumbers.filter((_, i) => i !== index))
  return (
    <div ref={overlayRef} className="admin-modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 300, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      {/* スマホ幅だけ、上寄せ・スクロールにする CSS（PC は変わらない） */}
      <MobileModalStyle />
      <div className="admin-modal-box" role="dialog" aria-modal="true" aria-labelledby="ship-modal-title" style={{ background: '#fff', maxWidth: 420, width: '100%', padding: 32 }}>
        <h3 id="ship-modal-title" style={{ margin: '0 0 20px', fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontWeight: 300, fontSize: 20 }}>発送情報の入力</h3>
        <p style={{ fontFamily: "'Noto Sans JP', sans-serif", fontSize: 13, color: '#555', margin: '0 0 20px', lineHeight: 1.8 }}>
          発送済みに変更すると、お客様へ発送通知メールが送信されます。
        </p>

        <div style={{ marginBottom: 16 }}>
          <label htmlFor="ship-carrier" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>配送会社</label>
          <select
            id="ship-carrier"
            value={carrier}
            onChange={(event) => onCarrierChange(event.target.value)}
            style={{ ...compactControlStyle, width: '100%', boxSizing: 'border-box' }}
          >
            {CARRIERS.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </div>

        {/* お問い合わせ番号。荷物 1 個ごとに欄を足す（ヤマトは 1 個ごとに番号が出る） */}
        <div style={{ marginBottom: 24 }}>
          {trackingNumbers.map((value, index) => (
            <div key={index} style={{ marginBottom: 12 }}>
              <label htmlFor={`ship-tracking-${index}`} style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>
                お問い合わせ番号 {index + 1}{index === 0 ? '（任意）' : ''}
              </label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id={`ship-tracking-${index}`}
                  type="text"
                  maxLength={30}
                  value={value}
                  onChange={(event) => setAt(index, event.target.value)}
                  placeholder="例: 1234-5678-9012"
                  style={{ ...compactControlStyle, flex: 1, minWidth: 0, boxSizing: 'border-box' }}
                />
                {index > 0 && (
                  <button
                    type="button"
                    onClick={() => removeAt(index)}
                    aria-label={`${index + 1}個目の番号を削除`}
                    style={{ padding: '0 12px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', flexShrink: 0 }}
                  >
                    削除
                  </button>
                )}
              </div>
            </div>
          ))}
          <button
            type="button"
            onClick={addField}
            disabled={trackingNumbers.length >= MAX_TRACKING}
            style={{ padding: '8px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: trackingNumbers.length >= MAX_TRACKING ? 'not-allowed' : 'pointer', fontFamily: 'inherit' }}
          >
            番号を追加
          </button>
          {trackingNumbers.length >= MAX_TRACKING && <span style={{ marginLeft: 8, fontSize: 11, color: '#999' }}>10 件までです</span>}
        </div>

        {error && <p role="alert" style={errorBoxStyle}>{error}</p>}

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button
            onClick={onClose}
            disabled={updating}
            style={{ padding: '10px 20px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            キャンセル
          </button>
          <button
            onClick={onConfirm}
            disabled={updating}
            style={{ padding: '10px 24px', background: 'var(--c-ink)', color: '#fff', border: 'none', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            {updating ? '処理中...' : '発送済みにする'}
          </button>
        </div>
      </div>
    </div>
  )
}
