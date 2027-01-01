"""縮小画像の配信口（/img/thumb/{幅}/{ファイル名}.webp）のテスト。本番の Storage にはつながない。"""
import io
from unittest.mock import patch

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from app.main import app
from app.routes import image_thumb

# 変数の内容: client: 転送を追わずに応答を確かめるクライアント、NAME: 正しい形のファイル名
client = TestClient(app, follow_redirects=False)
NAME = '4df879b8-7ceb-4a99-a07b-dc1df7335839.jpg'


@pytest.fixture(autouse=True)
def _empty_cache(monkeypatch, tmp_path):
    """テストごとに、縮小画像を残すフォルダを空の一時フォルダに差し替える。"""
    monkeypatch.setattr(image_thumb, '_cache_dir', str(tmp_path))


def _image(size=(1200, 800), fmt='JPEG', mode='RGB', **options) -> bytes:
    """テスト用の画像を作る。

    Args:
        size: 幅と高さ
        fmt: 画像の形式
        mode: 色の形式
        options: 保存の設定（exif など）

    Returns:
        画像のバイト列
    """
    out = io.BytesIO()
    Image.new(mode, size, (90, 120, 60, 0) if mode == 'RGBA' else (90, 120, 60)).save(out, format=fmt, **options)
    return out.getvalue()


def _open(data: bytes) -> Image.Image:
    """バイト列を画像として開く。

    Args:
        data: 画像のバイト列

    Returns:
        Pillow の画像
    """
    return Image.open(io.BytesIO(data))


def test_指定の幅のwebpを長期キャッシュ付きで返す():
    """縦横比を保って縮み、WebP と長期キャッシュのヘッダーが付くこと。"""
    with patch.object(image_thumb, '_fetch_source', return_value=_image()) as fetch:
        res = client.get(f'/img/thumb/480/{NAME}.webp')
    assert res.status_code == 200
    assert res.headers['content-type'] == 'image/webp'
    assert 's-maxage=31536000' in res.headers['cache-control']
    assert _open(res.content).size == (480, 320)
    # 読みに行くのは自分のバケットだけ
    assert fetch.call_args.args[0].endswith(f'/storage/v1/object/public/images/{NAME}')


@pytest.mark.parametrize('path', [
    f'/img/thumb/500/{NAME}.webp',
    f'/img/thumb/0480/{NAME}.webp',
    f'/img/thumb/abc/{NAME}.webp',
    '/img/thumb/480/secret.jpg.webp',
    '/img/thumb/480/4df879b8-7ceb-4a99-a07b-dc1df7335839.gif.webp',
    f'/img/thumb/480/{NAME}%0A.webp',
    f'/img/thumb/480/..%2F{NAME}.webp',
])
def test_決まった形以外は読みに行かない(path):
    """幅・ファイル名が決まった形でなければ、Storage を読まないこと。"""
    with patch.object(image_thumb, '_fetch_source') as fetch:
        res = client.get(path)
    fetch.assert_not_called()
    assert res.headers['content-type'] != 'image/webp'
    # フォルダの区切りを含むもの以外は、この配信口が 404 で断る
    if '%2F' not in path:
        assert res.status_code == 404


@pytest.mark.parametrize('result', [
    {'side_effect': httpx.ConnectError('x')}, {'return_value': b'not an image'}, {'return_value': None},
])
def test_縮められないときは元の写真へ転送し覚えさせない(result):
    """通信の失敗・壊れた画像・大きすぎる画像で、元の写真への一時的な転送になること。"""
    with patch.object(image_thumb, '_fetch_source', **result):
        res = client.get(f'/img/thumb/480/{NAME}.webp')
    assert res.status_code == 302
    assert res.headers['location'].endswith(f'/images/{NAME}')
    assert res.headers['cache-control'] == 'no-store'


def test_混み合っているときは読まずに転送し枠を返す():
    """受付の枠が無いときは転送し、失敗のあとも枠が戻っていること。"""
    # 1. 枠をすべて埋める
    for _ in range(16):
        assert image_thumb._admission.acquire(blocking=False)
    try:
        with patch.object(image_thumb, '_fetch_source') as fetch:
            assert client.get(f'/img/thumb/480/{NAME}.webp').status_code == 302
        fetch.assert_not_called()
    finally:
        for _ in range(16):
            image_thumb._admission.release()
    # 2. 失敗を枠の数より多く繰り返しても、次の要求を受け付ける
    with patch.object(image_thumb, '_fetch_source', side_effect=httpx.ConnectError('x')):
        for _ in range(17):
            client.get(f'/img/thumb/480/{NAME}.webp')
    with patch.object(image_thumb, '_fetch_source', return_value=_image()):
        assert client.get(f'/img/thumb/480/{NAME}.webp').status_code == 200


def test_一度作ったものは元の写真を読み直さない():
    """2 回目は一時フォルダの画像を返し、幅が違えば作り直すこと。"""
    with patch.object(image_thumb, '_fetch_source', return_value=_image()) as fetch:
        first = client.get(f'/img/thumb/480/{NAME}.webp')
        second = client.get(f'/img/thumb/480/{NAME}.webp')
        assert fetch.call_count == 1
        assert second.status_code == 200 and second.content == first.content
        assert _open(client.get(f'/img/thumb/160/{NAME}.webp').content).width == 160
        assert fetch.call_count == 2


def test_一時フォルダに書けなくても画像は返す(monkeypatch):
    """残せないときも、作った画像をそのまま返すこと。"""
    monkeypatch.setattr(image_thumb, '_cache_dir', '/nonexistent-dir')
    with patch.object(image_thumb, '_fetch_source', return_value=_image()):
        assert client.get(f'/img/thumb/480/{NAME}.webp').status_code == 200


def test_途中まで書いたファイルを残さない(tmp_path):
    """名前の変更に失敗しても画像は返し、書きかけのファイルが残らないこと。"""
    with patch.object(image_thumb, '_fetch_source', return_value=_image()), \
            patch.object(image_thumb.os, 'replace', side_effect=OSError):
        assert client.get(f'/img/thumb/480/{NAME}.webp').status_code == 200
    assert list(tmp_path.iterdir()) == []


@pytest.mark.parametrize('size', [(400, 100), (100, 400)])
def test_読み込みの段階で縮まらない細長いjpegは作らない(monkeypatch, size):
    """短い辺が足りず縮めて読めない JPEG も、展開する大きさの上限で断ること。"""
    monkeypatch.setattr(image_thumb, 'MAX_FULL_DECODE_PIXELS', 30_000)
    assert image_thumb.make_thumb(_image(size), 90) is None


def test_縮小の順番待ちと途中の失敗でも枠が戻る(monkeypatch):
    """待ちすぎたときは転送し、縮小中の例外のあとも、次の縮小ができること。"""
    monkeypatch.setattr(image_thumb, '_RESIZE_WAIT_SECONDS', 0.01)
    with patch.object(image_thumb, '_fetch_source', return_value=_image()):
        # 1. 縮小の枠を埋めると、待ちきれずに転送する（受け付けの枠の数より多く繰り返しても詰まらない）
        assert image_thumb._resizing.acquire(blocking=False) and image_thumb._resizing.acquire(blocking=False)
        try:
            assert {client.get(f'/img/thumb/480/{NAME}.webp').status_code for _ in range(17)} == {302}
        finally:
            image_thumb._resizing.release()
            image_thumb._resizing.release()
        # 2. 縮小中の例外を枠の数より多く繰り返す
        with patch.object(image_thumb, 'make_thumb', side_effect=MemoryError):
            assert {client.get(f'/img/thumb/480/{NAME}.webp').status_code for _ in range(3)} == {302}
        # 3. そのあとも縮小できる
        assert client.get(f'/img/thumb/480/{NAME}.webp').status_code == 200


def test_待っている間にできた画像を使う():
    """読み込みの間に別の要求が同じものを作っていたら、縮小し直さないこと。"""
    def fetch(_url):
        """読み込みの間に、別の要求が作り終えた状態にする。"""
        image_thumb._write_cache(f'{image_thumb._cache_dir}/480-{NAME}.webp', b'made')
        return _image()
    with patch.object(image_thumb, '_fetch_source', side_effect=fetch), patch.object(image_thumb, 'make_thumb') as make:
        assert client.get(f'/img/thumb/480/{NAME}.webp').content == b'made'
    make.assert_not_called()


def test_無い写真は404で覚えさせない():
    """写真が無いときは 404 になり、キャッシュされないこと。"""
    with patch.object(image_thumb, '_fetch_source', side_effect=HTTPException(404)):
        res = client.get(f'/img/thumb/480/{NAME}.webp')
    assert res.status_code == 404
    assert res.headers['cache-control'] == 'no-store'


@pytest.mark.parametrize('status,body,expected', [(200, b'abc', b'abc'), (200, b'x' * 20, None), (400, b'', 404), (500, b'', 'error')])
def test_元の写真の読み込み(monkeypatch, status, body, expected):
    """成功・上限超え・無い写真・サーバーの失敗を、それぞれ区別すること。"""
    monkeypatch.setattr(image_thumb, 'MAX_SOURCE_BYTES', 10)
    monkeypatch.setattr(image_thumb, '_client', httpx.Client(
        transport=httpx.MockTransport(lambda _req: httpx.Response(status, content=body))))
    if expected == 404:
        with pytest.raises(HTTPException) as e:
            image_thumb._fetch_source('https://test.supabase.co/x')
        assert e.value.status_code == 404
    elif expected == 'error':
        with pytest.raises(httpx.HTTPError):
            image_thumb._fetch_source('https://test.supabase.co/x')
    else:
        assert image_thumb._fetch_source('https://test.supabase.co/x') == expected


def test_拡大せず向きを反映しexifを残さない():
    """小さい写真は拡大せず、EXIF の向きを反映し、EXIF を残さないこと。"""
    exif = Image.Exif()
    exif[0x0112] = 6
    im = _open(image_thumb.make_thumb(_image((300, 200), exif=exif), 480))
    assert im.size == (200, 300)
    assert not im.getexif()


def test_大きな横向き指定の写真も指定の幅になる():
    """読み込みの段階で縮めても、回したあとの幅が足りなくならないこと。"""
    exif = Image.Exif()
    exif[0x0112] = 6
    assert _open(image_thumb.make_thumb(_image((2400, 1600), exif=exif), 480)).size == (480, 720)


def test_透過は残り動く画像と大きすぎる画像は作らない(monkeypatch):
    """PNG の透過が残ること、動く画像・ピクセル数の多すぎる画像は None になること。"""
    assert _open(image_thumb.make_thumb(_image((600, 600), 'PNG', 'RGBA'), 160)).mode == 'RGBA'
    # 変数の内容: out: 2 コマの WebP
    out = io.BytesIO()
    Image.new('RGB', (20, 20), 'red').save(out, 'WEBP', save_all=True, append_images=[Image.new('RGB', (20, 20), 'blue')])
    assert image_thumb.make_thumb(out.getvalue(), 160) is None
    monkeypatch.setattr(image_thumb, 'MAX_FULL_DECODE_PIXELS', 100)
    assert image_thumb.make_thumb(_image((20, 20), 'PNG'), 160) is None
