"""アップロードされた画像を、保存の前に縮小・圧縮するモジュール（Pillow を使う）。

Supabase の通信量（Cached Egress）の上限超過への対策として、管理画面からの画像のアップロード
（routes/upload.py）と、既存の画像を縮小する 1 回限りのスクリプト（scripts/optimize_existing_images.py）の
両方から、同じ関数 optimize_image を呼ぶ（処理をコピーしない）。

方針:
- 長辺が MAX_LONG_SIDE（2400px）を超えるときだけ、縦横比を保って縮小する（拡大はしない。LANCZOS）。横幅いっぱいの写真を Retina の画面で見ても甘くならない大きさ。
- EXIF の向きを画像に反映してから縮小し、保存するときは EXIF（位置情報などの個人情報）を残さない。
- 形式は変えない（JPEG は JPEG、PNG は PNG、WebP は WebP のまま）。
- GIF と、動く PNG・WebP は壊さないために触らない。
- 処理に失敗したときは、元のデータをそのまま返す（このとき EXIF が残ることがある）。
  処理した結果が元より大きいときも元を返すが、元に EXIF が付いているときだけは、EXIF のない結果を返す。
- iPhone などの JPEG（Pillow では MPO）は JPEG として扱い、先頭の 1 枚だけを JPEG で保存する。
- 中身が極端に大きい画像（ピクセル数が形式ごとの上限を超える）は ImageTooLargeError にする（メモリ枯渇の防止）。
"""
import io
import logging

from PIL import Image, ImageOps

# 変数の内容: logger: モジュール名を使って記録するロガー。
logger = logging.getLogger(__name__)

# 縮小後の長辺の最大ピクセル数。これを超える画像だけ縮小する
MAX_LONG_SIDE = 2400
# JPEG・WebP を保存するときの品質（0〜100）
QUALITY = 85
# JPEG の最大ピクセル数（縦 × 横）。JPEG は読み込みの段階で縮めて（draft）展開するため、メモリが少なくて済む
MAX_PIXELS_JPEG = 80_000_000
# プログレッシブ JPEG・CMYK の JPEG の最大ピクセル数。これらは draft（縮めて展開）が効かず、
# 全画素分の係数を持って展開するため（計測: 8000 万ピクセルで 562MB・CMYK のプログレッシブは 722MB）、低くする。
# 3000 万ピクセルでの最大メモリ（macOS・ru_maxrss）: プログレッシブ RGB 約 183MB・プログレッシブ CMYK 約 347MB
MAX_PIXELS_JPEG_HEAVY = 30_000_000
# PNG の最大ピクセル数。縮小の前に全体を展開する（RGBA で 1 ピクセル 4 バイト＋縮小などの途中のコピー）。
# 2500 万ピクセルの RGBA の PNG で、処理中のメモリの最大が約 275MB（macOS・ru_maxrss で計測）。
# アプリ本体の約 130MB と合わせて、Render の無料枠（512MB）に収まる
MAX_PIXELS_PNG = 25_000_000
# WebP の最大ピクセル数。WebP は展開と書き出しで 1 ピクセルあたりのメモリが PNG の 2 倍以上かかる
# （計測: 1000 万ピクセルで最大約 270MB、2500 万ピクセルで約 440MB）ため、PNG より低くする
MAX_PIXELS_WEBP = 10_000_000
# Pillow 自身の「画像爆弾」の検査（この 2 倍を超えると Image.open が例外を出す）は、最大の JPEG の値にそろえる
Image.MAX_IMAGE_PIXELS = MAX_PIXELS_JPEG


class ImageTooLargeError(ValueError):
    """画像のピクセル数が形式ごとの上限を超えるときの例外（呼び出し側が 400 などで断る）。"""


def _has_alpha(im: Image.Image) -> bool:
    """画像が透過（アルファ）を持つかを返す。

    Args:
        im: Pillow の画像

    Returns:
        透過があれば True
    """
    # 1. アルファチャンネルを持つモード、または パレットの透過情報を持つ場合は透過あり
    return im.mode in ('RGBA', 'LA', 'PA') or 'transparency' in im.info


def sniff_content_type(data: bytes) -> str | None:
    """バイト列の先頭（ファイル署名）から、画像の Content-Type を返す。

    Args:
        data: 画像のバイト列

    Returns:
        image/jpeg・image/png・image/gif・image/webp のいずれか。判別できなければ None
    """
    # 1. 先頭のバイトで判定する（申告や拡張子ではなく、実際に保存する中身の形式に合わせるため）
    if data.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if data.startswith((b'GIF87a', b'GIF89a')):
        return 'image/gif'
    if data[:4] == b'RIFF' and data[8:12] == b'WEBP':
        return 'image/webp'
    return None


def long_side(data: bytes) -> int | None:
    """画像の長辺（ピクセル）を返す（展開しない。大きさだけ読む）。

    Args:
        data: 画像のバイト列

    Returns:
        幅と高さの大きい方。画像として開けなければ None
    """
    # 1. ヘッダーだけ読んで大きさを返す
    try:
        with Image.open(io.BytesIO(data)) as im:
            return max(im.size)
    except Exception:
        return None


def optimize_image(data: bytes) -> bytes:
    """画像のバイト列を縮小・圧縮して返す。失敗したときや効果が無いときは元のバイト列を返す。

    Args:
        data: 元の画像（JPEG・PNG・WebP・GIF のいずれか）

    Returns:
        縮小・圧縮後のバイト列。GIF・動く画像・処理に失敗した・元より大きくなった場合は data そのまま。

    Raises:
        ImageTooLargeError: ピクセル数が形式ごとの上限（JPEG 8000 万・プログレッシブ/CMYK の JPEG 3000 万・PNG 2500 万・WebP 1000 万）を超えるとき
    """
    try:
        # 1. 画像として開く（ここではまだ中身を展開しない。大きさと形式だけ分かる）
        # 変数の内容: im: 開いた画像、fmt: 実際の形式（JPEG・PNG・WEBP・GIF など）
        im = Image.open(io.BytesIO(data))
        fmt = im.format
        # MPO（iPhone などの JPEG）は JPEG として扱う（先頭の 1 枚だけを JPEG で保存する）
        is_mpo = fmt == 'MPO'
        if is_mpo:
            fmt = 'JPEG'
        # 2. ピクセル数が多すぎれば、展開する前に断る（JPEG は draft で縮めて展開できるので上限が高い）
        limit = {'JPEG': MAX_PIXELS_JPEG, 'PNG': MAX_PIXELS_PNG}.get(fmt, MAX_PIXELS_WEBP)
        # プログレッシブ JPEG・CMYK の JPEG は draft が効かずメモリを食うので、上限を下げる（展開の前に判定する）
        if fmt == 'JPEG' and (im.info.get('progressive') or im.info.get('progression') or im.mode == 'CMYK'):
            limit = MAX_PIXELS_JPEG_HEAVY
        if im.width * im.height > limit:
            raise ImageTooLargeError('画像のピクセル数が上限を超えています')
        # 3. 触らない画像（GIF・動く PNG/WebP・未対応の形式）は元のまま返す
        if fmt not in ('JPEG', 'PNG', 'WEBP') or (getattr(im, 'n_frames', 1) > 1 and not is_mpo):
            return data
        # 4. 色の情報（ICC プロファイル）だけは残す。EXIF・位置情報は残さない
        # 変数の内容: icc: ICC プロファイル（無ければ None）
        icc = im.info.get('icc_profile')
        has_alpha = _has_alpha(im)
        # 変数の内容: has_exif: 元に EXIF・XMP（位置情報などを含みうる）が付いているか
        # （XMP にも位置情報が入りうるので、XMP も同じに扱う。JPEG・WebP は 'xmp'、PNG は 'XML:com.adobe.xmp'）
        has_exif = bool(im.info.get('exif') or im.info.get('xmp') or im.info.get('XML:com.adobe.xmp'))
        # 5. JPEG で大きく縮小するときは、読み込みの段階で縮めてメモリを節約する（draft は縮小の目安より小さくならない）
        if fmt == 'JPEG' and max(im.size) > MAX_LONG_SIDE:
            im.draft(None, (MAX_LONG_SIDE, MAX_LONG_SIDE))
        # 6. EXIF の向きを画像に反映する（反映した画像には EXIF の向きは残らない）
        # （向きの指定が無ければ呼ばない。呼ぶと全体のコピーができ、メモリが 1 枚分増えるため）
        if im.getexif().get(0x0112, 1) not in (0, 1):
            im = ImageOps.exif_transpose(im)
        # 7. 長辺が上限を超えるときだけ縦横比を保って縮小する（拡大しない）
        if max(im.size) > MAX_LONG_SIDE:
            # パレット画像は LANCZOS が効かない（最近傍になる）ため、先に RGB / RGBA にする
            if im.mode == 'P':
                im = im.convert('RGBA' if has_alpha else 'RGB')
            elif fmt == 'JPEG' and im.mode not in ('RGB', 'L'):
                im = im.convert('RGB')
                icc = None  # CMYK のプロファイルは RGB には合わないので外す
            scale = MAX_LONG_SIDE / max(im.size)
            new_size = (max(1, round(im.width * scale)), max(1, round(im.height * scale)))
            im = im.resize(new_size, Image.Resampling.LANCZOS)
        # 8. 元の形式のまま保存する（EXIF は渡さないので残らない）
        # 変数の内容: out: 保存先のバッファ、kwargs: 形式ごとの保存オプション
        out = io.BytesIO()
        if fmt == 'JPEG':
            if im.mode not in ('RGB', 'L'):
                im = im.convert('RGB')
                icc = None  # CMYK のプロファイルは RGB には合わないので外す
            kwargs = {'quality': QUALITY, 'progressive': True, 'optimize': True}
        elif fmt == 'PNG':
            kwargs = {'optimize': True}
        else:
            kwargs = {'quality': QUALITY}
        if icc:
            kwargs['icc_profile'] = icc
        im.save(out, format=fmt, **kwargs)
        result = out.getvalue()
        # 9. 結果が元より大きければ元を使う。ただし元に EXIF が付いているときは、EXIF のない結果を使う
        return result if (len(result) < len(data) or has_exif) else data
    except ImageTooLargeError:
        raise
    except Image.DecompressionBombError as e:
        # Pillow 自身の検査（上限の 2 倍超）も「大きすぎる」として扱う
        raise ImageTooLargeError('画像のピクセル数が上限を超えています') from e
    except Exception as e:
        # 画像として開けない・Pillow が失敗した: 元のまま保存する（画像の中身はログに出さない）
        logger.warning('画像の縮小に失敗したため元のまま保存します: %s', type(e).__name__)
        return data
