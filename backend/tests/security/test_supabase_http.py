"""app.supabase_http（Supabase への通信を切れにくくする部品）のテスト。

確かめること:
    - 読み取り（GET）は、1 回目が RemoteProtocolError などの接続系の例外でも、1 回やり直して成功する
    - 書き込み・rpc（POST・PATCH・DELETE）は、やり直さずに例外をそのまま出す（二重実行を防ぐ）
    - やり直しても失敗すれば、例外をそのまま出す
    - ReadTimeout はやり直さない
    - gzip の応答も正しく解凍される（本文を生のまま読み直しても壊れない）
    - 本番用の transport は HTTP/2 を使わず、接続確立のやり直しが 1 回になっている
    - 実物の supabase パッケージで、postgrest・storage・auth が専用の切れにくい httpx.Client を持ち、
      select はやり直し・rpc はやり直さないこと（tests/conftest.py が supabase をモックにするので、別プロセスで確かめる）

外部への通信はしない（httpx.MockTransport で応答を作る）。
"""
import gzip
import json
import subprocess
import sys
import textwrap
from pathlib import Path

import httpx
import pytest

from app import supabase_http
from app.supabase_http import RetryReadsTransport, build_http_client, build_transport

# 定数の内容: backend フォルダの場所（別プロセスで app を読み込むために使う）
BACKEND_DIR = Path(__file__).resolve().parents[2]


def _flaky_handler(failures: int, exc_type: type[Exception] = httpx.RemoteProtocolError):
    """最初の failures 回だけ例外を出し、その後は 200 を返す MockTransport 用の関数を作る。

    Args:
        failures: 例外を出す回数。
        exc_type: 出す例外の種類。

    Returns:
        (handler, calls) の組。handler は MockTransport に渡す関数、calls は受けた要求のメソッドの一覧。
    """
    # 変数の内容: 受けた要求のメソッドの一覧（何回送られたかを確かめる）
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.method)
        if len(calls) <= failures:
            raise exc_type('接続が切れた（テスト）', request=request)
        return httpx.Response(200, json=[{'id': 1}])

    return handler, calls


def _client(handler) -> httpx.Client:
    """テスト用の handler を中に持つ、本番と同じ組み立ての httpx.Client を作る（待ち時間なし）。

    Args:
        handler: MockTransport に渡す関数。

    Returns:
        読み取りのやり直しを組み込んだ httpx.Client。
    """
    return httpx.Client(
        base_url='https://example.supabase.co/rest/v1',
        transport=RetryReadsTransport(httpx.MockTransport(handler), sleep=lambda _s: None),
    )


@pytest.mark.parametrize('exc_type', [
    httpx.RemoteProtocolError,
    httpx.ReadError,
    httpx.WriteError,
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.PoolTimeout,
])
def test_get_retries_once_on_connection_error(exc_type):
    """GET は、接続系の例外が 1 回出ても、やり直して成功する。"""
    # 1. 1 回目だけ失敗する相手を用意する
    handler, calls = _flaky_handler(1, exc_type)
    # 2. GET を送る
    res = _client(handler).get('/admin_users', params={'email': 'eq.a@example.com'})
    # 3. 2 回送られ、成功の応答が返る
    assert res.status_code == 200
    assert res.json() == [{'id': 1}]
    assert calls == ['GET', 'GET']


def test_head_is_retried():
    """HEAD も読み取りなので、やり直す。"""
    handler, calls = _flaky_handler(1)
    res = _client(handler).head('/admin_users')
    assert res.status_code == 200
    assert calls == ['HEAD', 'HEAD']


@pytest.mark.parametrize('method', ['POST', 'PATCH', 'PUT', 'DELETE'])
def test_writes_are_not_retried(method):
    """書き込み・rpc は、接続系の例外が出てもやり直さず、例外をそのまま出す（二重実行を防ぐ）。"""
    handler, calls = _flaky_handler(1)
    with pytest.raises(httpx.RemoteProtocolError):
        _client(handler).request(method, '/rpc/grant_points', json={'amount': 100})
    # 1 回しか送られていない
    assert calls == [method]


def test_get_raises_when_retry_also_fails():
    """やり直しても失敗したら、例外をそのまま出す（呼び出し側が 503 にする）。やり直しは 1 回だけ。"""
    handler, calls = _flaky_handler(5)
    with pytest.raises(httpx.RemoteProtocolError):
        _client(handler).get('/point_settings')
    assert calls == ['GET', 'GET']


def test_read_timeout_is_not_retried():
    """ReadTimeout は相手が重い処理の最中かもしれないので、やり直さない。"""
    handler, calls = _flaky_handler(1, httpx.ReadTimeout)
    with pytest.raises(httpx.ReadTimeout):
        _client(handler).get('/point_settings')
    assert calls == ['GET']


def test_retry_waits_short_delay():
    """やり直す前に決まった秒数だけ待つ。"""
    # 変数の内容: 待った秒数の記録
    slept: list[float] = []
    handler, _calls = _flaky_handler(1)
    client = httpx.Client(transport=RetryReadsTransport(
        httpx.MockTransport(handler), sleep=slept.append, delay_seconds=0.2,
    ))
    client.get('https://example.supabase.co/rest/v1/t')
    assert slept == [0.2]


def test_gzip_body_is_decoded_after_reread():
    """GET の本文を transport の中で生のまま読み直しても、gzip の解凍は httpx.Client 側で正しく行われる。"""
    # 変数の内容: gzip で圧縮した JSON の本文
    body = gzip.compress(json.dumps([{'name': '会員'}]).encode('utf-8'))

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, headers={'content-encoding': 'gzip'}, content=body)

    res = _client(handler).get('/members')
    assert res.json() == [{'name': '会員'}]


def test_build_http_client_uses_retry_transport():
    """build_http_client で作ったクライアントも、GET をやり直し・POST をやり直さない。"""
    handler, calls = _flaky_handler(1)
    client = build_http_client(
        timeout=5.0, base_url='https://example.supabase.co/rest/v1',
        inner_transport=httpx.MockTransport(handler),
    )
    # 本番の待ち時間（0.2 秒）をなくす
    client._transport._sleep = lambda _s: None  # type: ignore[attr-defined]
    assert client.get('/t').status_code == 200
    assert calls == ['GET', 'GET']


def test_production_transport_is_http11_with_connect_retry():
    """本番用の transport は HTTP/2 を使わず、接続確立のやり直しが 1 回、使っていない接続は 5 秒で捨てる。"""
    transport = build_transport()
    try:
        assert isinstance(transport, RetryReadsTransport)
        # 変数の内容: 中の httpcore の接続の置き場（設定を確かめる）
        pool = transport._inner._pool  # type: ignore[attr-defined]
        assert pool._http2 is False
        assert pool._http1 is True
        assert pool._retries == supabase_http.CONNECT_RETRIES == 1
        assert pool._keepalive_expiry == supabase_http.KEEPALIVE_EXPIRY_SECONDS
    finally:
        transport.close()


# 別プロセスで動かす確認用のスクリプト。実物の supabase パッケージを読み込み、
# 本番用の transport の中身だけ MockTransport に差し替えて、select・rpc・auth.get_user を流す。
_WIRING_SCRIPT = textwrap.dedent('''
    import json, sys
    sys.path.insert(0, sys.argv[1])
    import httpx
    from app import supabase_http as m

    calls = []

    def handler(req):
        calls.append([req.method, req.url.path, req.headers.get('apikey')])
        # 奇数回目は接続が切れた扱いにする
        if len(calls) % 2 == 1:
            raise httpx.RemoteProtocolError('Server disconnected', request=req)
        if req.url.path.startswith('/auth/'):
            return httpx.Response(200, json={
                'id': 'u1', 'aud': 'authenticated', 'role': 'authenticated', 'email': 'a@example.com',
                'app_metadata': {}, 'user_metadata': {}, 'created_at': '2024-01-01T00:00:00Z',
            })
        return httpx.Response(200, json=[{'id': 1}])

    # 本番用の transport の代わりに、MockTransport を中に持つもの（待ち時間なし）を使わせる
    m.build_transport = lambda inner=None: m.RetryReadsTransport(
        httpx.MockTransport(handler), sleep=lambda s: None,
    )

    client = m.create_resilient_client('https://example.supabase.co', 'dummy-key')
    out = {}
    # 部品ごとの httpx.Client と base_url
    pg = client.postgrest.session
    st = client.storage._client
    au = client.auth._http_client
    out['pg_base'] = str(pg.base_url)
    out['st_base'] = str(st.base_url)
    out['separate'] = pg is not st and pg is not au and st is not au
    out['admin_shares_auth'] = client.auth.admin._http_client is au
    out['transports'] = [type(c._transport).__name__ for c in (pg, st, au)]
    out['auth_has_aclose'] = hasattr(au, 'aclose')
    # select（GET）はやり直して成功する
    calls.clear()
    out['select'] = client.table('admin_users').select('*').execute().data
    out['select_calls'] = calls[:]
    # rpc（POST）はやり直さずに例外が出る
    calls.clear()
    try:
        client.rpc('grant_points', {}).execute()
        out['rpc'] = 'no-raise'
    except httpx.RemoteProtocolError:
        out['rpc'] = 'raised'
    out['rpc_calls'] = calls[:]
    # auth.get_user（GET）はやり直して成功する
    calls.clear()
    out['auth_user'] = client.auth.get_user('jwt').user.id
    out['auth_calls'] = calls[:]
    print(json.dumps(out))
''')


def test_resilient_client_wiring_with_real_supabase():
    """実物の supabase で、部品ごとに専用の切れにくい httpx.Client が使われ、select はやり直し・rpc はやり直さない。

    supabase の版を上げて内部のメソッド名が変わると、ここが失敗して気づける。
    """
    # 1. conftest のモックが効かない別プロセスで、確認用のスクリプトを動かす（-I で環境変数・作業フォルダの影響を受けない）
    proc = subprocess.run(
        [sys.executable, '-I', '-c', _WIRING_SCRIPT, str(BACKEND_DIR)],
        capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    out = json.loads(proc.stdout.strip().splitlines()[-1])

    # 2. postgrest・storage・auth はそれぞれ別の httpx.Client で、base_url が自分のもの
    assert out['pg_base'] == 'https://example.supabase.co/rest/v1/'
    assert out['st_base'] == 'https://example.supabase.co/storage/v1/'
    assert out['separate'] is True
    assert out['admin_shares_auth'] is True
    assert out['transports'] == ['RetryReadsTransport'] * 3
    assert out['auth_has_aclose'] is True

    # 3. select は 2 回送られて成功、apikey ヘッダーも付いている
    assert out['select'] == [{'id': 1}]
    assert [c[:2] for c in out['select_calls']] == [['GET', '/rest/v1/admin_users']] * 2
    assert all(c[2] == 'dummy-key' for c in out['select_calls'])

    # 4. rpc は 1 回だけ送られて例外になる
    assert out['rpc'] == 'raised'
    assert [c[:2] for c in out['rpc_calls']] == [['POST', '/rest/v1/rpc/grant_points']]

    # 5. auth.get_user は 2 回送られて成功する
    assert out['auth_user'] == 'u1'
    assert [c[:2] for c in out['auth_calls']] == [['GET', '/auth/v1/user']] * 2
