"""送料を管理画面から変更できる機能のテスト。
対象: backend/app/routes/shipping.py（get_shipping_rates・公開 API・管理 API）と、注文への反映。
本番には接続しない（admin_supabase・Square はモック）。
"""
import logging
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_auth
from app.main import app
from app.routes.shipping import (
    ADMIN_UNAVAILABLE_MESSAGE, PREFECTURES, PUBLIC_UNAVAILABLE_MESSAGE, RATES, VERSION_CONFLICT_MESSAGE,
    ShippingRatesUnavailable, get_shipping_rates, rates_version,
)
from tests.orders.test_orders import ORDER_REQUEST, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_attempts import _env, _seed, _send, _sq_payment
from tests.orders.test_orders_checkout_id import CID_A, _body as _cid_body
from tests.orders.test_orders_hardening import _order_with_items, _post_order, _rpc_names

# 変数の内容: URL: 管理用の送料表 API。
URL = '/api/shipping/rates'


def _db_rows(fee_of=lambda i, p: 2000 + i) -> list[dict]:
    """47 都道府県ぶんの DB 行を作る。

    Args:
        fee_of: (連番, 都道府県名) から送料を返す関数

    Returns:
        [{'prefecture': ..., 'fee': ...}, ...]
    """
    # 1. 北から順に行を作る。
    return [{'prefecture': p, 'fee': fee_of(i, p)} for i, p in enumerate(PREFECTURES)]


def _sb(rows=None, error: Exception | None = None) -> MagicMock:
    """shipping_rates の読み込み結果を固定した admin_supabase のモックを作る。

    Args:
        rows: select が返す行
        error: 指定すると execute がこの例外を投げる

    Returns:
        モック
    """
    # 1. select チェーンの結果（または例外）を設定する。
    sb = MagicMock()
    ex = sb.table.return_value.select.return_value.execute
    if error is not None:
        ex.side_effect = error
    else:
        ex.return_value.data = rows
    return sb


# 変数の内容: DEFAULT_VERSION: 表が空（既定値 RATES）のときの現在の版。
DEFAULT_VERSION = rates_version(RATES)


def _body(rows=None, version: str | None = DEFAULT_VERSION) -> dict:
    """PUT の本文を作る（既定は 47 件すべて 1500 円。版は既定値の表の版）。

    Args:
        rows: 差し替える行のリスト
        version: 本文に入れる版（None なら version を入れない）

    Returns:
        {'rates': [...], 'version': ...}
    """
    body = {'rates': rows if rows is not None else _db_rows(lambda i, p: 1500)}
    if version is not None:
        body['version'] = version
    return body


class _CodedError(Exception):
    """supabase-py の APIError のように code 属性を持つ例外（テスト用）。"""

    def __init__(self, code):
        """エラーコードを持たせる。

        Args:
            code: PostgREST / PostgreSQL のエラーコード
        """
        super().__init__('table error')
        self.code = code


@pytest.fixture
def as_admin():
    """require_auth を通す（管理者としてログイン済みにする）。"""
    app.dependency_overrides[require_auth] = lambda: {'id': 'u1', 'email': 'a@example.com'}
    yield
    app.dependency_overrides.pop(require_auth, None)


class TestGetShippingRates:
    """get_shipping_rates: 表が無い・空のときだけ既定値、それ以外の不備は ShippingRatesUnavailable。"""

    def test_47件そろえばDBの値を北から順に返す(self):
        """DB が 47 件そろっていれば、既定値と違う値を RATES の並び（北から順）で返すこと。"""
        rows = list(reversed(_db_rows()))
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            rates = get_shipping_rates()
        assert list(rates) == PREFECTURES
        assert rates['北海道'] == 2000
        assert rates['沖縄県'] == 2046
        assert rates != RATES

    def test_境界値の0と100000は有効(self):
        """送料 0 と 100000 は DB の値として採用されること。"""
        rows = _db_rows(lambda i, p: 0 if i % 2 == 0 else 100000)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            rates = get_shipping_rates()
        assert rates['北海道'] == 0 and rates['青森県'] == 100000

    def test_空の表なら既定値(self):
        """表が空（結果が空のリスト [] ）のときだけ既定値 RATES を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            assert get_shipping_rates() == RATES

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_結果が空のリスト以外の空は障害(self, data):
        """結果が None・空の辞書・空文字のときは 0 件扱いにせず ShippingRatesUnavailable になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    @pytest.mark.parametrize('code', ['PGRST205', '42P01'])
    def test_表が存在しないエラーコードなら既定値(self, code):
        """表が存在しないことを示すエラーコード（PGRST205・42P01）の例外では既定値を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=_CodedError(code))):
            assert get_shipping_rates() == RATES

    def test_辞書の引数にコードがある例外でも表が無ければ既定値(self):
        """code 属性が無く args[0] の辞書に code がある例外でも、PGRST205 なら既定値を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=Exception({'code': 'PGRST205'}))):
            assert get_shipping_rates() == RATES

    def test_コードが取れない例外は障害でログは例外の種類だけ(self, caplog):
        """コードが取れない例外は ShippingRatesUnavailable になり、ログには例外の種類だけで詳細が出ないこと。"""
        err = RuntimeError('secret-key-abc user@example.com')
        with caplog.at_level(logging.WARNING), patch('app.routes.shipping.admin_supabase', _sb(error=err)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()
        assert 'RuntimeError' in caplog.text
        assert 'secret-key-abc' not in caplog.text
        assert 'user@example.com' not in caplog.text

    def test_別のエラーコードは障害(self):
        """表が無い以外のエラーコード（権限エラーなど）は既定値にせず障害になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=_CodedError('42501'))):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_46件で欠けていれば障害(self):
        """1 都道府県でも欠けていたら障害になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(_db_rows()[:-1])):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    @pytest.mark.parametrize('bad', [-1, 100001, 1000.5, '1000', True, None])
    def test_不正値が1つでもあれば障害(self, bad):
        """負数・100001・小数・文字列・bool・None が 1 件でもあれば障害になること。"""
        rows = _db_rows()
        rows[10]['fee'] = bad
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_都道府県名が重複していれば障害(self):
        """都道府県名が重複していれば障害になること。"""
        rows = _db_rows()
        rows[1]['prefecture'] = rows[0]['prefecture']
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_同じ県が重複して47件を超えても障害(self):
        """全 47 件に加えて同じ県の行が重複していても障害になること。"""
        rows = _db_rows() + [{'prefecture': '東京都', 'fee': 1}]
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_未対応の名前が混じれば障害(self):
        """未対応の名前が混じる（置き換わる・余分に増える）と障害になること。"""
        rows = _db_rows()
        rows[0]['prefecture'] = '蝦夷国'
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()
        rows = _db_rows() + [{'prefecture': '蝦夷国', 'fee': 100}]
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()


class TestRatesVersion:
    """rates_version（送料表の版）。"""

    def test_同じ内容なら同じ値で16文字(self):
        """同じ内容なら（並びが違っても）同じ 16 文字の 16 進文字列になること。"""
        a = rates_version(dict(RATES))
        b = rates_version(dict(reversed(list(RATES.items()))))
        assert a == b and len(a) == 16 and int(a, 16) >= 0

    def test_1件違うと別の値(self):
        """1 都道府県の金額が違えば別の値になること。"""
        changed = {**RATES, '東京都': RATES['東京都'] + 1}
        assert rates_version(changed) != rates_version(RATES)


class TestPublicApi:
    """公開 API（/shipping/rate・/shipping/prefectures）が DB の値を使うこと。"""

    def test_rateはDBの値を返す(self):
        """DB に東京都 2024 円があれば /shipping/rate がその値を返すこと。"""
        rows = _db_rows(lambda i, p: 2024 if p == '東京都' else 500)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = TestClient(app).get('/api/shipping/rate', params={'prefecture': '東京都'})
        assert resp.status_code == 200
        assert resp.json() == {'fee': 2024}
        assert resp.headers['cache-control'] == 'no-store'

    def test_未対応の都道府県は400(self):
        """表に無い都道府県は 400 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(_db_rows())):
            resp = TestClient(app).get('/api/shipping/rate', params={'prefecture': '蝦夷国'})
        assert resp.status_code == 400

    def test_prefecturesは北から順で47件(self):
        """/shipping/prefectures が北から順（北海道が先頭・沖縄県が最後）で 47 件返ること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(list(reversed(_db_rows())))):
            resp = TestClient(app).get('/api/shipping/prefectures')
        data = resp.json()
        assert data == PREFECTURES
        assert data[0] == '北海道' and data[-1] == '沖縄県' and len(data) == 47
        assert resp.headers['cache-control'] == 'no-store'

    def test_rateとprefecturesはno_store(self):
        """成功時の /rate にも Cache-Control: no-store が付くこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(_db_rows())):
            resp = TestClient(app).get('/api/shipping/rate', params={'prefecture': '東京都'})
        assert resp.headers['cache-control'] == 'no-store'

    @pytest.mark.parametrize('path', ['/api/shipping/rate?prefecture=東京都', '/api/shipping/prefectures'])
    def test_障害は503で既定値を返さずno_store(self, path):
        """送料表の読み込み障害のとき公開 API は 503 と固定の文言を返し、no-store が付くこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = TestClient(app).get(path)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        assert resp.headers['cache-control'] == 'no-store'


class TestAdminAuth:
    """管理用 GET/PUT の認証。"""

    def setup_method(self):
        """上書きを消して本物の require_auth を使う。"""
        app.dependency_overrides.clear()

    @pytest.mark.parametrize('method', ['get', 'put'])
    def test_未ログインは401(self, method):
        """Authorization ヘッダーが無いと 401 になること。"""
        client = TestClient(app)
        resp = client.get(URL) if method == 'get' else client.put(URL, json=_body())
        assert resp.status_code == 401

    @pytest.mark.parametrize('method', ['get', 'put'])
    def test_許可メール外は403で保存されない(self, monkeypatch, method):
        """ADMIN_ALLOWED_EMAILS に無いメールは 403 になり、DB の保存は呼ばれないこと。"""
        monkeypatch.setenv('ADMIN_ALLOWED_EMAILS', 'ok@example.com')
        auth_sb = MagicMock()
        auth_sb.auth.get_user.return_value.user = MagicMock(email='other@example.com', id='u1')
        db = _sb(_db_rows())
        headers = {'Authorization': 'Bearer t'}
        with patch('app.auth.supabase', auth_sb), patch('app.routes.shipping.admin_supabase', db):
            client = TestClient(app)
            resp = client.get(URL, headers=headers) if method == 'get' else client.put(URL, json=_body(), headers=headers)
        assert resp.status_code == 403
        db.table.return_value.upsert.assert_not_called()


class TestAdminList:
    """GET /shipping/rates。"""

    def test_47件を北から順に返し版が付く(self, as_admin):
        """DB の値で 47 件・北から順に返し、version が rates_version と同じで no-store が付くこと。"""
        rows = _db_rows()
        with patch('app.routes.shipping.admin_supabase', _sb(list(reversed(rows)))):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 200
        data = resp.json()
        assert [r['prefecture'] for r in data['rates']] == PREFECTURES
        assert data['rates'][0] == {'prefecture': '北海道', 'fee': 2000}
        assert data['version'] == rates_version({r['prefecture']: r['fee'] for r in rows})
        assert resp.headers['cache-control'] == 'no-store'

    def test_空の表は既定値と既定値の版(self, as_admin):
        """表が空のとき既定値の 47 件と、その版を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 200
        assert {r['prefecture']: r['fee'] for r in resp.json()['rates']} == RATES
        assert resp.json()['version'] == DEFAULT_VERSION

    def test_障害は503で既定値を返さない(self, as_admin):
        """読み込み失敗のとき 503 と固定の文言を返し、既定値は返さないこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 503
        assert resp.json() == {'detail': ADMIN_UNAVAILABLE_MESSAGE}
        assert resp.headers['cache-control'] == 'no-store'


class TestAdminUpdate:
    """PUT /shipping/rates。"""

    def test_正常に保存して保存した内容と新しい版を返す(self, as_admin):
        """upsert が 47 件で 1 回呼ばれ、保存した内容と新しい版を返すこと。保存後の読み直しはしないこと。"""
        # 現在の表は空（既定値）。select は保存前の版の照合の 1 回だけ
        sb = _sb([])
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 200
        up = sb.table.return_value.upsert
        assert up.call_count == 1
        payload = up.call_args.args[0]
        assert len(payload) == 47
        assert {p['prefecture'] for p in payload} == set(PREFECTURES)
        assert all(p['fee'] == 1500 and p['updated_at'] for p in payload)
        assert up.call_args.kwargs == {'on_conflict': 'prefecture'}
        # 読み直さない（select().execute() は版の照合の 1 回だけ）
        assert sb.table.return_value.select.return_value.execute.call_count == 1
        data = resp.json()
        assert len(data['rates']) == 47 and all(r['fee'] == 1500 for r in data['rates'])
        assert data['version'] == rates_version({p: 1500 for p in PREFECTURES})
        assert data['version'] != DEFAULT_VERSION

    def test_DBの現在の版と同じなら保存できる(self, as_admin):
        """DB に値があるとき、その版を付けた PUT が 200 になること。"""
        rows = _db_rows()
        version = rates_version({r['prefecture']: r['fee'] for r in rows})
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = TestClient(app).put(URL, json=_body(version=version))
        assert resp.status_code == 200

    def test_境界値の0と100000を保存できる(self, as_admin):
        """fee 0 と 100000 は 200 で保存できること。"""
        rows = _db_rows(lambda i, p: 0 if i == 0 else 100000)
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).put(URL, json=_body(rows))
        assert resp.status_code == 200

    def test_版が違うと409で保存しない(self, as_admin):
        """version が今の送料表の版と違うと 409 と固定の文言になり、保存されないこと。"""
        sb = _sb([])
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body(version='0000000000000000'))
        assert resp.status_code == 409
        assert resp.json() == {'detail': VERSION_CONFLICT_MESSAGE}
        sb.table.return_value.upsert.assert_not_called()

    def test_版の照合で読み込みに失敗すると503で保存しない(self, as_admin):
        """版の照合のための読み込みが障害のとき 503 になり、保存されないこと。"""
        sb = _sb(error=RuntimeError('x'))
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 503
        sb.table.return_value.upsert.assert_not_called()

    @pytest.mark.parametrize('version', [None, 123, ['a'], {'a': 1}])
    def test_versionが無いか文字列でないと422(self, as_admin, version):
        """version が無い・文字列でないとき 422 になり、保存されないこと。"""
        body = _body(version=None)
        if version is not None:
            body['version'] = version
        self._put_422(body)

    def _put_422(self, body):
        """PUT して 422 になること、保存が呼ばれないことを確かめる。

        Args:
            body: 送る本文

        Returns:
            レスポンス
        """
        sb = _sb([])
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=body)
        assert resp.status_code == 422
        sb.table.return_value.upsert.assert_not_called()
        return resp

    def test_47件でないと422(self, as_admin):
        """46 件・48 件・空は 422 になること。"""
        rows = _db_rows(lambda i, p: 1500)
        self._put_422(_body(rows[:-1]))
        self._put_422(_body([]))
        self._put_422(_body(rows + [{'prefecture': '蝦夷国', 'fee': 1}]))

    def test_重複は422(self, as_admin):
        """同じ都道府県が 2 回あると（47 件でも）422 になること。"""
        rows = _db_rows(lambda i, p: 1500)
        rows[1] = dict(rows[0])
        resp = self._put_422(_body(rows))
        assert '複数' in resp.json()['detail']

    def test_未対応の名前は422(self, as_admin):
        """未対応の名前が混じると 422 になること。"""
        rows = _db_rows(lambda i, p: 1500)
        rows[0]['prefecture'] = '蝦夷国'
        resp = self._put_422(_body(rows))
        assert '蝦夷国' in resp.json()['detail']

    @pytest.mark.parametrize('bad', [-1, 100001, 1000.5, '1000', True, False, None])
    def test_feeが不正だと422(self, as_admin, bad):
        """fee が負数・100001・小数・文字列・bool・null だと 422 になること。"""
        rows = _db_rows(lambda i, p: 1500)
        rows[5]['fee'] = bad
        self._put_422(_body(rows))

    @pytest.mark.parametrize('body', [
        {}, {'rates': 'x'}, {'rates': [1, 2]}, {'rates': [{'prefecture': '東京都'}]}, [], 'abc',
    ])
    def test_本文の形が違うと422(self, as_admin, body):
        """rates が無い・配列でない・要素の形が違う・本文が配列や文字列のとき 422 になること。"""
        self._put_422(body)

    def test_保存失敗は500で詳細を返さない(self, as_admin, caplog):
        """upsert が例外のとき 500 と固定メッセージだけを返し、例外の詳細を含めないこと。"""
        sb = _sb([])
        sb.table.return_value.upsert.return_value.execute.side_effect = RuntimeError('secret-key-abc')
        with caplog.at_level(logging.ERROR), patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 500
        assert resp.json() == {'detail': '送料を保存できませんでした'}
        assert 'secret-key-abc' not in resp.text
        assert 'secret-key-abc' not in caplog.text


class TestOrderUsesAdminRates:
    """管理で変えた送料が注文に反映されること。"""

    def test_変更した送料が送料と合計とservice_chargesに入る(self):
        """東京都を 1500 円に変えると、保存する送料・Square の送料の行・決済額が 1500 円で計算されること。"""
        rows = _db_rows(lambda i, p: 1500 if p == '東京都' else 999)
        mock_sb = _make_admin_sb_for_create(stock=5)
        mock_http = _make_http_mock_success()
        # 注文側の DB モックとは別に、送料表の DB を差し替える
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = _post_order(_order_with_items([{'product_id': 'product-1', 'quantity': 2}]), mock_sb, mock_http)
        assert resp.status_code == 200
        order_call, pay_call = mock_http.post.call_args_list
        order = order_call.kwargs['json']['order']
        assert order['service_charges'][0]['name'] == '送料'
        assert order['service_charges'][0]['amount_money'] == {'amount': 1500, 'currency': 'JPY'}
        # 3000 x 2 + 1500 = 7500
        assert pay_call.kwargs['json']['amount_money']['amount'] == 7500
        # 保存した注文の送料と合計
        saved = [c.args[0] for c in mock_sb.table.return_value.insert.call_args_list
                 if c.args and isinstance(c.args[0], dict) and 'shipping_fee' in c.args[0]]
        assert saved and saved[0]['shipping_fee'] == 1500 and saved[0]['total'] == 7500

    def test_表が空なら既定値の送料で注文できる(self):
        """送料表が空（移行前）のとき、既定値（東京都 1000 円）で注文が通ること。"""
        mock_sb = _make_admin_sb_for_create(stock=5)
        mock_http = _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = _post_order(ORDER_REQUEST, mock_sb, mock_http)
        assert resp.status_code == 200
        assert mock_http.post.call_args_list[1].kwargs['json']['amount_money']['amount'] == 3000 + RATES['東京都']


def _untouched(sb, http):
    """在庫確保・注文保存・Square 呼び出しが一切無いことを確かめる。

    Args:
        sb: 注文側の DB モック
        http: Square 側の HTTP モック

    Returns:
        なし。
    """
    # 1. RPC（在庫確保）・Square の注文/決済・注文の保存が呼ばれていない
    assert _rpc_names(sb) == []
    http.post.assert_not_called()
    sb.table.return_value.insert.assert_not_called()


class TestExpectedShippingFee:
    """expected_shipping_fee の照合（購入画面で見た送料とサーバーの送料が違えば 409）。"""

    def test_一致すれば通る(self):
        """expected_shipping_fee がサーバーの送料と同じなら注文が通ること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': RATES['東京都']}, sb, http)
        assert resp.status_code == 200

    def test_違うと409の辞書で在庫もSquareも決済も呼ばない(self):
        """違う金額なら 409 と {code, message, shipping_fee} を返し、在庫・Square・決済を呼ばないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': 999}, sb, http)
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'shipping_fee_changed'
        assert detail['shipping_fee'] == RATES['東京都']
        assert isinstance(detail['message'], str) and detail['message']
        _untouched(sb, http)

    def test_管理で変えた送料と違えば409で新しい送料を返す(self):
        """管理で東京都を 1500 円にしたあと、古い 1000 円を送ると 409 で shipping_fee が 1500 になること。"""
        rows = _db_rows(lambda i, p: 1500 if p == '東京都' else 999)
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': 1000}, sb, http)
        assert resp.status_code == 409
        assert resp.json()['detail']['shipping_fee'] == 1500
        _untouched(sb, http)

    def test_Noneなら照合しない(self):
        """expected_shipping_fee が null（または無し）なら照合せず通ること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': None}, sb, http)
        assert resp.status_code == 200

    @pytest.mark.parametrize('bad', [True, 1000.5, '1000', -1, 100001])
    def test_不正値は422で在庫に触らない(self, bad):
        """bool・小数・文字列・負数・100001 は 422 になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': bad}, sb, http)
        assert resp.status_code == 422
        _untouched(sb, http)

    def test_checkout_idありでも違えば409で試行の行を作らない(self):
        """checkout_id ありで金額が違うとき 409 になり、checkout_attempts に行が作られず、在庫・Square に触らないこと。"""
        sb, http, resend = _env()
        resp = _send(sb, http, resend, {**_cid_body(CID_A), 'expected_shipping_fee': 1})
        assert resp.status_code == 409
        assert resp.json()['detail']['code'] == 'shipping_fee_changed'
        assert sb.attempts.rows == {}
        _untouched(sb, http)


class TestShippingUnavailableOnOrder:
    """送料表の障害のとき、注文は 503 で在庫・決済に触らない。"""

    def test_checkout_idなしは503で在庫に触らない(self):
        """checkout_id なしで送料表が障害なら 503 と固定の文言になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        _untouched(sb, http)

    def test_checkout_idありの新しい購入は503で試行の行も作らない(self):
        """checkout_id ありの新しい購入で送料表が障害なら 503 になり、行を作らず在庫・Square に触らないこと。"""
        sb, http, resend = _env()
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = _send(sb, http, resend)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        assert sb.attempts.rows == {}
        _untouched(sb, http)

    def test_欠けた表でも503(self):
        """送料表が 46 件で欠けているときも 503（既定値で決済しない）になること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(_db_rows()[:-1])):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        _untouched(sb, http)

    def test_支払い済みの復旧の再送は送料表が障害でも503にならない(self):
        """charged（支払い済み）の再送は送料を読まず、送料表が障害でも 200 で注文を保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5')
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'


class TestZeroTotal:
    """商品代金と送料の合計が 0 円の注文。"""

    def test_合計0円は400で在庫確保の前に断る_checkout_idなし(self):
        """商品 0 円・送料 0 円の合計 0 円は 400 になり、在庫確保・Square に触らないこと。"""
        sb = _make_admin_sb_for_create(stock=5)
        sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {'id': 'product-1', 'name': 'テスト商品', 'price': 0, 'stock': 5, 'is_published': True}]
        http = _make_http_mock_success()
        with patch('app.routes.orders.get_shipping_rates', return_value={'東京都': 0}):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 400
        assert resp.json() == {'detail': '金額が 0 円の注文は受け付けられません。'}
        _untouched(sb, http)


class TestNonListResultIs503:
    """結果が None・空の辞書・空文字のとき、各 API は 503（既定値で動かない）。"""

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_公開APIは503(self, data):
        """公開 /shipping/rate は 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = TestClient(app).get('/api/shipping/rate', params={'prefecture': '東京都'})
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_注文は503で在庫に触らない(self, data):
        """注文は 503 になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        _untouched(sb, http)

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_管理GETは503(self, as_admin, data):
        """管理 GET は 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 503
        assert resp.json() == {'detail': ADMIN_UNAVAILABLE_MESSAGE}

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_PUTの版の照合は503で保存しない(self, as_admin, data):
        """PUT の版の照合の読み込みが空の辞書などのとき 503 になり、保存されないこと。"""
        sb = _sb(data)
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 503
        sb.table.return_value.upsert.assert_not_called()
