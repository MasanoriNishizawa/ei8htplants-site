"""
画像の縮小（app/image_optimize.py）・アップロード API での縮小・既存画像の縮小スクリプトのテスト。

- Pillow で作った小さな画像だけを使い、ネットワーク・Supabase にはつながない
- アップロード API は admin_supabase をモックし、保存される中身を確かめる
- スクリプトは Storage クライアントをモックして、dry-run と --apply の動きを確かめる
"""
import importlib.util
import io
import os
import re
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient
import httpx
from PIL import Image
from storage3 import SyncStorageClient

from app import image_optimize
from app.auth import require_auth
from app.image_optimize import ImageTooLargeError, optimize_image
from app.main import app
from app.routes import upload as upload_module


# ---------------------------------------------------------------------------
# ヘルパー: テスト用の画像を作る
# ---------------------------------------------------------------------------

def _noise(size: tuple[int, int], mode: str = 'RGB') -> Image.Image:
    """圧縮しても小さくなりにくい、ざらざらした画像を作る（縮小の効果を確かめやすくする）。

    Args:
        size: (幅, 高さ)
        mode: Pillow のモード

    Returns:
        画像
    """
    # 1. 小さなノイズを引き伸ばして、模様のある画像にする
    raw = os.urandom(64 * 64 * len(mode))
    small = Image.frombytes(mode, (64, 64), raw)
    return small.resize(size, Image.Resampling.BILINEAR)


def _encode(im: Image.Image, fmt: str, **kwargs) -> bytes:
    """画像を指定の形式のバイト列にする。"""
    buf = io.BytesIO()
    im.save(buf, format=fmt, **kwargs)
    return buf.getvalue()


def _open(data: bytes) -> Image.Image:
    """バイト列を Pillow で開く。"""
    return Image.open(io.BytesIO(data))


# ---------------------------------------------------------------------------
# optimize_image（縮小の関数）
# ---------------------------------------------------------------------------

class TestOptimizeImage:
    """optimize_image の動き。"""

    def test_長辺3000pxのJPEGは2400pxになる(self):
        data = _encode(_noise((3000, 1500)), 'JPEG', quality=100)
        out = optimize_image(data)
        im = _open(out)
        assert im.format == 'JPEG'
        assert im.size == (2400, 1200)
        assert len(out) < len(data)

    def test_小さい画像は拡大されない(self):
        data = _encode(_noise((800, 600)), 'PNG')
        out = optimize_image(data)
        assert _open(out).size == (800, 600)

    def test_EXIFの向きが反映されEXIFが消える(self):
        # 幅 300 x 高さ 100 の画像に「90 度回転」の向き（6）と GPS 風の情報を持たせる
        im = _noise((300, 100))
        exif = Image.Exif()
        exif[0x0112] = 6
        exif[0x010F] = 'TestMaker'
        data = _encode(im, 'JPEG', exif=exif.tobytes(), quality=100)
        out = optimize_image(data)
        result = _open(out)
        # 向きが反映されて縦長になり、EXIF は残らない
        assert result.size == (100, 300)
        assert len(result.getexif()) == 0

    def test_透過PNGの透過が残る(self):
        im = _noise((3000, 500), 'RGBA')
        im.putalpha(Image.new('L', im.size, 100))
        out = optimize_image(_encode(im, 'PNG'))
        result = _open(out)
        assert result.format == 'PNG'
        assert result.mode == 'RGBA'
        assert result.size == (2400, 400)
        assert result.getpixel((10, 10))[3] == 100

    def test_PNGはJPEGに変換されず形式を保つ(self):
        out = optimize_image(_encode(_noise((2500, 300)), 'PNG'))
        assert _open(out).format == 'PNG'

    def test_WebPは縮小されWebPのまま(self):
        data = _encode(_noise((3000, 600)), 'WEBP', quality=100)
        out = optimize_image(data)
        im = _open(out)
        assert im.format == 'WEBP'
        assert im.size == (2400, 480)

    def test_GIFはそのまま(self):
        frames = [_noise((3000, 100)).convert('P') for _ in range(2)]
        data = _encode(frames[0], 'GIF', save_all=True, append_images=frames[1:])
        assert optimize_image(data) == data

    def test_壊れたデータは元のまま通る(self):
        broken = b'\xff\xd8\xff\xe0' + b'\x00' * 32
        assert optimize_image(broken) == broken

    def test_結果が元より大きくなるときは元を使う(self):
        # 小さく単純な PNG は、再保存しても小さくならない
        data = _encode(Image.new('RGB', (4, 4), (1, 2, 3)), 'PNG', compress_level=9, optimize=True)
        fake_bigger = b'x' * (len(data) + 100)
        with patch.object(Image.Image, 'save', lambda self, fp, **kw: fp.write(fake_bigger)):
            assert optimize_image(data) == data

    def test_ピクセル数の上限を超えるとImageTooLargeError(self):
        data = _encode(Image.new('RGB', (200, 100), (1, 2, 3)), 'PNG')
        with patch.object(image_optimize, 'MAX_PIXELS_PNG', 1000):
            with pytest.raises(ImageTooLargeError):
                optimize_image(data)

    def test_PNGとWebPの上限はJPEGより低い(self):
        # 高圧縮の単色（ファイルは小さいがピクセル数が多い）。上限を実際の値で確かめる
        assert image_optimize.MAX_PIXELS_WEBP < image_optimize.MAX_PIXELS_PNG < image_optimize.MAX_PIXELS_JPEG
        png = _encode(Image.new('L', (6000, 5000), 7), 'PNG', optimize=True)  # 3000 万ピクセル
        assert len(png) < 200 * 1024
        with pytest.raises(ImageTooLargeError):
            optimize_image(png)
        # WebP は PNG より低い上限（1000 万ピクセル）。1200 万ピクセルの高圧縮の単色は断られる
        webp = _encode(Image.new('RGB', (4000, 3000), (7, 7, 7)), 'WEBP', lossless=True)
        assert len(webp) < 20 * 1024
        with pytest.raises(ImageTooLargeError):
            optimize_image(webp)

    def test_JPEGは上限が高く3000万ピクセルでも通る(self):
        jpeg = _encode(Image.new('L', (6000, 5000), 7), 'JPEG')
        out = optimize_image(jpeg)
        assert max(_open(out).size) == 2400

    def test_MPOはJPEGとして縮小され先頭の1枚だけになる(self):
        first = _noise((3000, 1000))
        second = _noise((300, 100))
        buf = io.BytesIO()
        first.save(buf, format='MPO', save_all=True, append_images=[second], quality=100)
        data = buf.getvalue()
        assert _open(data).format == 'MPO'
        out = optimize_image(data)
        result = _open(out)
        assert result.format == 'JPEG'
        assert result.size == (2400, 800)
        assert getattr(result, 'n_frames', 1) == 1
        assert image_optimize.sniff_content_type(out) == 'image/jpeg'

    def test_CMYKのJPEGはRGBになりICCプロファイルを外す(self):
        cmyk = _noise((2600, 100), 'CMYK')
        data = _encode(cmyk, 'JPEG', quality=100, icc_profile=b'dummy-cmyk-profile')
        out = optimize_image(data)
        result = _open(out)
        assert result.mode == 'RGB'
        assert 'icc_profile' not in result.info

    def test_プログレッシブJPEGとCMYKは上限が低い(self):
        w, h = 200, 100
        prog = _encode(_noise((w, h)), 'JPEG', progressive=True)
        plain = _encode(_noise((w, h)), 'JPEG')
        cmyk = _encode(_noise((w, h), 'CMYK'), 'JPEG')
        with patch.object(image_optimize, 'MAX_PIXELS_JPEG_HEAVY', w * h - 1):
            with pytest.raises(ImageTooLargeError):
                optimize_image(prog)
            with pytest.raises(ImageTooLargeError):
                optimize_image(cmyk)
            # 普通の JPEG は低い方の上限に縛られない
            assert optimize_image(plain)
        # 上限ちょうどは通る
        with patch.object(image_optimize, 'MAX_PIXELS_JPEG_HEAVY', w * h):
            assert optimize_image(prog) and optimize_image(cmyk)
        assert image_optimize.MAX_PIXELS_JPEG_HEAVY < image_optimize.MAX_PIXELS_JPEG

    def test_JPEGは上限を超えると断られ上限ちょうどは通る(self):
        data = _encode(_noise((200, 100)), 'JPEG')
        with patch.object(image_optimize, 'MAX_PIXELS_JPEG', 200 * 100 - 1):
            with pytest.raises(ImageTooLargeError):
                optimize_image(data)
        with patch.object(image_optimize, 'MAX_PIXELS_JPEG', 200 * 100):
            assert optimize_image(data)

    def test_PNGとWebPは上限ちょうどの画像が通る(self):
        png = _encode(_noise((200, 100)), 'PNG')
        webp = _encode(_noise((200, 100)), 'WEBP')
        with patch.object(image_optimize, 'MAX_PIXELS_PNG', 200 * 100), \
                patch.object(image_optimize, 'MAX_PIXELS_WEBP', 200 * 100):
            assert optimize_image(png) and optimize_image(webp)
        with patch.object(image_optimize, 'MAX_PIXELS_PNG', 200 * 100 - 1):
            with pytest.raises(ImageTooLargeError):
                optimize_image(png)
        with patch.object(image_optimize, 'MAX_PIXELS_WEBP', 200 * 100 - 1):
            with pytest.raises(ImageTooLargeError):
                optimize_image(webp)
        # 本番の上限の値（PNG 2500 万・WebP 1000 万・JPEG 8000 万・重い JPEG 3000 万）
        assert (image_optimize.MAX_PIXELS_PNG, image_optimize.MAX_PIXELS_WEBP,
                image_optimize.MAX_PIXELS_JPEG, image_optimize.MAX_PIXELS_JPEG_HEAVY) == (
            25_000_000, 10_000_000, 80_000_000, 30_000_000)

    def test_XMPだけが付いた画像も元より大きければメタデータなしの結果を使う(self):
        data = _encode(Image.new('RGB', (4, 4), (1, 2, 3)), 'JPEG', xmp=b'<x:xmpmeta>gps</x:xmpmeta>')
        assert _open(data).info.get('xmp')
        fake = b'\xff\xd8\xff' + b'x' * (len(data) + 100)
        with patch.object(Image.Image, 'save', lambda self, fp, **kw: fp.write(fake)):
            assert optimize_image(data) == fake

    def test_元より大きくなってもEXIFが付いていればEXIFなしの結果を使う(self):
        exif = Image.Exif()
        exif[0x010F] = 'TestMaker'
        data = _encode(Image.new('RGB', (4, 4), (1, 2, 3)), 'JPEG', exif=exif.tobytes())
        fake = b'\xff\xd8\xff' + b'x' * (len(data) + 100)
        with patch.object(Image.Image, 'save', lambda self, fp, **kw: fp.write(fake)):
            assert optimize_image(data) == fake


# ---------------------------------------------------------------------------
# アップロード API
# ---------------------------------------------------------------------------

@pytest.fixture
def client():
    """認証をバイパスしたテストクライアント。バケット確認の記録もテストごとに消す。"""
    app.dependency_overrides[require_auth] = lambda: {'id': 'admin'}
    upload_module._ensured_buckets.clear()
    yield TestClient(app)
    app.dependency_overrides.pop(require_auth, None)
    upload_module._ensured_buckets.clear()


class TestUploadApiOptimizes:
    """POST /api/upload が保存の前に縮小すること。"""

    def test_大きい画像は縮小されて保存されURLの形は今まで通り(self, client):
        data = _encode(_noise((3000, 2000)), 'JPEG', quality=100)
        mock_sb = MagicMock()
        mock_sb.storage.from_.return_value.get_public_url.return_value = 'https://example.com/a.jpg'
        with patch.object(upload_module, 'admin_supabase', mock_sb):
            res = client.post('/api/upload', files={'file': ('big.jpg', data, 'image/jpeg')})
        assert res.status_code == 200
        assert res.json() == {'url': 'https://example.com/a.jpg'}
        name, saved, opts = mock_sb.storage.from_.return_value.upload.call_args[0]
        assert name.endswith('.jpg')
        assert opts == {'content-type': 'image/jpeg', 'cache-control': '31536000'}
        assert _open(saved).size == (2400, 1600)
        assert len(saved) < len(data)

    def test_ピクセル数が多すぎる画像は400(self, client):
        data = _encode(Image.new('RGB', (200, 100), (1, 2, 3)), 'PNG')
        mock_sb = MagicMock()
        with patch.object(upload_module, 'admin_supabase', mock_sb), \
                patch.object(image_optimize, 'MAX_PIXELS_PNG', 1000):
            res = client.post('/api/upload', files={'file': ('x.png', data, 'image/png')})
        assert res.status_code == 400
        assert '大きすぎ' in res.json()['detail']
        mock_sb.storage.from_.return_value.upload.assert_not_called()


def _real_storage_headers(call) -> httpx.Request:
    """実際の storage3 のクライアント（HTTP 層だけモック）で `call(storage)` を実行し、送られた HTTP 要求を返す。

    Args:
        call: 引数に storage3 のバケット操作（from_('images')）を受け取り、upload を呼ぶ関数

    Returns:
        storage3 が作って送ろうとした httpx.Request
    """
    # 1. 要求を記録して 200 を返すだけの HTTP 層に差し替える
    sent: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, json={'Key': 'images/x.jpg'})

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url='https://test.supabase.co/storage/v1')
    storage = SyncStorageClient('https://test.supabase.co/storage/v1', {'apikey': 'k'}, http_client=client)
    call(storage.from_('images'))
    assert len(sent) == 1
    return sent[0]


class TestRealStorageHeaders:
    """実際の storage3 が作る HTTP のヘッダーまで確かめる（モックへの引数だけを見ない）。"""

    def test_アップロードAPIはcontent_typeとcache_controlを実際のヘッダーに載せる(self, client):
        data = _encode(_noise((3000, 2000)), 'JPEG', quality=100)
        # 1. 実際の storage3 のバケット操作（HTTP 層だけ記録用に差し替え）を、upload.py の admin_supabase の代わりに使う
        sent: list[httpx.Request] = []

        def handler(request):
            sent.append(request)
            return httpx.Response(200, json={'Key': 'images/x.jpg'})

        http = httpx.Client(transport=httpx.MockTransport(handler), base_url='https://test.supabase.co/storage/v1')
        proxy = SyncStorageClient('https://test.supabase.co/storage/v1', {'apikey': 'k'}, http_client=http).from_('images')
        mock_sb = MagicMock()
        mock_sb.storage.from_.return_value = proxy
        with patch.object(upload_module, 'admin_supabase', mock_sb):
            res = client.post('/api/upload', files={'file': ('big.jpg', data, 'image/jpeg')})
        assert res.status_code == 200
        req = sent[0]
        body = req.content
        # multipart の file 部分の Content-Type が image/jpeg（text/plain ではない）
        assert re.search(rb'Content-Type: image/jpeg', body)
        assert req.headers['cache-control'] == 'max-age=31536000'
        assert req.headers['x-upsert'] == 'false'

    def test_スクリプトの上書きはupsertとヘッダーが実際に載る(self):
        req = _real_storage_headers(lambda st: st.upload('a.png', b'\x89PNG\r\n\x1a\n', {
            'content-type': 'image/png', 'cache-control': '31536000', 'upsert': 'true'}))
        assert re.search(rb'Content-Type: image/png', req.content)
        assert req.headers['cache-control'] == 'max-age=31536000'
        assert req.headers['x-upsert'] == 'true'

    def test_キャメルケースの指定は効かない(self):
        # 本番の不具合の再現: contentType・cacheControl は無視され、text/plain になる
        req = _real_storage_headers(lambda st: st.upload('a.png', b'x', {
            'contentType': 'image/png', 'cacheControl': '31536000'}))
        assert re.search(rb'Content-Type: text/plain', req.content)
        assert req.headers['cache-control'] == '3600'  # 既定値のまま（max-age=31536000 にならない）


# ---------------------------------------------------------------------------
# 既存画像を縮小するスクリプト
# ---------------------------------------------------------------------------

def _load_script():
    """scripts/optimize_existing_images.py をファイルのパスから読み込む。"""
    path = os.path.join(os.path.dirname(__file__), '..', '..', 'scripts', 'optimize_existing_images.py')
    spec = importlib.util.spec_from_file_location('optimize_existing_images', path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


script = _load_script()


def _make_storage(files: dict[str, bytes], fail_download: set[str] | None = None) -> MagicMock:
    """バケットの Storage クライアントのモックを作る。

    Args:
        files: パス -> 中身
        fail_download: ダウンロードで例外にするパス

    Returns:
        list・download・upload を持つモック
    """
    storage = MagicMock()
    entries = [{'name': p, 'id': f'id-{p}', 'metadata': {'size': len(d)}} for p, d in files.items()]

    def _list(prefix, opts):
        # 本物の Storage と同じく、offset 以降の分を返す（尽きたら空）
        return entries[opts['offset']:opts['offset'] + opts['limit']]

    storage.list.side_effect = _list

    def _download(path):
        if fail_download and path in fail_download:
            raise RuntimeError('download failed')
        return files[path]

    storage.download.side_effect = _download
    return storage


class TestOptimizeExistingScript:
    """scripts/optimize_existing_images.py の run。"""

    def _files(self):
        """大きい JPEG 2 枚・小さい JPEG・GIF・大きい PNG・縮小しても小さくならない画像を持つバケットの中身。"""
        big = lambda: _encode(_noise((3000, 2000)), 'JPEG', quality=100)  # noqa: E731
        gif = b'GIF89a' + os.urandom(20 * 1024)
        # 寸法が小さく（縮小の対象外）、ランダムな PNG（12KB ほど）
        incompressible = _encode(Image.frombytes('RGB', (64, 64), os.urandom(64 * 64 * 3)), 'PNG')
        large_png = _encode(_noise((2600, 400)), 'PNG')
        return {'a.jpg': big(), 'b.jpg': big(), 'small.jpg': _encode(_noise((100, 100)), 'JPEG'),
                'anim.gif': gif, 'c.png': large_png, 'noise.png': incompressible}

    def test_dry_runは何も書かない(self):
        storage = _make_storage(self._files())
        out = []
        result = script.run(storage, apply=False, out=out.append)
        assert result['targets'] == 6
        assert result['saved'] > 0
        storage.upload.assert_not_called()
        # 一覧に「縮小」と「ヘッダーだけ直す」の区別が出る
        text = '\n'.join(out)
        assert '[縮小] a.jpg' in text
        assert '[ヘッダーだけ直す] small.jpg' in text

    def test_applyは縮小とヘッダー直しの両方を同じパスへ上書きする(self):
        files = self._files()
        storage = _make_storage(files)
        result = script.run(storage, apply=True, out=lambda *_: None)
        uploaded = {c[0][0]: c[0] for c in storage.upload.call_args_list}
        assert set(uploaded) == set(files)
        # 大きい画像は縮小され、正しいヘッダー（ハイフン区切り）・upsert・1 年のキャッシュで上書きされる
        assert uploaded['a.jpg'][2] == {'content-type': 'image/jpeg', 'cache-control': '31536000', 'upsert': 'true'}
        assert _open(uploaded['a.jpg'][1]).size == (2400, 1600)
        assert _open(uploaded['c.png'][1]).size == (2400, 369)
        assert uploaded['c.png'][2]['content-type'] == 'image/png'
        # 小さい画像・GIF・縮小しても小さくならない画像は、中身を変えずヘッダーだけ直す
        assert uploaded['small.jpg'][1] == files['small.jpg']
        assert uploaded['anim.gif'][1] == files['anim.gif']
        assert uploaded['anim.gif'][2]['content-type'] == 'image/gif'
        assert uploaded['noise.png'][1] == files['noise.png']
        assert result['ok'] == 6 and result['failed'] == 0
        assert result['shrunk'] == 3 and result['header_only'] == 3  # a・b・c が縮小

    def test_流し直しても縮小済みの画像は再圧縮されず中身が変わらない(self):
        first = _make_storage(self._files())
        script.run(first, apply=True, out=lambda *_: None)
        after = {c[0][0]: c[0][1] for c in first.upload.call_args_list}
        # 1 回目の結果を入れたバケットに、もう一度流す
        second = _make_storage(after)
        result = script.run(second, apply=True, out=lambda *_: None)
        again = {c[0][0]: c[0][1] for c in second.upload.call_args_list}
        assert result['shrunk'] == 0 and result['header_only'] == 6
        assert again == after

    def test_縮小できない大きすぎる画像はヘッダーだけ直す(self):
        files = {'huge.png': _encode(_noise((2600, 400)), 'PNG')}
        storage = _make_storage(files)
        out = []
        with patch.object(image_optimize, 'MAX_PIXELS_PNG', 1000):
            result = script.run(storage, apply=True, out=out.append)
        path, data, opts = storage.upload.call_args[0]
        assert data == files['huge.png']
        assert opts['content-type'] == 'image/png'
        assert result['failed'] == 0 and result['header_only'] == 1
        assert '縮小できないためヘッダーだけ直す' in '\n'.join(out)

    def test_形式を判別できない中身は上書きしない(self):
        storage = _make_storage({'broken.jpg': b'not an image at all'})
        result = script.run(storage, apply=True, out=lambda *_: None)
        assert result['failed'] == 1
        storage.upload.assert_not_called()

    def test_失敗しても続ける(self):
        storage = _make_storage(self._files(), fail_download={'a.jpg'})
        result = script.run(storage, apply=True, out=lambda *_: None)
        assert result['failed'] == 1
        assert result['ok'] == 5
        assert 'a.jpg' not in {c[0][0] for c in storage.upload.call_args_list}

    def test_一覧は空のページが返るまで続ける(self):
        # 1 ページ目が上限未満の件数でも、2 ページ目（空）を取りに行く
        storage = MagicMock()
        pages = [[{'name': 'a.jpg', 'id': '1', 'metadata': {'size': 10}}], []]

        def fake_list(prefix, opts):
            return pages[0] if opts['offset'] == 0 else pages[1]

        storage.list.side_effect = fake_list
        found = script.list_objects(storage)
        assert [o['path'] for o in found] == ['a.jpg']
        assert storage.list.call_count == 2

    def test_確認でyes以外なら中止して書かない(self):
        with patch('builtins.input', return_value='no'), patch('builtins.print'):
            assert script.main(['--apply']) == 2
