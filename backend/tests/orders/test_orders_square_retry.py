"""Square の結果不明時の再送（同じ idempotency_key）と、決済しなかった注文の取り消しのテスト。

Square・DB・メールはすべてモック。本物には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
import requests
from requests.exceptions import ConnectionError as RequestsConnectionError
from requests.exceptions import ConnectTimeout, ReadTimeout

from tests.orders.test_orders import (
    ORDER_REQUEST, _fake_response, _make_admin_sb_for_create, _make_http_mock,
)
from tests.orders.test_orders_hardening import _post_order, _rpc_names

# 変数の内容: _PAYMENT_OK: 決済 API の成功応答の JSON。
_PAYMENT_OK = {'payment': {'id': 'test-payment-id', 'status': 'COMPLETED'}}
# 変数の内容: _LOCATION_ID: テストで設定値として差し込む既知の店舗 ID。
_LOCATION_ID = 'LOC-TEST-1'
# 変数の内容: _DECLINED: カード拒否の 402 応答（4xx。Square が errors を返したもの）。
_DECLINED = {'errors': [{'code': 'CARD_DECLINED', 'detail': '拒否'}]}


def _bad_json_response(status: int = 200) -> MagicMock:
    """JSON として読めない応答（json() が ValueError）のモックを返す。

    Args:
        status: 応答の HTTP ステータス（既定 200）

    Returns:
        本文が壊れた応答のモック
    """
    # 1. ok の判定はステータスに合わせ、json() だけ壊す
    r = MagicMock()
    r.ok = status < 400
    r.status_code = status
    r.json.side_effect = ValueError('Expecting value')
    return r


def _real_response(status: int, content: bytes) -> requests.Response:
    """本物の requests.Response を、指定のステータスと本文（bytes）で作って返す。

    Args:
        status: HTTP ステータス
        content: 本文の bytes（空や壊れた JSON を入れる）

    Returns:
        json() を呼ぶと本物の ValueError 系例外になる応答
    """
    # 1. 本物の Response に status_code と本文を直接入れる
    r = requests.Response()
    r.status_code = status
    r._content = content
    return r


def _ok_payment() -> MagicMock:
    """成功した決済の応答のモックを返す。"""
    # 1. 支払い ID 付きの成功応答を作る
    return _fake_response(True, _PAYMENT_OK)


def _make_scripted_http(payment_script: list, order_version: int | None = 7, order_total_delta: int = 0,
                        order_total_money: object = 'auto', cancel_script: list | None = None) -> MagicMock:
    """決済 API と取り消し PUT の応答を呼び出し順に出し分ける HTTP モックを返す。

    Args:
        payment_script: 決済 API の呼び出しごとの結果。例外ならそれを投げ、そうでなければ応答として返す
        order_version: 注文作成の応答に入れる version（None なら入れない）
        order_total_delta: 注文の合計額をずらす円
        order_total_money: 'auto' 以外なら、注文作成の応答の total_money をこの値に差し替える（None で null）
        cancel_script: 取り消し PUT の呼び出しごとの結果（省略時は常に成功応答）

    Returns:
        post / put を持つモック。決済の送信内容は payment_payloads に入る
    """
    mock_http = MagicMock()
    # 変数の内容: payments: 決済 API に実際に送った JSON の記録。
    payments: list = []
    mock_http.payment_payloads = payments
    # 変数の内容: queue: これから返す決済の結果、cancels: 取り消しの結果の台本。
    queue = list(payment_script)
    cancels = list(cancel_script) if cancel_script is not None else None
    base = _make_http_mock(total_delta=order_total_delta)

    def fake_post(url, **kwargs):
        """注文 API は共通モックに任せ、決済 API は台本どおりに返す。"""
        # 1. 注文 API: version や total_money を必要に応じて差し替える
        if url.endswith('/v2/orders'):
            res = base.post(url, **kwargs)
            if order_version is not None:
                res.json.return_value['order']['version'] = order_version
            if order_total_money != 'auto':
                res.json.return_value['order']['total_money'] = order_total_money
            return res
        # 2. 決済 API: 送信内容を記録して台本を 1 つ進める
        payments.append(kwargs['json'])
        item = queue.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    def fake_put(url, **kwargs):
        """取り消しの PUT。台本があればそれを、なければ成功応答を返す。"""
        if cancels is None:
            return _fake_response(True, {'order': {'id': 'sq-order-1', 'state': 'CANCELED'}})
        item = cancels.pop(0)
        if isinstance(item, Exception):
            raise item
        return item

    mock_http.post.side_effect = fake_post
    mock_http.put.side_effect = fake_put
    return mock_http


def _run(mock_sb: MagicMock, mock_http: MagicMock, mock_resend: MagicMock | None = None):
    """店舗 ID を既知の値にして注文 API を呼ぶ。

    Args:
        mock_sb: admin_supabase のモック
        mock_http: requests のモック
        mock_resend: メール送信のモック（省略可）

    Returns:
        注文 API の応答
    """
    # 1. 設定値の店舗 ID を差し込み、サーバー例外は応答として受ける
    with patch('app.routes.orders.SQUARE_LOCATION_ID', _LOCATION_ID):
        return _post_order(ORDER_REQUEST, mock_sb, mock_http, mock_resend,
                           resend_key='k' if mock_resend else '', contact_to='admin@example.com' if mock_resend else '',
                           raise_server_exceptions=False)


def _critical_subjects(mock_resend: MagicMock) -> list[str]:
    """送ったメールのうち件名に CRITICAL を含むものの件名一覧を返す。"""
    # 1. 呼び出し履歴から件名を取り出して絞る
    return [c.args[0]['subject'] for c in mock_resend.Emails.send.call_args_list if 'CRITICAL' in c.args[0]['subject']]


class TestPaymentRetry:
    """決済の結果不明時に、同じキーで 1 回だけ再送する。"""

    @pytest.mark.parametrize('first', [
        ReadTimeout('read timeout'),
        RequestsConnectionError('connection reset'),
        'bad_json',
        'status_503',
    ])
    def test_送信後の失敗のあと同じキーで再送して成功すれば注文が成立する(self, first):
        """切断・時間切れ・不正 JSON・5xx のあと、同じ idempotency_key で再送して成功すれば 200 になること。

        Args:
            first: 1 回目の結果（例外、または 'bad_json'・'status_503' の応答の種類）
        """
        # 1. 1 回目は結果不明、2 回目は成功
        mock_sb = _make_admin_sb_for_create()
        first_result = {'bad_json': _bad_json_response, 'status_503': lambda: _fake_response(False, {}, 503)}.get(first, lambda: first)() \
            if isinstance(first, str) else first
        mock_http = _make_scripted_http([first_result, _ok_payment()])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 成立し、決済は 2 回で同じキー・同じ内容、在庫は戻さない・取り消さない
        assert resp.status_code == 200
        keys = [p['idempotency_key'] for p in mock_http.payment_payloads]
        assert len(keys) == 2 and keys[0] == keys[1]
        assert mock_http.payment_payloads[0] == mock_http.payment_payloads[1]
        assert 'increment_stock' not in _rpc_names(mock_sb)
        mock_http.put.assert_not_called()

    @pytest.mark.parametrize('script', [
        [ReadTimeout('a'), _bad_json_response()],
        [ReadTimeout('a'), ReadTimeout('b')],
        [_fake_response(False, {}, 500), _fake_response(False, {}, 502)],
        [ReadTimeout('a'), _fake_response(False, {}, 503)],
        # 先行する不明な試行のあとの、本文が読めない 4xx も不明のまま
        [ReadTimeout('a'), _bad_json_response(400)],
    ])
    def test_再送しても不明なら在庫を戻さず取り消しもせず決済結果不明を通知する(self, script):
        """再送でも結果が分からなければ _PaymentUncertain（502・在庫そのまま・取り消さない・CRITICAL 通知）になること。

        Args:
            script: 決済 API の 2 回分の結果（先行する試行が不明な組み合わせ）
        """
        # 1. 2 回とも結果不明になる台本を用意する
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http(script)
        mock_resend = MagicMock()

        # 2. 実行
        resp = _run(mock_sb, mock_http, mock_resend)

        # 3. 502・お問い合わせ案内・在庫を戻さない・取り消さない・通知に注文 ID が入る
        assert resp.status_code == 502
        assert 'お問い合わせ' in resp.json()['detail']
        assert len(mock_http.payment_payloads) == 2
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()
        assert len(_critical_subjects(mock_resend)) == 1
        body = mock_resend.Emails.send.call_args_list[0].args[0]
        assert '決済結果不明' in body['subject']
        assert 'sq-order-1' in str(body)

    def test_初回が結果不明で再送がConnectTimeoutでも結果不明のままにする(self):
        """ReadTimeout のあとの再送が ConnectTimeout でも、初回が通っているかもしれないので _PaymentUncertain にすること。

        在庫を戻さない・取り消しの PUT を呼ばない・CRITICAL 通知を出す。
        """
        # 1. ReadTimeout → ConnectTimeout の台本
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([ReadTimeout('a'), ConnectTimeout('b')])
        mock_resend = MagicMock()

        # 2. 実行
        resp = _run(mock_sb, mock_http, mock_resend)

        # 3. 結果不明として扱われる
        assert resp.status_code == 502
        assert 'お問い合わせ' in resp.json()['detail']
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()
        assert len(_critical_subjects(mock_resend)) == 1

    def test_ConnectTimeoutは再送せず502で在庫を戻し注文を取り消す(self):
        """初回が接続できなかった失敗は送っていないので再送せず、確定の失敗として在庫を戻し注文を取り消すこと。"""
        # 1. 初回から ConnectTimeout
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([ConnectTimeout('connect')])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 再送なし・在庫を戻す・取り消す
        assert resp.status_code == 502
        assert len(mock_http.payment_payloads) == 1
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']
        mock_http.put.assert_called_once()

    def test_402は再送しない(self):
        """Square が明示的に返した 4xx のエラーは再送せず、その文言で 402 を返すこと。"""
        # 1. 4xx の拒否応答
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_fake_response(False, _DECLINED, 402)])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 1 回だけ送り、在庫を戻す
        assert resp.status_code == 402
        assert resp.json()['detail'] == '拒否'
        assert len(mock_http.payment_payloads) == 1
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']

    @pytest.mark.parametrize('content', [b'', b'{broken json'], ids=['empty_body', 'bad_json'])
    def test_4xxで本文が読めなくても確定失敗として固定文言の402にし再送しない(self, content):
        """4xx の応答は本文が空・不正 JSON でも未決済と確定できるので、固定文言の 402 を返し再送しないこと。

        本物の requests.Response（本文の bytes だけを差し替えたもの）を使う。

        Args:
            content: 応答の本文（空、または壊れた JSON）
        """
        # 1. 本文が読めない本物の 400 応答
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_real_response(400, content)])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 固定文言の 402・再送なし・在庫を戻す・取り消す
        assert resp.status_code == 402
        assert resp.json()['detail'] == '決済に失敗しました'
        assert len(mock_http.payment_payloads) == 1
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']
        mock_http.put.assert_called_once()

    def test_先行する不明な試行のあとにカード拒否が返れば402として扱う(self):
        """先行試行が不明でも、再送に category が PAYMENT_METHOD_ERROR の 4xx が返れば未決済と確定でき、402 にすること。"""
        # 1. ReadTimeout → カード拒否（category 付き）
        mock_sb = _make_admin_sb_for_create()
        declined = {'errors': [{'category': 'PAYMENT_METHOD_ERROR', 'code': 'CARD_DECLINED', 'detail': '拒否'}]}
        mock_http = _make_scripted_http([ReadTimeout('a'), _fake_response(False, declined, 402)])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 402・在庫を戻す・取り消す
        assert resp.status_code == 402
        assert len(mock_http.payment_payloads) == 2
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']
        mock_http.put.assert_called_once()

    @pytest.mark.parametrize('second', [
        _fake_response(False, {'errors': [{'category': 'RATE_LIMIT_ERROR', 'code': 'RATE_LIMITED', 'detail': 'x'}]}, 429),
        _fake_response(False, {'errors': [{'category': 'INVALID_REQUEST_ERROR', 'code': 'BAD', 'detail': 'x'}]}, 400),
        _fake_response(False, _DECLINED, 402),
    ], ids=['429', 'other_4xx', 'no_category'])
    def test_先行する不明な試行のあとのカード拒否以外の4xxは結果不明のまま(self, second):
        """先行試行が不明なとき、PAYMENT_METHOD_ERROR 以外の 4xx（429 など）は結果不明のままにすること。

        取り消さず・在庫を戻さず・管理者へ通知する。

        Args:
            second: 再送に返る 4xx 応答
        """
        # 1. ReadTimeout → カード拒否以外の 4xx
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([ReadTimeout('a'), second])
        mock_resend = MagicMock()

        # 2. 実行
        resp = _run(mock_sb, mock_http, mock_resend)

        # 3. 結果不明
        assert resp.status_code == 502
        assert 'お問い合わせ' in resp.json()['detail']
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()
        assert len(_critical_subjects(mock_resend)) == 1

    def test_初回の429は先行する不明な試行が無いので402として確定失敗にする(self):
        """初回の 4xx（429 を含む）は未決済と確定できるので、402・在庫を戻す・取り消すこと。"""
        # 1. 初回が 429
        mock_sb = _make_admin_sb_for_create()
        err = {'errors': [{'category': 'RATE_LIMIT_ERROR', 'code': 'RATE_LIMITED', 'detail': '混み合っています'}]}
        mock_http = _make_scripted_http([_fake_response(False, err, 429)])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 確定失敗
        assert resp.status_code == 402
        assert len(mock_http.payment_payloads) == 1
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']
        mock_http.put.assert_called_once()

    @pytest.mark.parametrize('body', [
        {'errors': [], 'payment': {}},
        {'errors': None},
        {'errors': [{'code': 'X'}]},
    ], ids=['errors_empty', 'errors_null', 'errors_filled'])
    def test_2xx応答はerrorsキーがあっても支払いIDが読めなければ結果不明(self, body):
        """HTTP 200 の応答は errors キーがあっても（空・null・中身あり）、payment.id が読めなければ結果不明にすること。

        確定失敗の判定は HTTP ステータス（4xx）で行うので、2xx は 402 にしない。再送もしない（初回の 2xx）。

        Args:
            body: 200 応答の本文
        """
        # 1. errors を含む 200 応答
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_fake_response(True, body, 200)])
        mock_resend = MagicMock()

        # 2. 実行
        resp = _run(mock_sb, mock_http, mock_resend)

        # 3. 結果不明・取り消さない・在庫を戻さない・再送なし・通知
        assert resp.status_code == 502
        assert len(mock_http.payment_payloads) == 1
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()
        assert len(_critical_subjects(mock_resend)) == 1
        # 通知の本文は固定で、再送の有無で書き分けない（件名は決済結果不明、在庫と注文は戻していないと明記する）
        sent = str(mock_resend.Emails.send.call_args_list[0].args[0])
        assert '決済結果不明' in sent
        assert '戻していません' in sent

    def test_5xxは402にせず再送し続けても5xxなら結果不明にする(self):
        """5xx は 402 にしない。errors 付きの 5xx でも再送し、それでも 5xx なら結果不明にすること。"""
        # 1. 500 → 500（本文に errors が入っていても 402 にしない）
        mock_sb = _make_admin_sb_for_create()
        err = {'errors': [{'code': 'INTERNAL_SERVER_ERROR', 'detail': 'x'}]}
        mock_http = _make_scripted_http([_fake_response(False, err, 500), _fake_response(False, err, 500)])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 結果不明
        assert resp.status_code == 502
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()

    @pytest.mark.parametrize('payment', [{}, {'id': None}, {'id': ''}, {'id': 123}])
    def test_成功応答でも支払いIDが読めなければ結果不明で在庫を戻さない(self, payment):
        """ok 応答でも payment.id が無い・null・空文字・文字列でないなら、決済済みかもしれないので結果不明にすること。

        Args:
            payment: 応答の payment の中身
        """
        # 1. 支払い ID が不正な成功応答
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_fake_response(True, {'payment': payment})])

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 結果不明（再送はされず 200 の応答は 1 回のみ）・在庫そのまま・取り消さない
        assert resp.status_code == 502
        assert _rpc_names(mock_sb) == ['decrement_stock']
        mock_http.put.assert_not_called()


class TestOrderApiRetry:
    """注文 API も結果不明のとき同じキーで 1 回だけ再送する。"""

    def test_注文APIが切断されても同じキーで再送して成功する(self):
        """注文 API の 1 回目が切断されても、同じ idempotency_key で再送して成功すれば 200 になること。"""
        # 1. 1 回目だけ切断する注文 API のモック
        mock_sb = _make_admin_sb_for_create()
        base = _make_http_mock()
        # 変数の内容: order_calls: 注文 API に送った JSON の記録。
        order_calls: list = []

        def fake_post(url, **kwargs):
            """注文 API の 1 回目だけ切断を起こし、あとは共通モックに任せる。"""
            if url.endswith('/v2/orders'):
                order_calls.append(kwargs['json'])
                if len(order_calls) == 1:
                    raise RequestsConnectionError('reset')
            return base.post(url, **kwargs)

        mock_http = MagicMock()
        mock_http.post.side_effect = fake_post

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 2 回送り、キーは同じ
        assert resp.status_code == 200
        assert len(order_calls) == 2
        assert order_calls[0]['idempotency_key'] == order_calls[1]['idempotency_key']

    def test_注文APIが再送でも失敗なら502で在庫を戻す(self):
        """注文 API が再送でも失敗したら、決済へ進まず 502 を返して在庫を戻すこと。"""
        # 1. 常に ReadTimeout
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_http_mock(order_exc=ReadTimeout('x'))

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 2 回送って 502
        assert resp.status_code == 502
        assert mock_http.post.call_count == 2
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']


class TestCancelUnpaidOrder:
    """決済しなかった Square の注文の取り消し。"""

    def test_決済失敗で取り消しのPUTが店舗IDとversion付きで呼ばれる(self):
        """決済が 402 で失敗したとき、取り消しの PUT が設定の店舗 ID・作成応答の version・CANCELED で呼ばれること。"""
        # 1. 402 の台本、version は 7
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_fake_response(False, _DECLINED, 402)], order_version=7)

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. PUT の宛先と本文を確かめる
        assert resp.status_code == 402
        mock_http.put.assert_called_once()
        args, kwargs = mock_http.put.call_args
        assert args[0].endswith('/v2/orders/sq-order-1')
        sent = kwargs['json']
        assert sent['order'] == {'location_id': _LOCATION_ID, 'version': 7, 'state': 'CANCELED'}
        assert sent['idempotency_key']

    def test_取り消しが時間切れなら同じキーと本文で1回再送し元のエラーを返す(self):
        """取り消しの PUT が時間切れでも、同じ本文・同じ idempotency_key で計 2 回送り、元の 402 を返すこと。"""
        # 1. 取り消しが 2 回とも ReadTimeout
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http(
            [_fake_response(False, _DECLINED, 402)], cancel_script=[ReadTimeout('c1'), ReadTimeout('c2')],
        )

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 元のエラー・在庫を戻す・PUT は 2 回で本文とキーが同一
        assert resp.status_code == 402
        assert resp.json()['detail'] == '拒否'
        assert _rpc_names(mock_sb) == ['decrement_stock', 'increment_stock']
        assert mock_http.put.call_count == 2
        first, second = (c.kwargs['json'] for c in mock_http.put.call_args_list)
        assert first == second
        assert first['idempotency_key']

    def test_取り消しがエラー応答でも元のエラーを返す(self):
        """取り消しが 409 のエラー応答でも、本来の 402 をそのまま返すこと。"""
        # 1. 取り消しが 409
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http(
            [_fake_response(False, _DECLINED, 402)],
            cancel_script=[_fake_response(False, {'errors': [{'code': 'VERSION_MISMATCH'}]}, 409)],
        )

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 元のエラー
        assert resp.status_code == 402

    def test_合計の不一致でも注文を取り消し決済しない(self):
        """Square の合計がサーバー計算と違うとき、決済せず作った注文を version 付きで取り消すこと。"""
        # 1. 合計が 1 円ずれる
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([], order_total_delta=1)

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 決済なし・PUT 1 回
        assert resp.status_code == 502
        assert mock_http.payment_payloads == []
        mock_http.put.assert_called_once()
        assert mock_http.put.call_args.kwargs['json']['order']['version'] == 7

    @pytest.mark.parametrize('total_money', [None, {}, {'currency': 'JPY'}, {'amount': None, 'currency': 'JPY'}])
    def test_合計が読めない応答でもIDとversionがあれば取り消す(self, total_money):
        """注文作成の 200 応答で total_money が null・amount 欠落などでも、取得済みの id と version で取り消すこと。

        Args:
            total_money: 応答の total_money に入れる値
        """
        # 1. total_money が壊れた注文応答
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([], order_total_money=total_money)

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. 決済せず 502、取り消しは id と version 付き
        assert resp.status_code == 502
        assert mock_http.payment_payloads == []
        mock_http.put.assert_called_once()
        assert mock_http.put.call_args.args[0].endswith('/v2/orders/sq-order-1')
        assert mock_http.put.call_args.kwargs['json']['order']['version'] == 7

    def test_versionが無ければ取り消さず元のエラーを返す(self):
        """作成応答に version が無ければ取り消しを送らず、本来の 402 を返すこと。"""
        # 1. version なし
        mock_sb = _make_admin_sb_for_create()
        mock_http = _make_scripted_http([_fake_response(False, _DECLINED, 402)], order_version=None)

        # 2. 実行
        resp = _run(mock_sb, mock_http)

        # 3. PUT なし
        assert resp.status_code == 402
        mock_http.put.assert_not_called()


def _put_result(ok: bool, status: int, codes: list[str] | None = None) -> tuple:
    """_square_post が返す (応答, JSON) の組を作る。

    Args:
        ok: 成功応答か
        status: HTTP ステータス
        codes: 失敗時の errors の code 一覧

    Returns:
        (応答のモック, JSON の辞書)
    """
    # 1. 応答のモックと JSON を作る（失敗のときは errors に detail として個人情報風の文字列を入れる）
    res = MagicMock()
    res.ok = ok
    res.status_code = status
    if ok:
        return res, {'order': {'id': 'sq-order-1', 'state': 'CANCELED'}}
    return res, {'errors': [{'code': c, 'detail': 'secret-detail taro@example.com'} for c in (codes or [])]}


class TestCancelVersionMismatch:
    """_cancel_square_order の VERSION_MISMATCH 対応（最新の version で 1 回だけやり直す）。"""

    @staticmethod
    def _call(posts: list, latest: object, key: str | None = 'key-1', version: int = 7):
        """_square_post と _fetch_square_order を差し替えて _cancel_square_order を呼ぶ。

        Args:
            posts: _square_post の呼び出しごとの結果
            latest: _fetch_square_order の戻り値（Exception なら投げる）
            key: 渡す idempotency_key
            version: 作成時の version

        Returns:
            (post のモック, fetch のモック)
        """
        from app.routes import orders as orders_mod
        # 1. 台本どおりに返すモックを作る
        mock_post = MagicMock(side_effect=list(posts))
        mock_fetch = MagicMock(side_effect=latest) if isinstance(latest, Exception) else MagicMock(return_value=latest)
        # 2. 差し替えて呼ぶ
        with patch.object(orders_mod, '_square_post', mock_post), \
                patch.object(orders_mod, '_fetch_square_order', mock_fetch), \
                patch.object(orders_mod, 'SQUARE_LOCATION_ID', _LOCATION_ID):
            orders_mod._cancel_square_order('sq-order-1', version, key)
        return mock_post, mock_fetch

    def test_VERSION_MISMATCHなら最新versionと別キーで1回やり直して成功する(self):
        """1 回目が VERSION_MISMATCH、最新が OPEN で version が進んでいれば、最新 version・別キーで 2 回目を送ること。"""
        import uuid
        # 1. 実行
        mock_post, mock_fetch = self._call(
            [_put_result(False, 400, ['VERSION_MISMATCH']), _put_result(True, 200)],
            {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9},
        )
        # 2. 2 回送り、2 回目は version 9・別キー（uuid5）で、state は CANCELED のまま
        assert mock_post.call_count == 2
        first = mock_post.call_args_list[0].args[1]
        second = mock_post.call_args_list[1].args[1]
        assert first['order']['version'] == 7 and first['idempotency_key'] == 'key-1'
        assert second['order'] == {'location_id': _LOCATION_ID, 'version': 9, 'state': 'CANCELED'}
        assert second['idempotency_key'] != 'key-1'
        assert second['idempotency_key'] == str(uuid.uuid5(uuid.NAMESPACE_OID, 'key-1:v9'))
        mock_fetch.assert_called_once_with('sq-order-1')
        assert mock_post.call_args_list[1].kwargs['method'] == 'PUT'

    def test_VERSION_MISMATCH以外の4xxでは再試行しない(self):
        """VERSION_MISMATCH 以外のエラーコードなら、注文を取得せず PUT は 1 回だけであること。"""
        mock_post, mock_fetch = self._call([_put_result(False, 400, ['INVALID_VALUE'])], None)
        assert mock_post.call_count == 1
        mock_fetch.assert_not_called()

    @pytest.mark.parametrize('latest', [
        {'id': 'sq-order-1', 'state': 'CANCELED', 'version': 9},
        {'id': 'sq-order-1', 'state': 'COMPLETED', 'version': 9},
        {'id': 'sq-order-1', 'state': 'OPEN', 'version': 7},
        {'id': 'sq-order-1', 'state': 'OPEN'},
        {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9, 'tenders': [{'id': 'tender-1', 'payment_id': 'pay-1'}]},
        None,
        RuntimeError('fetch failed'),
    ], ids=['CANCELED', 'COMPLETED', 'version同じ', 'versionなし', 'tendersあり', '取得失敗', '取得で例外'])
    def test_最新の注文が取り消せない状態なら再試行せず例外も出さない(self, latest):
        """最新が OPEN でない・version が同じ・取得に失敗のとき、PUT は 1 回だけで例外も出ないこと。"""
        mock_post, mock_fetch = self._call([_put_result(False, 400, ['VERSION_MISMATCH'])], latest)
        assert mock_post.call_count == 1
        mock_fetch.assert_called_once()

    def test_最新の注文のtenderが失敗した支払いだけなら再試行する(self):
        """最新が OPEN・version 進行・tenders が FAILED だけなら、支払いなしとみなして 2 回目の PUT を送ること。"""
        mock_post, _ = self._call(
            [_put_result(False, 400, ['VERSION_MISMATCH']), _put_result(True, 200)],
            {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9,
             'tenders': [{'id': 't1', 'card_details': {'status': 'FAILED'}}]},
        )
        assert mock_post.call_count == 2
        assert mock_post.call_args_list[1].args[1]['order']['version'] == 9

    def test_最新の注文のtendersが不正な形なら再試行しない(self):
        """最新が OPEN・version 進行でも tenders が辞書（不正な形）なら、PUT は 1 回だけであること。"""
        mock_post, _ = self._call(
            [_put_result(False, 400, ['VERSION_MISMATCH'])],
            {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9, 'tenders': {'id': 't1'}},
        )
        assert mock_post.call_count == 1

    def test_2回目もVERSION_MISMATCHなら3回目は送らない(self):
        """2 回目も VERSION_MISMATCH でも、注文取得は 1 回・PUT は 2 回で止まること。"""
        mock_post, mock_fetch = self._call(
            [_put_result(False, 400, ['VERSION_MISMATCH']), _put_result(False, 400, ['VERSION_MISMATCH'])],
            {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9},
        )
        assert mock_post.call_count == 2
        mock_fetch.assert_called_once()

    def test_ログにはステータスとコードだけで個人情報や秘密を出さない(self, caplog):
        """失敗ログに status と codes だけが残り、応答の detail（個人情報風の文字列）や idempotency_key が出ないこと。"""
        import logging
        with caplog.at_level(logging.ERROR, logger='app.routes.orders'):
            self._call(
                [_put_result(False, 400, ['VERSION_MISMATCH']), _put_result(False, 400, ['VERSION_MISMATCH'])],
                {'id': 'sq-order-1', 'state': 'OPEN', 'version': 9}, key='key-secret-xyz',
            )
        text = caplog.text
        assert 'status=400' in text and 'VERSION_MISMATCH' in text
        assert 'secret-detail' not in text and 'taro@example.com' not in text
        assert 'key-secret-xyz' not in text


class TestLiveTenders:
    """_live_tenders と、それを使う _classify_square_order（失敗した tender を支払いに数えない）。"""

    @pytest.mark.parametrize('order', [{}, {'tenders': None}, {'tenders': []}], ids=['キー無し', 'None', '空リスト'])
    def test_tendersが無いときは空リスト(self, order):
        """tenders がキー無し・None・空リストなら空リストを返すこと。"""
        from app.routes.orders import _live_tenders
        assert _live_tenders(order) == []

    @pytest.mark.parametrize('bad', ['x', {'a': 1}, 5], ids=['文字列', '辞書', '数値'])
    def test_tendersがリストでない不正な形ならNone(self, bad):
        """tenders がリストでない不正な形（文字列・辞書など）なら None を返すこと。"""
        from app.routes.orders import _live_tenders
        assert _live_tenders({'tenders': bad}) is None

    @pytest.mark.parametrize('state', ['OPEN', 'CANCELED'])
    @pytest.mark.parametrize('bad', ['x', {'a': 1}], ids=['文字列', '辞書'])
    def test_tendersが不正な形ならunknown(self, state, bad):
        """tenders が辞書・文字列のとき、OPEN でも CANCELED でも 'unknown' と分類されること。"""
        from app.routes.orders import _classify_square_order
        assert _classify_square_order({'state': state, 'tenders': bad}) == ('unknown', None)

    def test_FAILEDとCANCELEDは除き他は残す(self):
        """FAILED / CANCELED の tender は除き、COMPLETED・card_details なし・形が不明な要素は残すこと。"""
        from app.routes.orders import _live_tenders
        keep = [
            {'id': 'ok', 'card_details': {'status': 'CAPTURED'}},
            {'id': 'done', 'card_details': {'status': 'COMPLETED'}},
            {'id': 'nocard'},
            {'id': 'nostatus', 'card_details': {}},
            'weird',
        ]
        drop = [{'id': 'f', 'card_details': {'status': 'FAILED'}}, {'id': 'c', 'card_details': {'status': 'CANCELED'}}]
        assert _live_tenders({'tenders': drop[:1] + keep + drop[1:]}) == keep

    def test_OPENでFAILEDのtenderだけならopen(self):
        """state=OPEN で tender が FAILED だけなら 'open' と分類されること。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'OPEN', 'tenders': [{'id': 't', 'card_details': {'status': 'FAILED'}}]}
        assert _classify_square_order(order) == ('open', None)

    def test_CANCELEDでFAILEDのtenderだけならcanceled(self):
        """state=CANCELED で tender が FAILED だけなら 'canceled' と分類されること。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'CANCELED', 'tenders': [{'id': 't', 'card_details': {'status': 'FAILED'}}]}
        assert _classify_square_order(order) == ('canceled', None)

    def test_VOIDEDは_payment_id付きでも除く(self):
        """承認だけして取り消した（VOIDED）tender は、payment_id が付いていても除くこと。"""
        from app.routes.orders import _live_tenders
        good = {'id': 'g', 'payment_id': 'pay-good', 'card_details': {'status': 'CAPTURED'}}
        voided = {'id': 'v', 'payment_id': 'pay-void', 'card_details': {'status': 'VOIDED'}}
        assert _live_tenders({'tenders': [voided, good]}) == [good]
        assert _live_tenders({'tenders': [voided]}) == []

    def test_OPENでVOIDEDのtenderだけならopen(self):
        """state=OPEN で payment_id 付きの VOIDED の tender だけなら 'open' と分類されること。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'OPEN', 'tenders': [{'id': 'v', 'payment_id': 'pay-void', 'card_details': {'status': 'VOIDED'}}]}
        assert _classify_square_order(order) == ('open', None)

    def test_CANCELEDでVOIDEDのtenderだけならcanceled(self):
        """state=CANCELED で payment_id 付きの VOIDED の tender だけなら 'canceled' と分類されること。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'CANCELED', 'tenders': [{'id': 'v', 'payment_id': 'pay-void', 'card_details': {'status': 'VOIDED'}}]}
        assert _classify_square_order(order) == ('canceled', None)

    @pytest.mark.parametrize('status', ['CAPTURED', 'COMPLETED'])
    def test_VOIDEDが先で後ろに有効なtenderがあれば後ろの支払いID(self, status):
        """VOIDED が先に並び、後ろに有効な payment_id 付き tender があれば、'tender' と後ろの payment_id を返すこと。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'OPEN', 'tenders': [
            {'id': 'v', 'payment_id': 'pay-void', 'card_details': {'status': 'VOIDED'}},
            {'id': 'g', 'payment_id': 'pay-good', 'card_details': {'status': status}},
        ]}
        assert _classify_square_order(order) == ('tender', 'pay-good')

    def test_FAILEDと有効なtenderが混在ならtenderで有効な支払いID(self):
        """FAILED と payment_id 付きの有効な tender が混在するとき、'tender' とその payment_id を返すこと。"""
        from app.routes.orders import _classify_square_order
        order = {'state': 'OPEN', 'tenders': [
            {'id': 'f', 'payment_id': 'pay-failed', 'card_details': {'status': 'FAILED'}},
            {'id': 'g', 'payment_id': 'pay-good', 'card_details': {'status': 'CAPTURED'}},
        ]}
        assert _classify_square_order(order) == ('tender', 'pay-good')
