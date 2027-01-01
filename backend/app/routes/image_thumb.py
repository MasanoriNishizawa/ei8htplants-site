"""公開中の写真を、表示する大きさに縮めた WebP で返す配信口（/img/thumb/...）。

背景: 一覧の小さな枠にも元の写真（1 枚 0.5〜2MB）をそのまま使っていたため、ショップの一覧で約 16MB を読み込んでいた。
Supabase の無料プランには画像の縮小の機能が無いので、このサーバーで縮めて返す。

- パスは /img/ の下に置く。Cloudflare が拡張子（.webp）で覚えるので、縮小は場所ごとにほぼ最初の 1 回だけで済む
  （/api/ の下は Cloudflare に覚えられない）。長期キャッシュのヘッダーは app/spa/cache.py の /img/ の規則が付ける。
- アップロードのたびにファイル名が新しくなるので、同じ URL の中身が古くなることはない。
- 作った画像はサーバーの一時フォルダにも残す（Cloudflare の別の拠点から来たときに作り直さないため。再起動・デプロイで消える）。
- 読むのは自分のバケット images の「UUID.拡張子」だけ（好きな URL を読ませない）。幅も決まった 5 種類だけ。
- 縮小できない・混み合っているときは、元の写真へ一時的に転送する（写真が消えないように。転送は覚えさせない）。
"""
import io
import logging
import os
import re
import tempfile
import threading

import httpx
from fastapi import APIRouter, HTTPException
from fastapi.responses import RedirectResponse, Response
from PIL import Image, ImageOps

from ..config import SUPABASE_URL
from ..image_optimize import MAX_PIXELS_JPEG

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# router_registry から prefix なしで登録する、このモジュールのルーター。
router = APIRouter(tags=['image-thumb'])

# 作れる幅（ピクセル）。フロントの lib/image/thumb.ts の THUMB_WIDTHS と同じにする
ALLOWED_WIDTHS = frozenset({160, 480, 960, 1600, 2400})
# WebP の品質（0〜100）
WEBP_QUALITY = 80
# 元の写真として読む最大のバイト数（アップロードの上限 10MB に余裕を足したもの）
MAX_SOURCE_BYTES = 12 * 1024 * 1024
# 読み込みの段階で縮められない画像（PNG・WebP・プログレッシブや CMYK の JPEG）の最大ピクセル数。
# アップロードした写真は長辺 2400px 以下（最大 576 万）なので、ふつうは超えない。2 件同時に展開してもメモリが足りるように、
# アップロードの上限（image_optimize.py）より低くする。超えたものは元の写真のまま見せる
MAX_FULL_DECODE_PIXELS = 8_000_000
# 受け付けるファイル名（upload.py が付ける「UUID.拡張子」だけ。gif は動きが消えるので扱わない）
_NAME_RE = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(?:jpg|jpeg|png|webp)')
# 同時に受け付ける数（スレッドプールをこの配信だけで使い切り、ほかの API を待たせないため）
_admission = threading.BoundedSemaphore(16)
# 同時に縮小する数（展開でメモリを使うため、Render の 512MB に収まるように絞る）
_resizing = threading.BoundedSemaphore(2)
# 縮小の順番を待つ最長の秒数
_RESIZE_WAIT_SECONDS = 8
# 作った画像を残す一時フォルダ（プロセスごとに新しく作る。中身は「公開中の写真の数 × 幅 5 種類」までしか増えない）
_cache_dir = tempfile.mkdtemp(prefix='img-thumb-')
# 元の写真を読むクライアント（接続を使い回す。転送は追わない）
_client = httpx.Client(timeout=10.0, follow_redirects=False)


def _fetch_source(url: str) -> bytes | None:
    """元の写真を読む。

    Args:
        url: バケット images の公開 URL

    Returns:
        写真のバイト列。大きすぎるときは None

    Raises:
        HTTPException(404): 写真が無いとき
        httpx.HTTPError: 通信の失敗、またはそのほかのエラーの応答のとき
    """
    with _client.stream('GET', url) as res:
        # 1. 無い写真は 404 にする（Supabase は無いファイルに 400 を返す）
        if res.status_code in (400, 404):
            raise HTTPException(status_code=404, detail='画像が見つかりません')
        res.raise_for_status()
        # 2. 上限を超えたら途中でやめる（全部をメモリに読まない）
        # 変数の内容: data: 読み込んだバイト列
        data = bytearray()
        for chunk in res.iter_bytes():
            data.extend(chunk)
            if len(data) > MAX_SOURCE_BYTES:
                return None
        return bytes(data)


def _read_cache(path: str) -> bytes | None:
    """一時フォルダに残した縮小画像を読む。

    Args:
        path: 縮小画像のパス

    Returns:
        WebP のバイト列。まだ無い・読めないときは None
    """
    try:
        with open(path, 'rb') as f:
            return f.read()
    except OSError:
        return None


def _write_cache(path: str, data: bytes) -> None:
    """縮小画像を一時フォルダに残す。失敗しても配信は続ける（次にまた作る）。

    Args:
        path: 縮小画像のパス
        data: WebP のバイト列

    Returns:
        なし。
    """
    # 1. 書きかけのファイルを読まれないよう、別名で書き終えてから名前を変える
    # 変数の内容: temp: 書いている間だけの名前
    temp = f'{path}.{threading.get_ident()}.tmp'
    try:
        with open(temp, 'wb') as f:
            f.write(data)
        os.replace(temp, path)
    except OSError as e:
        logger.warning('縮小画像を一時フォルダに残せませんでした: %s', type(e).__name__)
        # 2. 途中まで書いたファイルを残さない
        try:
            os.remove(temp)
        except OSError:
            pass


def make_thumb(data: bytes, width: int) -> bytes | None:
    """写真を指定の幅に縮めた WebP を作る（拡大はしない）。

    Args:
        data: 元の写真のバイト列
        width: 縮めたあとの幅（ピクセル）

    Returns:
        WebP のバイト列。動く画像・ピクセル数が多すぎる画像は None
    """
    with Image.open(io.BytesIO(data)) as source:
        # 1. 展開の前に、動く画像とピクセル数が多すぎる画像を断る
        # 変数の内容: is_jpeg: JPEG か（MPO は iPhone などの JPEG）、can_draft: 読み込みの段階で縮められる JPEG か
        is_jpeg = source.format in ('JPEG', 'MPO')
        if getattr(source, 'n_frames', 1) > 1 and not is_jpeg:
            return None
        can_draft = is_jpeg and source.mode != 'CMYK' and not (
            source.info.get('progressive') or source.info.get('progression'))
        if source.width * source.height > (MAX_PIXELS_JPEG if can_draft else MAX_FULL_DECODE_PIXELS):
            return None
        # 2. 色の情報（ICC プロファイル）を控える。CMYK のものは RGB に合わないので使わない
        icc = source.info.get('icc_profile') if source.mode != 'CMYK' else None
        # 3. JPEG は読み込みの段階で縮めて、メモリと時間を節約する（横向きの指定に備え、縦横とも width 以上を残す）
        if is_jpeg:
            source.draft(None, (width, width))
            # 細長い写真などは読み込みの段階で縮まらないので、実際に展開する大きさでも確かめる
            if source.width * source.height > MAX_FULL_DECODE_PIXELS:
                return None
        # 4. 向きを反映し、WebP で保存できる色の形式にする（どちらも画像全体のコピーができるので、必要なときだけ行う）
        # 変数の内容: im: 加工中の画像、mode: 保存する色の形式（透過があれば RGBA）
        im = source
        if im.getexif().get(0x0112, 1) not in (0, 1):
            im = ImageOps.exif_transpose(im)
        mode = 'RGBA' if im.mode in ('RGBA', 'LA', 'PA') or 'transparency' in im.info else 'RGB'
        if im.mode != mode:
            im = im.convert(mode)
        # 5. 幅が大きいときだけ、縦横比を保って縮める
        if im.width > width:
            im = im.resize((width, max(1, round(im.height * width / im.width))), Image.Resampling.LANCZOS)
        # 6. WebP で保存する（EXIF・位置情報は渡さないので残らない）
        # 変数の内容: out: 保存先のバッファ、options: 保存の設定
        out = io.BytesIO()
        options = {'quality': WEBP_QUALITY, 'method': 2, 'exif': b''}
        if icc:
            options['icc_profile'] = icc
        im.save(out, format='WEBP', **options)
        return out.getvalue()


# 変数の内容: _WIDTH_TEXTS: 受け付ける幅の表記（'0480' などの別の書き方や数字でない値を 404 にするため、文字のまま比べる）
_WIDTH_TEXTS = frozenset(str(w) for w in ALLOWED_WIDTHS)


@router.get('/img/thumb/{width}/{name}.webp')
def get_thumb(width: str, name: str) -> Response:
    """写真を指定の幅の WebP で返す（ログイン不要。元の写真も公開のもの）。

    Args:
        width: 幅（ALLOWED_WIDTHS のどれか）
        name: 元のファイル名（UUID.拡張子）

    Returns:
        WebP の画像。縮められないときは元の写真への転送（302・キャッシュなし）

    Raises:
        HTTPException(404): 幅・ファイル名が決まった形でない、または写真が無いとき
    """
    # 1. 幅とファイル名を確かめる（決まった形以外は読みに行かない）
    if width not in _WIDTH_TEXTS or not _NAME_RE.fullmatch(name):
        raise HTTPException(status_code=404, detail='画像が見つかりません')
    # 2. 前に作ったものが残っていれば、それを返す
    # 変数の内容: cache_path: 一時フォルダの中のパス（幅とファイル名は上で確かめた決まった形だけ）
    cache_path = os.path.join(_cache_dir, f'{width}-{name}.webp')
    cached = _read_cache(cache_path)
    if cached:
        return Response(cached, media_type='image/webp')
    # 変数の内容: source_url: 元の写真の公開 URL、fallback: 縮められないときに返す転送
    source_url = f'{SUPABASE_URL.rstrip("/")}/storage/v1/object/public/images/{name}'
    fallback = RedirectResponse(source_url, status_code=302, headers={'Cache-Control': 'no-store'})
    # 3. 混み合っているときは待たせず、元の写真へ転送する
    if not _admission.acquire(blocking=False):
        return fallback
    try:
        # 4. 元の写真を読む
        data = _fetch_source(source_url)
        if data is None:
            return fallback
        # 5. 順番を待って縮める（待ちすぎるときは元の写真へ転送する）
        if not _resizing.acquire(timeout=_RESIZE_WAIT_SECONDS):
            return fallback
        try:
            # 待っている間に別の要求が同じものを作っていれば、それを使う
            cached = _read_cache(cache_path)
            if cached:
                return Response(cached, media_type='image/webp')
            thumb = make_thumb(data, int(width))
            # 6. 枠を返す前に残す（待っている要求が、同じものを作り直さないため）
            if thumb:
                _write_cache(cache_path, thumb)
        finally:
            _resizing.release()
        return Response(thumb, media_type='image/webp') if thumb else fallback
    except HTTPException:
        raise
    except Exception as e:
        # 7. 通信や画像の処理の失敗でも写真が消えないよう、元の写真へ転送する
        logger.warning('縮小画像を作れなかったため元の画像へ転送します: %s', type(e).__name__)
        return fallback
    finally:
        _admission.release()
