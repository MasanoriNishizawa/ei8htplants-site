/**
 * カメラの読み取りの部品（components/admin/QrCameraScanner.tsx）のテスト
 * - カメラの API が無い・許可されない・カメラが無いときの案内
 * - 読み取れたら 1 回だけ onDetect を呼び、カメラを止める。画面から外れたときもカメラを止める
 * navigator.mediaDevices と BarcodeDetector は差し替え、本物のカメラは使わない
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import QrCameraScanner from '../QrCameraScanner'

/** 元の mediaDevices（テスト後に戻す） */
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

/**
 * navigator.mediaDevices を差し替える
 * @param value - 差し替える値
 * @returns なし
 */
function setMediaDevices(value: unknown) {
  Object.defineProperty(navigator, 'mediaDevices', { value, configurable: true })
}

afterEach(() => {
  if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
  else delete (navigator as unknown as Record<string, unknown>).mediaDevices
  delete (globalThis as unknown as Record<string, unknown>).BarcodeDetector
  vi.restoreAllMocks()
})

describe('QrCameraScanner の失敗の案内', () => {
  it('カメラの API が無ければ「このブラウザではカメラを使えません」', async () => {
    setMediaDevices(undefined)
    render(<QrCameraScanner onDetect={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('このブラウザではカメラを使えません')
  })

  it('許可されなければ「カメラの使用が許可されていません」', async () => {
    setMediaDevices({ getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'NotAllowedError' })) })
    render(<QrCameraScanner onDetect={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('カメラの使用が許可されていません')
  })

  it('カメラが無ければ「カメラが見つかりません」', async () => {
    setMediaDevices({ getUserMedia: vi.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'NotFoundError' })) })
    render(<QrCameraScanner onDetect={vi.fn()} onClose={vi.fn()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('カメラが見つかりません')
  })
})

describe('QrCameraScanner の読み取り', () => {
  it('読み取れたら 1 回だけ onDetect を呼び、カメラを止める。外れたときも止める', async () => {
    const stopTrack = vi.fn()
    setMediaDevices({ getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) })
    // 映像が届いている状態にする（jsdom の video は再生できないので、必要な値だけ差し替える）
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.spyOn(HTMLVideoElement.prototype, 'readyState', 'get').mockReturnValue(4)
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(640)
    // ブラウザ標準の読み取りの代わり
    ;(globalThis as unknown as Record<string, unknown>).BarcodeDetector = class { detect = vi.fn().mockResolvedValue([{ rawValue: 'READ-VALUE' }]) }
    const onDetect = vi.fn()
    const { unmount } = render(<QrCameraScanner onDetect={onDetect} onClose={vi.fn()} />)
    await waitFor(() => expect(onDetect).toHaveBeenCalledWith('READ-VALUE'))
    expect(onDetect).toHaveBeenCalledTimes(1)
    expect(stopTrack).toHaveBeenCalled()
    unmount()
  })

  it('読み取れる前に画面から外れたらカメラを止める', async () => {
    const stopTrack = vi.fn()
    setMediaDevices({ getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) })
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    ;(globalThis as unknown as Record<string, unknown>).BarcodeDetector = class { detect = vi.fn().mockResolvedValue([]) }
    const { unmount } = render(<QrCameraScanner onDetect={vi.fn()} onClose={vi.fn()} />)
    await screen.findByText(/枠の中に映してください/)
    unmount()
    expect(stopTrack).toHaveBeenCalled()
  })
})
