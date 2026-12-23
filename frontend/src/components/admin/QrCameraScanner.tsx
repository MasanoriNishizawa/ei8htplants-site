import { useEffect, useRef, useState } from 'react'

/** ブラウザ標準の BarcodeDetector の最小の型（TypeScript の標準の型には入っていないため、使う分だけ宣言する） */
interface BarcodeDetectorLike {
  /** 映像の 1 コマから QR を探す */
  detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]>
}
/** BarcodeDetector のコンストラクターの型 */
type BarcodeDetectorCtor = new (options?: { formats: string[] }) => BarcodeDetectorLike

/** 映像を調べる間隔（ミリ秒。端末の負荷とバッテリーを抑えるため、毎コマは調べない） */
const SCAN_INTERVAL_MS = 150
/** QR の読み取りに使う画像の横幅の上限（ピクセル。大きい映像は縮めて、読み取りを軽くする） */
const SCAN_MAX_WIDTH = 640

/** 読み取れなかった理由（denied=許可されなかった / no-camera=カメラが無い / unsupported=ブラウザが非対応 / failed=そのほか） */
export type ScannerFailure = 'denied' | 'no-camera' | 'unsupported' | 'failed'

/** QrCameraScanner が受け取る値 */
interface QrCameraScannerProps {
  /** QR を読み取れたときに呼ぶ（読み取った文字列。1 回だけ呼び、そのあとカメラを止める） */
  onDetect: (text: string) => void
  /** 閉じるボタンを押したときに呼ぶ */
  onClose: () => void
}

/**
 * 失敗の理由を管理者への案内の文にする
 * @param failure - 失敗の理由
 * @returns 案内の文
 */
function scannerFailureMessage(failure: ScannerFailure): string {
  switch (failure) {
    case 'denied': return 'カメラの使用が許可されていません。ブラウザの設定でこのサイトのカメラを許可してから、もう一度お試しください。'
    case 'no-camera': return 'カメラが見つかりません。カメラのある端末で開いてください。'
    case 'unsupported': return 'このブラウザではカメラを使えません。Safari か Chrome の最新版で、https の画面から開いてください。'
    default: return 'カメラを起動できませんでした。ほかのアプリがカメラを使っていないか確かめて、もう一度お試しください。'
  }
}

/**
 * getUserMedia の失敗（DOMException）を、失敗の理由に分ける
 * @param err - 投げられた値
 * @returns 失敗の理由
 */
function classifyCameraError(err: unknown): ScannerFailure {
  /** 例外の名前 */
  const name = err instanceof Error ? err.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no-camera'
  return 'failed'
}

/**
 * スマホなどのカメラで QR を読み取る部品。
 * - 背面カメラを開き、映像を端末の中だけで調べる（画像は保存・送信しない。canvas も使い終わったら捨てる）
 * - ブラウザ標準の BarcodeDetector があればそれを使い、無ければ jsQR（小さな JavaScript の読み取りライブラリ）を、必要になったときだけ読み込んで使う
 * - 読み取れた文字列は onDetect に渡すだけ。ログ・URL・保存には出さない
 * - 画面から外れたとき・閉じたとき・読み取れたときに、必ずカメラを止める
 * 処理の流れ:
 * 1. カメラを開いて video に映す
 * 2. 一定間隔で 1 コマを調べる
 * 3. 読み取れたらカメラを止めて onDetect を 1 回だけ呼ぶ
 * @param props.onDetect - 読み取れたときの処理
 * @param props.onClose - 閉じるときの処理
 * @returns カメラの映像と閉じるボタン
 */
export default function QrCameraScanner({ onDetect, onClose }: QrCameraScannerProps) {
  // カメラの映像を映す video 要素
  const videoRef = useRef<HTMLVideoElement>(null)
  // 最新の onDetect（効果の中から呼ぶため。呼び出し側が毎回新しい関数を渡しても、カメラを開き直さない）
  const onDetectRef = useRef(onDetect)
  onDetectRef.current = onDetect
  // 失敗の理由（無ければ null）
  const [failure, setFailure] = useState<ScannerFailure | null>(null)
  // カメラの起動中か（起動したら映像を出す）
  const [starting, setStarting] = useState(true)

  useEffect(() => {
    // 画面から外れた・読み取れた印（これが true なら、あとから届いた結果を使わない）
    let stopped = false
    // 開いたカメラの映像
    let stream: MediaStream | null = null
    // 次の読み取りのタイマー
    let timer: number | null = null

    /**
     * カメラと読み取りを止める
     * @returns なし
     */
    const stop = () => {
      stopped = true
      if (timer !== null) { window.clearTimeout(timer); timer = null }
      stream?.getTracks().forEach((tr) => tr.stop())
      stream = null
      if (videoRef.current) videoRef.current.srcObject = null
    }

    /**
     * カメラを開いて、読み取りを繰り返す
     * 1. カメラの API が無ければ unsupported
     * 2. 背面カメラを開いて video に映す
     * 3. 読み取りの方法を決める（BarcodeDetector があればそれ、無ければ jsQR）
     * 4. 一定間隔で 1 コマを調べ、読み取れたら止めて onDetect を呼ぶ
     * @returns 終わったら解決する Promise
     */
    const run = async () => {
      // 1. カメラの API の有無
      if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        setFailure('unsupported'); setStarting(false); return
      }
      try {
        // 2. 背面カメラ（無ければ使えるカメラ）を開く。音声は使わない
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      } catch (err) {
        if (!stopped) { setFailure(classifyCameraError(err)); setStarting(false) }
        return
      }
      if (stopped) { stream.getTracks().forEach((tr) => tr.stop()); return }
      /** 映像を映す要素 */
      const video = videoRef.current
      if (!video) { stop(); return }
      video.srcObject = stream
      try { await video.play() } catch { /* 自動再生が拒否されても、映像が届けば調べられるので無視する */ }
      setStarting(false)
      // 3. 読み取りの方法
      /** ブラウザ標準の読み取り（対応していれば） */
      const Detector = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
      /** 標準の読み取り器（QR だけを探す。作れなければ null にして jsQR に切り替える） */
      let native: BarcodeDetectorLike | null = null
      if (Detector) { try { native = new Detector({ formats: ['qr_code'] }) } catch { native = null } }
      /** jsQR の関数（標準の読み取りが使えないときだけ読み込む） */
      let jsQR: typeof import('jsqr').default | null = null
      if (!native) {
        try { jsQR = (await import('jsqr')).default } catch { if (!stopped) setFailure('failed'); stop(); return }
      }
      /** jsQR に渡す画像を描く canvas（使うときに 1 つだけ作り、画面には出さない） */
      const canvas = document.createElement('canvas')
      /** canvas の描画の道具 */
      const ctx = canvas.getContext('2d', { willReadFrequently: true })

      /**
       * 1 コマを調べて、読み取れたら onDetect を呼ぶ。読み取れなければ次のタイマーを仕掛ける
       * 1. 止められていたら何もしない
       * 2. 映像の準備ができていれば、標準の読み取りか jsQR で QR を探す（失敗は無視して次のコマへ）
       * 3. 止められた場合は何もせず終わる
       * 4. 読み取れたらカメラを止めて 1 回だけ渡す。読み取れなければ次のタイマーを仕掛ける
       * @returns 終わったら解決する Promise
       */
      const tick = async () => {
        // 1. 止められていたら何もしない
        if (stopped) return
        /** 読み取れた文字列（無ければ null） */
        let text: string | null = null
        // 2. 映像の準備ができていれば QR を探す
        if (video.readyState >= 2 && video.videoWidth > 0) {
          try {
            if (native) {
              /** 見つかった QR */
              const found = await native.detect(video)
              text = found.length > 0 ? found[0].rawValue : null
            } else if (jsQR && ctx) {
              /** 縮小する倍率 */
              const scale = Math.min(1, SCAN_MAX_WIDTH / video.videoWidth)
              canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
              canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
              /** 画素のデータ */
              const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
              /** jsQR の結果 */
              const code = jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })
              text = code ? code.data : null
            }
          } catch {
            // 1 コマの失敗は無視して、次のコマで続ける（内容はログに出さない）
            text = null
          }
        }
        // 3. 探している間に止められたら何もしない
        if (stopped) return
        if (text) {
          // 4. 読み取れた: カメラを止めてから 1 回だけ渡す
          stop()
          onDetectRef.current(text)
          return
        }
        // 4. 読み取れなかったので次のコマを仕掛ける
        timer = window.setTimeout(() => { void tick() }, SCAN_INTERVAL_MS)
      }
      void tick()
    }

    void run()
    // 画面から外れたら、必ずカメラを止める
    return stop
  }, [])

  return (
    <div>
      {/* カメラの映像（枠は細い線だけ。playsInline は iPhone で全画面にならず、その場で映すために必要） */}
      <div style={{ position: 'relative', width: '100%', maxWidth: 420, margin: '0 auto', background: '#000', border: '1px solid var(--c-border)', aspectRatio: '1 / 1', overflow: 'hidden' }}>
        <video ref={videoRef} playsInline muted aria-label="カメラの映像" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
      </div>
      {starting && !failure && <p role="status" style={{ fontSize: 14, color: 'var(--c-muted)', textAlign: 'center' }}>カメラを起動しています...</p>}
      {!starting && !failure && <p role="status" style={{ fontSize: 14, color: 'var(--c-muted)', textAlign: 'center' }}>お客様の会員証の QR を、枠の中に映してください。</p>}
      {failure && <p role="alert" style={{ fontSize: 14, color: '#721c24', background: '#f8d7da', padding: '10px 14px', margin: '12px 0' }}>{scannerFailureMessage(failure)}</p>}
      <div style={{ textAlign: 'center', marginTop: 12 }}>
        <button type="button" onClick={onClose} style={{ minHeight: 48, padding: '0 28px', fontSize: 16, border: '1px solid var(--c-border)', background: '#fff', cursor: 'pointer', fontFamily: 'inherit' }}>閉じる</button>
      </div>
    </div>
  )
}
