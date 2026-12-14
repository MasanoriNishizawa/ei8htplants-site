"""サイズ別送料のレビュー指摘の修正に対するテスト。
対象: backend/app/routes/orders.py（商品の読み込みの 503・_recheck_shipping の再計算 409）、
      backend/app/routes/shipping.py（公開 GET /shipping/table・管理 API の size_info）、
      backend/app/routes/seo（/official/shipping の sitemap・固定ページのメタ情報）。
本番には接続しない（admin_supabase・Square はモック）。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import main  # noqa: F401  （app を読み込んでルーターを登録する）
from app.auth import require_auth
from app.main import app
from app.routes import seo
from app.routes.shipping import PREFECTURES, PUBLIC_UNAVAILABLE_MESSAGE, SIZE_INFO, SIZES
from tests._helpers import not_found_error
from tests.orders.test_orders import ORDER_REQUEST, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_attempts import _env, _seed, _send, _sq_payment
from tests.orders.test_orders_checkout_id import CID_A
from tests.orders.test_orders_hardening import _post_order, _rpc_names
from tests.shipping.test_shipping_rates import (
    ADMIN_UNAVAILABLE_MESSAGE, DEFAULT_VERSION, _body, _db_rows, _items, _products, _sb, _sb_with_products, _untouched, as_admin,  # noqa: F401
)


def _two_reads(sb: MagicMock, first, later) -> MagicMock:
    """products 表の読み込みを「1 回目は first、2 回目以降は later」の結果にする。

    送料の計算（発送サイズだけ読む）が 1 回目、商品の明細（価格・在庫・発送サイズ）の読み込みが 2 回目になる。

    Args:
        sb: 注文用の admin_supabase のモック
        first: 1 回目の結果の行のリスト（例外のインスタンスなら 1 回目で投げる）
        later: 2 回目以降の結果の行のリスト（例外のインスタンスなら投げる）

    Returns:
        同じモック
    """
    # 1. 呼ばれた回数で返す内容を変える。
    calls = {'n': 0}

    def execute():
        """products の execute の代わり。"""
        item = first if calls['n'] == 0 else later
        calls['n'] += 1
        if isinstance(item, Exception):
            raise item
        return MagicMock(data=item)

    sb.table.return_value.select.return_value.in_.return_value.execute.side_effect = execute
    return sb


def _untouched_cid(sb, http):
    """checkout_id ありの流れで、在庫の確保・Square・決済に触れていないことを確かめる。

    試行の後始末の attempt_release_stock（確保していなければ何も戻さない）は呼ばれてよい。

    Args:
        sb: 注文用の DB モック
        http: Square 側の HTTP モック

    Returns:
        なし。
    """
    # 1. 確保（decrement_stock・attempt_reserve_stock）がなく、Square の注文・決済も呼ばれていない
    names = _rpc_names(sb)
    assert 'decrement_stock' not in names and 'attempt_reserve_stock' not in names
    http.post.assert_not_called()
    sb.table.return_value.insert.assert_not_called()


def _p(size, **over) -> list[dict]:
    """product-1（3000 円・在庫 99）の行を 1 件のリストで返す。

    Args:
        size: 発送サイズ
        over: 上書きする列

    Returns:
        商品行のリスト
    """
    return [{**_products(('product-1', size))[0], **over}]


class TestOrderProductReadFailures:
    """注文時の商品の読み込み失敗は 503（決済を始めない）。見つからないときだけ 404。"""

    @pytest.mark.parametrize('which', ['first', 'later'])
    def test_商品の読み込みの例外は503で在庫もSquareも触らない(self, which):
        """発送サイズの読み込み（1 回目）・商品明細の読み込み（2 回目）が例外でも 503 になり、在庫・Square に触れないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        err = RuntimeError('column does not exist')
        _two_reads(sb, err if which == 'first' else _p(60), err)
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        _untouched(sb, http)

    @pytest.mark.parametrize('which', ['first', 'later'])
    def test_商品が見つからない例外は404(self, which):
        """PostgREST の「見つからない」エラー（22P02・PGRST116）は 404 になり、在庫・Square に触れないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        err = not_found_error()
        _two_reads(sb, err if which == 'first' else _p(60), err)
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 404
        _untouched(sb, http)

    def test_商品の明細の読み込みで商品が無ければ404(self):
        """1 回目には商品があるが、明細の読み込みで商品が消えていたら 404 になり、在庫・Square に触れないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        _two_reads(sb, _p(60), [])
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 404
        _untouched(sb, http)

    def test_checkout_idありでも商品の明細の読み込みの例外は503(self):
        """checkout_id ありでも、明細の読み込みの例外は 503 になり、在庫・Square に触れないこと。"""
        sb, http, resend = _env()
        _two_reads(sb, _p(60), RuntimeError('x'))
        resp = _send(sb, http, resend)
        assert resp.status_code == 503
        _untouched_cid(sb, http)


class TestRecheckShipping:
    """先に確保した送料と、商品を読み直したあとの再計算が違えば、決済の前に 409。"""

    def test_商品のサイズが変わると409で新しい合計を返し在庫もSquareも触らない(self):
        """早い照合（60 サイズ 940 円）のあと、商品の読み直しで 100 サイズ（1530 円）に変わっていたら 409・shipping_fee=1530 になり、在庫・Square・決済に触れないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        _two_reads(sb, _p(60), _p(100))
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': 940}, sb, http)
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'shipping_fee_changed' and detail['shipping_fee'] == 1530
        _untouched(sb, http)

    def test_expected_shipping_fee_なしでも商品のサイズが変われば409(self):
        """expected_shipping_fee を付けなくても、先に確保した送料と再計算が違えば 409 になること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        _two_reads(sb, _p(60), _p(200))
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 409
        assert resp.json()['detail']['shipping_fee'] == 4470
        _untouched(sb, http)

    def test_checkout_idありでも409で在庫もSquareも触らない(self):
        """checkout_id ありでも、商品のサイズが変われば 409（shipping_fee_changed）になり、在庫・Square・決済に触れないこと。"""
        sb, http, resend = _env()
        _two_reads(sb, _p(60), _p(100))
        resp = _send(sb, http, resend)
        assert resp.status_code == 409
        assert resp.json()['detail'] == {
            'code': 'shipping_fee_changed', 'message': resp.json()['detail']['message'], 'shipping_fee': 1530}
        _untouched_cid(sb, http)

    def test_サイズが変わらなければ通って再計算した内訳で決済する(self):
        """2 回の読み込みでサイズが同じなら 409 にならず、940 円の送料の行と合計で決済されること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        _two_reads(sb, _p(60), _p(60))
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': 940}, sb, http)
        assert resp.status_code == 200
        order_call, pay_call = http.post.call_args_list
        assert order_call.kwargs['json']['order']['service_charges'][0]['name'] == '送料（60サイズ × 1個）'
        assert pay_call.kwargs['json']['amount_money']['amount'] == 3000 + 940

    def test_checkout_idありでサイズが変わらなければ通る(self):
        """checkout_id ありでサイズが同じなら 200 で注文できること。"""
        sb, http, resend = _env()
        _two_reads(sb, _p(60), _p(60))
        assert _send(sb, http, resend).status_code == 200

    @pytest.mark.parametrize('bad', [90, 0, '60', True, 60.0, None, 'missing'])
    def test_商品の読み直しの発送サイズが無いか不正なら503(self, bad):
        """商品明細の読み込みで shipping_size が列なし・None・8 サイズ以外・文字列・bool・小数なら 503 になり、在庫・Square に触れないこと。"""
        later = _p(60)
        if bad == 'missing':
            del later[0]['shipping_size']
        else:
            later[0]['shipping_size'] = bad
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        _two_reads(sb, _p(60), later)
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        _untouched(sb, http)

    @pytest.mark.parametrize('bad', [90, None, 'missing'])
    def test_checkout_idありで商品の読み直しの発送サイズが不正なら503(self, bad):
        """checkout_id ありでも、読み直しの発送サイズが不正・無しなら 503 になり、在庫・Square に触れないこと。"""
        later = _p(60)
        if bad == 'missing':
            del later[0]['shipping_size']
        else:
            later[0]['shipping_size'] = bad
        sb, http, resend = _env()
        _two_reads(sb, _p(60), later)
        resp = _send(sb, http, resend)
        assert resp.status_code == 503
        _untouched_cid(sb, http)

    def test_支払い済みの復旧は送料の再計算もしない(self):
        """charged の再送では _resolve_shipping_fee も _recheck_shipping も呼ばれず、200 で注文を保存すること。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5')
        with patch('app.routes.orders._resolve_shipping_fee', side_effect=AssertionError('呼ばれてはいけない')), \
             patch('app.routes.orders._recheck_shipping', side_effect=AssertionError('呼ばれてはいけない')):
            resp = _send(sb, http, resend)
        assert resp.status_code == 200
        assert sb.attempts.rows[CID_A]['status'] == 'completed'


class TestPublicTable:
    """公開 GET /shipping/table（認証なし）。"""

    def setup_method(self):
        """認証の差し替えを消し、本物の require_auth のままにする（認証なしで呼べることの確認用）。"""
        app.dependency_overrides.clear()

    def test_認証なしで200_形は_sizes_rates376件_size_info8件(self):
        """Authorization なしで 200 になり、{sizes, rates 376 件（サイズ昇順・北から順）, size_info 8 件} を返し、version は含まず、no-store が付くこと。"""
        resp = TestClient(app).get('/api/shipping/table')
        assert resp.status_code == 200
        data = resp.json()
        assert set(data) == {'sizes', 'rates', 'size_info'}
        assert data['sizes'] == SIZES
        assert len(data['rates']) == 376
        assert [(r['size'], r['prefecture']) for r in data['rates']] == [(s, p) for s in SIZES for p in PREFECTURES]
        assert len(data['size_info']) == 8
        assert resp.headers['cache-control'] == 'no-store'

    def test_size_infoは8サイズの辺の合計と重さの目安(self):
        """size_info が 60〜200 の順で {size, max_edge_cm, max_kg} を持ち、60 は 60cm・2kg、200 は 200cm・30kg であること。"""
        info = TestClient(app).get('/api/shipping/table').json()['size_info']
        assert [i['size'] for i in info] == SIZES
        assert all(set(i) == {'size', 'max_edge_cm', 'max_kg'} for i in info)
        assert info[0] == {'size': 60, 'max_edge_cm': 60, 'max_kg': 2}
        assert info[-1] == {'size': 200, 'max_edge_cm': 200, 'max_kg': 30}
        assert info == SIZE_INFO

    def test_DBの値を返す(self):
        """DB の送料があればその値を返す（60 サイズ・東京都を 2024 円にした例）。"""
        rows = _db_rows(lambda i, s, p: 2024 if (s, p) == (60, '東京都') else 500)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            data = TestClient(app).get('/api/shipping/table').json()
        assert next(r for r in data['rates'] if r['size'] == 60 and r['prefecture'] == '東京都')['fee'] == 2024

    def test_表が空なら既定値(self):
        """表が空（移行前）のときは既定値（東京都・60 サイズ 940 円）を返すこと。"""
        data = TestClient(app).get('/api/shipping/table').json()
        assert next(r for r in data['rates'] if r['size'] == 60 and r['prefecture'] == '東京都')['fee'] == 940

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_障害は503で既定値を返さずno_store(self, data):
        """読み込み障害・結果が空のリスト以外のとき 503 と固定の文言になり、no-store が付くこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = TestClient(app).get('/api/shipping/table')
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        assert resp.headers['cache-control'] == 'no-store'

    def test_例外でも503(self):
        """DB の読み込みが例外でも 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            assert TestClient(app).get('/api/shipping/table').status_code == 503


class TestAdminSizeInfo:
    """管理 GET/PUT の応答に size_info が入る。"""

    def test_GETにsize_infoが入る(self, as_admin):
        """管理 GET の応答に version と size_info（8 件）が入ること。"""
        resp = TestClient(app).get('/api/shipping/rates')
        assert resp.status_code == 200
        assert resp.json()['size_info'] == SIZE_INFO and resp.json()['version'] == DEFAULT_VERSION

    def test_PUTの応答にsize_infoが入る(self, as_admin):
        """管理 PUT の保存後の応答にも size_info（8 件）が入ること。"""
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).put('/api/shipping/rates', json=_body())
        assert resp.status_code == 200
        assert resp.json()['size_info'] == SIZE_INFO


class TestSeoShippingPage:
    """/official/shipping が sitemap と固定ページのメタ情報に入る。"""

    def test_sitemapの固定ページ一覧に入る(self):
        """SITEMAP_STATIC_PATHS に /official/shipping があること。"""
        assert '/official/shipping' in seo.SITEMAP_STATIC_PATHS

    def test_sitemap_xmlに載る(self):
        """GET /sitemap.xml の loc に https://ei8htplants.com/official/shipping が入ること。"""
        sb = MagicMock()
        sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []
        sb.table.return_value.select.return_value.execute.return_value.data = []
        with patch('app.routes.seo.supabase', sb), patch('app.routes.seo.admin_supabase', sb, create=True):
            resp = TestClient(app).get('/sitemap.xml')
        assert resp.status_code == 200
        assert '<loc>https://ei8htplants.com/official/shipping</loc>' in resp.text

    def test_固定ページのタイトルと説明が決まっている(self):
        """STATIC_PAGES の /official/shipping が「送料表」のタイトルと説明を持つこと。"""
        from app.routes.seo.static_meta import STATIC_PAGES
        page = STATIC_PAGES['/official/shipping']
        assert page.title == '送料表'
        assert '送料表' in page.description
