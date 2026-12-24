"""サイズ別送料（商品ごとの発送サイズ × 都道府県）のテスト。
対象: backend/app/routes/shipping.py（build_default_rates・get_shipping_rates・rates_version・公開 API・管理 API）、
      backend/app/routes/orders.py の送料計算（個数 × サイズ別の送料の合計・Square の送料の行）、
      backend/migrations/032_product_shipping_size.sql の初期データ。
本番には接続しない（admin_supabase・Square はモック）。
"""
import hashlib
import logging
import re
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_auth
from app.main import app
from app.routes.shipping import (
    ADMIN_UNAVAILABLE_MESSAGE, MAX_FEE, PREFECTURES, PUBLIC_UNAVAILABLE_MESSAGE, SIZES, VERSION_CONFLICT_MESSAGE,
    ShippingRatesUnavailable, build_default_rates, get_shipping_rates, rates_version,
)
from app.routes.orders import MAX_ORDER_SHIPPING
from tests.orders.test_orders import ORDER_REQUEST, SAMPLE_PRODUCT, _make_admin_sb_for_create, _make_http_mock_success
from tests.orders.test_orders_attempts import _env, _seed, _send, _sq_payment
from tests.orders.test_orders_checkout_id import CID_A, _body as _cid_body
from tests.orders.test_orders_hardening import _order_with_items, _post_order, _rpc_names

# 変数の内容: URL: 管理用の送料表 API。
URL = '/api/shipping/rates'

# 変数の内容: DEFAULT: 既定の送料表（{サイズ: {都道府県名: 送料}}）。
DEFAULT = build_default_rates()

# 変数の内容: DEFAULT_VERSION: 表が空（既定値）のときの現在の版。
DEFAULT_VERSION = rates_version(DEFAULT)

# 変数の内容: MIGRATION: 032 のマイグレーション SQL のパス。
MIGRATION = Path(__file__).resolve().parents[2] / 'migrations' / '032_product_shipping_size.sql'


def _db_rows(fee_of=lambda i, size, p: 2000 + i) -> list[dict]:
    """8 サイズ × 47 都道府県（376 件）の DB 行を作る。サイズ昇順・北から順。

    Args:
        fee_of: (連番, サイズ, 都道府県名) から送料を返す関数

    Returns:
        [{'size': ..., 'prefecture': ..., 'fee': ...}, ...]
    """
    # 1. サイズ昇順・北から順に行を作る。
    rows = []
    for size in SIZES:
        for p in PREFECTURES:
            rows.append({'size': size, 'prefecture': p, 'fee': fee_of(len(rows), size, p)})
    return rows


def _sb(rows=None, error: Exception | None = None) -> MagicMock:
    """shipping_size_rates の読み込み結果を固定した admin_supabase のモックを作る。

    Args:
        rows: select().range().execute() が返す行
        error: 指定すると execute がこの例外を投げる

    Returns:
        モック
    """
    # 1. select チェーンの結果（または例外）を設定する。
    sb = MagicMock()
    ex = sb.table.return_value.select.return_value.range.return_value.execute
    if error is not None:
        ex.side_effect = error
    else:
        ex.return_value.data = rows
    return sb


def _table(rows: list[dict]) -> dict[int, dict[str, int]]:
    """DB 行のリストを {サイズ: {都道府県: 送料}} にする（rates_version の入力用）。

    Args:
        rows: _db_rows の形の行

    Returns:
        サイズ別の送料表
    """
    # 1. サイズごと・都道府県ごとに並べ直す。
    return {s: {r['prefecture']: r['fee'] for r in rows if r['size'] == s} for s in SIZES}


def _body(rows=None, version: str | None = DEFAULT_VERSION) -> dict:
    """PUT の本文を作る（既定は 376 件すべて 1500 円。版は既定値の表の版）。

    Args:
        rows: 差し替える行のリスト
        version: 本文に入れる版（None なら version を入れない）

    Returns:
        {'rates': [...], 'version': ...}
    """
    body = {'rates': rows if rows is not None else _db_rows(lambda i, s, p: 1500)}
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


class TestBuildDefaultRates:
    """build_default_rates: ヤマト運輸（関東＝埼玉発・税込）の運賃表から作る既定値。"""

    def test_8サイズ_47都道府県の376件で並びは昇順と北から順(self):
        """8 サイズ × 47 都道府県 = 376 件で、サイズは昇順・都道府県は北から順に並ぶこと。"""
        assert list(DEFAULT) == [60, 80, 100, 120, 140, 160, 180, 200]
        assert all(list(v) == PREFECTURES for v in DEFAULT.values())
        assert sum(len(v) for v in DEFAULT.values()) == 376

    @pytest.mark.parametrize('size,pref,fee', [
        (60, '東京都', 940), (80, '東京都', 1230), (200, '東京都', 4470),
        (60, '北海道', 1460), (80, '沖縄県', 2070), (200, '沖縄県', 8860),
        (60, '埼玉県', 790), (200, '埼玉県', 3690), (100, '大阪府', 1650),
    ])
    def test_代表値(self, size, pref, fee):
        """東京都・北海道・沖縄県・埼玉県（同一都道府県内）・大阪府の代表値が運賃表どおりであること。"""
        assert DEFAULT[size][pref] == fee

    def test_埼玉県だけが同じ地域の他県より安い(self):
        """発送元の埼玉県だけ同一都道府県内の運賃で、同じ関東の東京都より全サイズで安いこと。"""
        assert all(DEFAULT[s]['埼玉県'] < DEFAULT[s]['東京都'] for s in SIZES)

    def test_どの県でもサイズが大きいほど高い(self):
        """同じ都道府県では、サイズが大きくなるほど送料が高くなること。"""
        for p in PREFECTURES:
            fees = [DEFAULT[s][p] for s in SIZES]
            assert fees == sorted(fees) and len(set(fees)) == len(fees)

    def test_全部が0以上で上限以下の整数(self):
        """すべての金額が 0 以上 MAX_FEE 以下の整数であること。"""
        assert all(isinstance(f, int) and 0 <= f <= MAX_FEE for v in DEFAULT.values() for f in v.values())


class TestMigration032:
    """032_product_shipping_size.sql の初期データが build_default_rates と一致すること。"""

    @staticmethod
    def _inserted() -> list[tuple[int, str, int]]:
        """SQL の INSERT 部分から (サイズ, 都道府県, 送料) を読み取る。

        Returns:
            INSERT の行を出現順に並べたリスト
        """
        # 1. INSERT ... VALUES から ON CONFLICT までを取り出し、各行を読む。
        sql = MIGRATION.read_text(encoding='utf-8')
        start = sql.index('INSERT INTO shipping_size_rates')
        end = sql.index('ON CONFLICT', start)
        return [(int(a), b, int(c)) for a, b, c in re.findall(r"\((\d+), '([^']+)', (\d+)\)", sql[start:end])]

    def test_376行で重複がない(self):
        """INSERT が 376 行で、(サイズ, 都道府県) の重複がないこと。"""
        rows = self._inserted()
        assert len(rows) == 376
        assert len({(s, p) for s, p, _ in rows}) == 376

    def test_値がbuild_default_ratesと全件一致する(self):
        """SQL の 376 行の値が build_default_rates() と 1 件も違わないこと。"""
        assert {(s, p): f for s, p, f in self._inserted()} == {(s, p): f for s in SIZES for p, f in DEFAULT[s].items()}

    def test_再実行しても上書きしない書き方で商品の既定は60(self):
        """ON CONFLICT DO NOTHING で再実行に強く、products.shipping_size の既定が 60 の CHECK 付きであること。"""
        sql = MIGRATION.read_text(encoding='utf-8')
        assert 'ON CONFLICT (size, prefecture) DO NOTHING' in sql
        assert 'ADD COLUMN IF NOT EXISTS shipping_size integer NOT NULL DEFAULT 60' in sql
        assert 'CHECK (shipping_size IN (60, 80, 100, 120, 140, 160, 180, 200))' in sql
        assert 'PRIMARY KEY (size, prefecture)' in sql


class TestGetShippingRates:
    """get_shipping_rates: 表が無い・空のときだけ既定値、それ以外の不備は ShippingRatesUnavailable。"""

    def test_376件そろえばDBの値をサイズ昇順_北から順に返す(self):
        """DB が 376 件そろっていれば、既定値と違う値を サイズ昇順・北から順で返すこと。"""
        rows = list(reversed(_db_rows()))
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            rates = get_shipping_rates()
        assert list(rates) == SIZES
        assert all(list(v) == PREFECTURES for v in rates.values())
        assert rates[60]['北海道'] == 2000
        assert rates[200]['沖縄県'] == 2375
        assert rates != DEFAULT

    def test_1000行を超えても読めるよう範囲指定で読む(self):
        """既定の 1000 行上限に当たらないよう、range(0, 4999) で読むこと。"""
        sb = _sb(_db_rows())
        with patch('app.routes.shipping.admin_supabase', sb):
            get_shipping_rates()
        sb.table.assert_called_with('shipping_size_rates')
        sb.table.return_value.select.return_value.range.assert_called_with(0, 4999)

    def test_境界値の0と100000は有効(self):
        """送料 0 と 100000 は DB の値として採用されること。"""
        rows = _db_rows(lambda i, s, p: 0 if i % 2 == 0 else 100000)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            rates = get_shipping_rates()
        assert rates[60]['北海道'] == 0 and rates[60]['青森県'] == 100000

    def test_空の表なら既定値(self):
        """表が空（結果が空のリスト [] ）のときだけ既定値を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            assert get_shipping_rates() == DEFAULT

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
            assert get_shipping_rates() == DEFAULT

    def test_辞書の引数にコードがある例外でも表が無ければ既定値(self):
        """code 属性が無く args[0] の辞書に code がある例外でも、PGRST205 なら既定値を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=Exception({'code': 'PGRST205'}))):
            assert get_shipping_rates() == DEFAULT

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

    def test_375件で欠けていれば障害(self):
        """1 件でも欠けていたら（375 件・1 サイズ丸ごと欠け）障害になること。"""
        for rows in (_db_rows()[:-1], [r for r in _db_rows() if r['size'] != 120]):
            with patch('app.routes.shipping.admin_supabase', _sb(rows)):
                with pytest.raises(ShippingRatesUnavailable):
                    get_shipping_rates()

    @pytest.mark.parametrize('bad', [-1, 100001, 1000.5, '1000', True, None])
    def test_不正値が1つでもあれば障害(self, bad):
        """負数・100001・小数・文字列・bool・None が 1 件でもあれば障害になること。"""
        rows = _db_rows()
        rows[100]['fee'] = bad
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_サイズと都道府県の組が重複していれば障害(self):
        """(サイズ, 都道府県) が重複していれば、376 件のままでも障害になること。"""
        rows = _db_rows()
        rows[1]['prefecture'] = rows[0]['prefecture']
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_同じ組が重複して376件を超えても障害(self):
        """全 376 件に加えて同じ組の行が重複していても障害になること。"""
        rows = _db_rows() + [{'size': 60, 'prefecture': '東京都', 'fee': 1}]
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    def test_未対応の都道府県名が混じれば障害(self):
        """未対応の都道府県名が混じる（置き換わる・余分に増える）と障害になること。"""
        rows = _db_rows()
        rows[0]['prefecture'] = '蝦夷国'
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()
        rows = _db_rows() + [{'size': 60, 'prefecture': '蝦夷国', 'fee': 100}]
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    @pytest.mark.parametrize('bad_size', [90, 0, '60', True, None, 60.5])
    def test_未対応のサイズが混じれば障害(self, bad_size):
        """8 サイズ以外（90・0・文字列・bool・None・小数）の行が混じると障害になること。"""
        rows = _db_rows()
        rows[0]['size'] = bad_size
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()

    @pytest.mark.parametrize('rows', [[1, 2, 3], [{'size': 60}], 'abc'])
    def test_行の形が違えば障害(self, rows):
        """行が辞書でない・列が足りない・文字列のときは障害になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            with pytest.raises(ShippingRatesUnavailable):
                get_shipping_rates()


class TestRatesVersion:
    """rates_version（送料表の版）。"""

    def test_同じ内容なら同じ値で16文字(self):
        """同じ内容なら（辞書の並びが違っても）同じ 16 文字の 16 進文字列になること。"""
        shuffled = {s: dict(reversed(list(DEFAULT[s].items()))) for s in reversed(SIZES)}
        a, b = rates_version(DEFAULT), rates_version(shuffled)
        assert a == b and len(a) == 16 and int(a, 16) >= 0

    def test_1件違うと別の値(self):
        """1 件の金額が違えば別の値になること。"""
        changed = {s: dict(v) for s, v in DEFAULT.items()}
        changed[80]['東京都'] += 1
        assert rates_version(changed) != rates_version(DEFAULT)

    def test_サイズが違う同じ金額の入れ替えでも別の値(self):
        """金額が同じでもサイズが入れ替わる（60 と 80 の表を交換）と別の値になること。"""
        swapped = {**DEFAULT, 60: DEFAULT[80], 80: DEFAULT[60]}
        assert rates_version(swapped) != rates_version(DEFAULT)

    def test_サイズ昇順_北から順の文字列のsha256先頭16文字(self):
        """版が「サイズ:都道府県:金額」を改行でつないだ sha256 の先頭 16 文字であること。"""
        text = '\n'.join(f'{s}:{p}:{DEFAULT[s][p]}' for s in SIZES for p in PREFECTURES)
        assert rates_version(DEFAULT) == hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


class TestPublicApi:
    """公開 API（/shipping/fees・/shipping/rate・/shipping/prefectures）。"""

    def test_feesは東京都の8サイズの送料を文字列キーで返す(self):
        """/shipping/fees?prefecture=東京都 が {prefecture, fees: {"60": 940, ...}} の形で、no-store 付きで返ること。"""
        resp = TestClient(app).get('/api/shipping/fees', params={'prefecture': '東京都'})
        assert resp.status_code == 200
        data = resp.json()
        assert data['prefecture'] == '東京都'
        assert list(data['fees']) == ['60', '80', '100', '120', '140', '160', '180', '200']
        assert data['fees']['60'] == 940 and data['fees']['80'] == 1230 and data['fees']['200'] == 4470
        assert resp.headers['cache-control'] == 'no-store'

    def test_feesはDBの値を返す(self):
        """DB で 100 サイズ・東京都を 2024 円にすると、/shipping/fees がその値を返すこと。"""
        rows = _db_rows(lambda i, s, p: 2024 if (s, p) == (100, '東京都') else 500)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = TestClient(app).get('/api/shipping/fees', params={'prefecture': '東京都'})
        assert resp.json()['fees']['100'] == 2024 and resp.json()['fees']['60'] == 500

    def test_feesの未対応の都道府県は400(self):
        """表に無い都道府県は 400 になること。"""
        resp = TestClient(app).get('/api/shipping/fees', params={'prefecture': '蝦夷国'})
        assert resp.status_code == 400

    def test_feesの都道府県なしは422(self):
        """prefecture を付けないと 422 になること。"""
        assert TestClient(app).get('/api/shipping/fees').status_code == 422

    def test_旧rateは60サイズの送料だけを返す(self):
        """旧 /shipping/rate は、60 サイズの送料 {"fee"} だけを返し、no-store が付くこと（古い画面との互換）。"""
        rows = _db_rows(lambda i, s, p: 2024 if (s, p) == (60, '東京都') else 500)
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = TestClient(app).get('/api/shipping/rate', params={'prefecture': '東京都'})
        assert resp.status_code == 200
        assert resp.json() == {'fee': 2024}
        assert resp.headers['cache-control'] == 'no-store'

    def test_旧rateの未対応の都道府県は400(self):
        """旧 /shipping/rate も表に無い都道府県は 400 になること。"""
        assert TestClient(app).get('/api/shipping/rate', params={'prefecture': '蝦夷国'}).status_code == 400

    def test_prefecturesは北から順で47件(self):
        """/shipping/prefectures が北から順（北海道が先頭・沖縄県が最後）で 47 件返ること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(list(reversed(_db_rows())))):
            resp = TestClient(app).get('/api/shipping/prefectures')
        data = resp.json()
        assert data == PREFECTURES
        assert data[0] == '北海道' and data[-1] == '沖縄県' and len(data) == 47
        assert resp.headers['cache-control'] == 'no-store'

    @pytest.mark.parametrize('path', [
        '/api/shipping/fees?prefecture=東京都', '/api/shipping/rate?prefecture=東京都', '/api/shipping/prefectures',
    ])
    def test_障害は503で既定値を返さずno_store(self, path):
        """送料表の読み込み障害のとき公開 API は 503 と固定の文言を返し、no-store が付くこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = TestClient(app).get(path)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        assert resp.headers['cache-control'] == 'no-store'

    @pytest.mark.parametrize('data', [None, {}, ''])
    @pytest.mark.parametrize('path', ['/api/shipping/fees?prefecture=東京都', '/api/shipping/rate?prefecture=東京都'])
    def test_結果が空のリスト以外なら503(self, path, data):
        """結果が None・空の辞書・空文字のとき公開 API は 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = TestClient(app).get(path)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}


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

    def test_376件をサイズ昇順_北から順に返し版が付く(self, as_admin):
        """DB の値で {sizes, rates 376 件, version} を返し、並びがサイズ昇順・北から順で、version が rates_version と同じで no-store が付くこと。"""
        rows = _db_rows()
        with patch('app.routes.shipping.admin_supabase', _sb(list(reversed(rows)))):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 200
        data = resp.json()
        assert data['sizes'] == SIZES
        assert len(data['rates']) == 376
        assert [(r['size'], r['prefecture']) for r in data['rates']] == [(s, p) for s in SIZES for p in PREFECTURES]
        assert data['rates'][0] == {'size': 60, 'prefecture': '北海道', 'fee': 2000}
        assert data['version'] == rates_version(_table(rows))
        assert resp.headers['cache-control'] == 'no-store'

    def test_空の表は既定値と既定値の版(self, as_admin):
        """表が空のとき既定値の 376 件と、その版を返すこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 200
        assert {(r['size'], r['prefecture']): r['fee'] for r in resp.json()['rates']} == {
            (s, p): f for s in SIZES for p, f in DEFAULT[s].items()}
        assert resp.json()['version'] == DEFAULT_VERSION

    def test_障害は503で既定値を返さない(self, as_admin):
        """読み込み失敗のとき 503 と固定の文言を返し、既定値は返さないこと。"""
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 503
        assert resp.json() == {'detail': ADMIN_UNAVAILABLE_MESSAGE}
        assert resp.headers['cache-control'] == 'no-store'

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_結果が空のリスト以外なら503(self, as_admin, data):
        """管理 GET は、結果が None・空の辞書・空文字のとき 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
            resp = TestClient(app).get(URL)
        assert resp.status_code == 503
        assert resp.json() == {'detail': ADMIN_UNAVAILABLE_MESSAGE}


class TestAdminUpdate:
    """PUT /shipping/rates。"""

    def test_正常に保存して保存した内容と新しい版を返す(self, as_admin):
        """DB 関数が 1 回呼ばれ、保存した内容と新しい版を返すこと。読み込み・upsert の直接呼び出しはしないこと。"""
        sb = _sb([])
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 200
        assert sb.rpc.call_count == 1
        sb.table.assert_not_called()
        data = resp.json()
        assert len(data['rates']) == 376 and all(r['fee'] == 1500 for r in data['rates'])
        assert data['version'] == rates_version({s: {p: 1500 for p in PREFECTURES} for s in SIZES})
        assert data['version'] != DEFAULT_VERSION

    def test_受け取った順序が違っても保存結果はサイズ昇順_北から順(self, as_admin):
        """PUT の rates を逆順で送っても、返す rates はサイズ昇順・北から順に並ぶこと。"""
        rows = list(reversed(_db_rows(lambda i, s, p: 1500)))
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).put(URL, json=_body(rows))
        assert resp.status_code == 200
        assert [(r['size'], r['prefecture']) for r in resp.json()['rates']] == [(s, p) for s in SIZES for p in PREFECTURES]

    def test_DBの現在の版と同じなら保存できる(self, as_admin):
        """DB に値があるとき、その版を付けた PUT が 200 になること。"""
        rows = _db_rows()
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = TestClient(app).put(URL, json=_body(version=rates_version(_table(rows))))
        assert resp.status_code == 200

    def test_境界値の0と100000を保存できる(self, as_admin):
        """fee 0 と 100000 は 200 で保存できること。"""
        rows = _db_rows(lambda i, s, p: 0 if i == 0 else 100000)
        with patch('app.routes.shipping.admin_supabase', _sb([])):
            resp = TestClient(app).put(URL, json=_body(rows))
        assert resp.status_code == 200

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
        sb.rpc.assert_not_called()
        sb.table.return_value.upsert.assert_not_called()
        return resp

    @pytest.mark.parametrize('version', [None, 123, ['a'], {'a': 1}])
    def test_versionが無いか文字列でないと422(self, as_admin, version):
        """version が無い・文字列でないとき 422 になり、保存されないこと。"""
        body = _body(version=None)
        if version is not None:
            body['version'] = version
        self._put_422(body)

    def test_376件でないと422(self, as_admin):
        """375 件・空・未対応の都道府県を足した 377 件は 422 になること。"""
        rows = _db_rows(lambda i, s, p: 1500)
        self._put_422(_body(rows[:-1]))
        self._put_422(_body([]))
        self._put_422(_body(rows + [{'size': 60, 'prefecture': '蝦夷国', 'fee': 1}]))

    def test_1サイズ丸ごと欠けると422(self, as_admin):
        """200 サイズの 47 件が丸ごと無い（329 件）と 422 になること。"""
        rows = [r for r in _db_rows(lambda i, s, p: 1500) if r['size'] != 200]
        self._put_422(_body(rows))

    def test_重複は422(self, as_admin):
        """同じ (サイズ, 都道府県) が 2 回あると（376 件でも）422 になること。"""
        rows = _db_rows(lambda i, s, p: 1500)
        rows[1] = dict(rows[0])
        resp = self._put_422(_body(rows))
        assert '複数' in resp.json()['detail']

    @pytest.mark.parametrize('bad', [90, 0, 59, '60', 60.5, True, None])
    def test_未対応のサイズは422(self, as_admin, bad):
        """8 サイズ以外（90・0・59・文字列・小数・bool・null）が混じると 422 になること。"""
        rows = _db_rows(lambda i, s, p: 1500)
        rows[0]['size'] = bad
        self._put_422(_body(rows))

    def test_未対応の都道府県は422(self, as_admin):
        """未対応の都道府県名が混じると 422 になり、その名前が文言に入ること。"""
        rows = _db_rows(lambda i, s, p: 1500)
        rows[0]['prefecture'] = '蝦夷国'
        resp = self._put_422(_body(rows))
        assert '蝦夷国' in resp.json()['detail']

    @pytest.mark.parametrize('bad', [-1, 100001, 1000.5, '1000', True, False, None])
    def test_feeが不正だと422(self, as_admin, bad):
        """fee が負数・100001・小数・文字列・bool・null だと 422 になること。"""
        rows = _db_rows(lambda i, s, p: 1500)
        rows[150]['fee'] = bad
        self._put_422(_body(rows))

    @pytest.mark.parametrize('body', [
        {}, {'rates': 'x'}, {'rates': [1, 2]}, {'rates': [{'prefecture': '東京都'}]},
        {'rates': [{'size': 60, 'prefecture': '東京都'}]}, [], 'abc',
    ])
    def test_本文の形が違うと422(self, as_admin, body):
        """rates が無い・配列でない・要素の形が違う・本文が配列や文字列のとき 422 になること。"""
        self._put_422(body)

    def test_保存失敗は500で詳細を返さない(self, as_admin, caplog):
        """DB 関数の呼び出しが例外のとき 500 と固定メッセージだけを返し、例外の詳細を含めないこと。"""
        sb = _sb([])
        sb.rpc.return_value.execute.side_effect = RuntimeError('secret-key-abc')
        with caplog.at_level(logging.ERROR), patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 500
        assert resp.json() == {'detail': '送料を保存できませんでした'}
        assert 'secret-key-abc' not in resp.text
        assert 'secret-key-abc' not in caplog.text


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


def _products(*specs) -> list[dict]:
    """商品行のリストを作る（id・発送サイズ・単価を指定）。

    Args:
        specs: (商品 ID, 発送サイズ) または (商品 ID, 発送サイズ, 単価) の並び

    Returns:
        SAMPLE_PRODUCT をもとにした商品の辞書のリスト
    """
    # 1. 単価の既定は SAMPLE_PRODUCT と同じ 3000 円。
    return [{**SAMPLE_PRODUCT, 'id': s[0], 'name': f'商品{s[0]}', 'shipping_size': s[1], 'price': s[2] if len(s) > 2 else 3000,
             'stock': 99} for s in specs]


def _sb_with_products(products: list[dict]) -> MagicMock:
    """商品の取得結果を差し替えた注文用 DB モックを返す。

    Args:
        products: products 表の読み込みが返す行

    Returns:
        admin_supabase のモック
    """
    # 1. 商品の読み込み（発送サイズ・価格・在庫のどちらも同じチェーン）に答えるデータを差し替える。
    sb = _make_admin_sb_for_create(stock=99)
    sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = products
    return sb


def _items(*pairs) -> dict:
    """注文の入力（商品と個数の並び）を作る。

    Args:
        pairs: (商品 ID, 個数) の並び

    Returns:
        ORDER_REQUEST の items だけ差し替えた入力
    """
    return _order_with_items([{'product_id': pid, 'quantity': q} for pid, q in pairs])


class TestOrderShippingBySize:
    """注文の送料 ＝ 各商品の「個数 × その商品のサイズの、お届け先都道府県の送料」の合計。"""

    def test_60サイズ2個と100サイズ1個で東京都は個数かけたサイズ別の合計(self):
        """東京都宛て、60 サイズ×2 と 100 サイズ×1 なら、送料 940×2+1530=3410 円・合計 9000+3410 円で決済されること。"""
        sb = _sb_with_products(_products(('product-1', 60), ('product-2', 100)))
        http = _make_http_mock_success()
        resp = _post_order(_items(('product-1', 2), ('product-2', 1)), sb, http)
        assert resp.status_code == 200
        order_call, pay_call = http.post.call_args_list
        assert pay_call.kwargs['json']['amount_money']['amount'] == 3000 * 3 + 940 * 2 + 1530
        assert order_call.kwargs['json']['order']['service_charges'] == [
            {'name': '送料（60サイズ × 2個）', 'amount_money': {'amount': 1880, 'currency': 'JPY'}, 'calculation_phase': 'TOTAL_PHASE'},
            {'name': '送料（100サイズ × 1個）', 'amount_money': {'amount': 1530, 'currency': 'JPY'}, 'calculation_phase': 'TOTAL_PHASE'},
        ]

    def test_保存する注文の送料と合計は商品の合計とサイズ別送料の合計(self):
        """保存する注文（snapshot・メールの元）の shipping_fee が合計 3410 円、total が 12410 円になること。"""
        sb = _sb_with_products(_products(('product-1', 60), ('product-2', 100)))
        resp = _post_order(_items(('product-1', 2), ('product-2', 1)), sb, _make_http_mock_success())
        assert resp.status_code == 200
        saved = [c.args[0] for c in sb.table.return_value.insert.call_args_list
                 if c.args and isinstance(c.args[0], dict) and 'shipping_fee' in c.args[0]]
        assert saved and saved[0]['shipping_fee'] == 3410 and saved[0]['total'] == 9000 + 3410

    def test_同じサイズの別商品は1行にまとまり個数が足される(self):
        """80 サイズの商品 2 つ（1 個と 2 個）は、送料の行が「80サイズ × 3個」の 1 行（1230×3）になること。"""
        sb = _sb_with_products(_products(('product-1', 80), ('product-2', 80)))
        http = _make_http_mock_success()
        resp = _post_order(_items(('product-1', 1), ('product-2', 2)), sb, http)
        assert resp.status_code == 200
        charges = http.post.call_args_list[0].kwargs['json']['order']['service_charges']
        assert charges == [
            {'name': '送料（80サイズ × 3個）', 'amount_money': {'amount': 3690, 'currency': 'JPY'}, 'calculation_phase': 'TOTAL_PHASE'}]

    def test_同じ商品が2行に分かれていても個数を足して計算する(self):
        """同じ商品が 2 つの行（1 個と 2 個）に分かれていても、60 サイズ 3 個分の送料になること。"""
        sb = _sb_with_products(_products(('product-1', 60)))
        http = _make_http_mock_success()
        resp = _post_order(_items(('product-1', 1), ('product-1', 2)), sb, http)
        assert resp.status_code == 200
        charges = http.post.call_args_list[0].kwargs['json']['order']['service_charges']
        assert charges[0]['name'] == '送料（60サイズ × 3個）' and charges[0]['amount_money']['amount'] == 940 * 3

    def test_サイズごとの行は小さいサイズから並ぶ(self):
        """商品を大きいサイズから並べて注文しても、送料の行は 60→200 の昇順になること。"""
        sb = _sb_with_products(_products(('product-1', 200), ('product-2', 60)))
        http = _make_http_mock_success()
        resp = _post_order(_items(('product-1', 1), ('product-2', 1)), sb, http)
        assert resp.status_code == 200
        names = [c['name'] for c in http.post.call_args_list[0].kwargs['json']['order']['service_charges']]
        assert names == ['送料（60サイズ × 1個）', '送料（200サイズ × 1個）']

    def test_送料0円のサイズは行が付かない(self):
        """管理で 80 サイズの全県を 0 円にしたとき、80 サイズの行は付かず、他のサイズの行だけが付くこと。"""
        rates = build_default_rates()
        rates[80] = {p: 0 for p in PREFECTURES}
        sb = _sb_with_products(_products(('product-1', 60), ('product-2', 80)))
        http = _make_http_mock_success()
        with patch('app.routes.orders.get_shipping_rates', return_value=rates):
            resp = _post_order(_items(('product-1', 1), ('product-2', 1)), sb, http)
        assert resp.status_code == 200
        charges = http.post.call_args_list[0].kwargs['json']['order']['service_charges']
        assert [c['name'] for c in charges] == ['送料（60サイズ × 1個）']
        assert http.post.call_args_list[1].kwargs['json']['amount_money']['amount'] == 6000 + 940

    def test_埼玉県宛ては同一都道府県内の運賃(self):
        """埼玉県宛ての 200 サイズは 3690 円（同一都道府県内の運賃）で計算されること。"""
        sb = _sb_with_products(_products(('product-1', 200)))
        http = _make_http_mock_success()
        resp = _post_order({**_items(('product-1', 1)), 'prefecture': '埼玉県'}, sb, http)
        assert resp.status_code == 200
        assert http.post.call_args_list[1].kwargs['json']['amount_money']['amount'] == 3000 + 3690

    def test_管理で変えた送料が反映される(self):
        """DB で 60 サイズ・東京都を 1500 円に変えると、その額で送料の行・決済額・保存が計算されること。"""
        rows = _db_rows(lambda i, s, p: 1500 if (s, p) == (60, '東京都') else 999)
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = _post_order(_items(('product-1', 2)), sb, http)
        assert resp.status_code == 200
        order_call, pay_call = http.post.call_args_list
        assert order_call.kwargs['json']['order']['service_charges'][0]['amount_money'] == {'amount': 3000, 'currency': 'JPY'}
        assert pay_call.kwargs['json']['amount_money']['amount'] == 6000 + 3000

    def test_表が空なら既定値の送料で注文できる(self):
        """送料表が空（移行前）のとき、既定値（東京都・60 サイズ 940 円）で注文が通ること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 200
        assert http.post.call_args_list[1].kwargs['json']['amount_money']['amount'] == 3000 + 940

    def test_発送サイズは商品表のid_shipping_sizeだけを読む(self):
        """送料の計算で、products から 'id, shipping_size' だけを選んで読むこと。"""
        sb = _make_admin_sb_for_create(stock=5)
        resp = _post_order(ORDER_REQUEST, sb, _make_http_mock_success())
        assert resp.status_code == 200
        assert sb.table.return_value.select.call_args_list[0].args == ('id, shipping_size',)

    def test_存在しない商品は404で在庫にもSquareにも触らない(self):
        """カートに DB に無い商品があると、送料計算の段階で 404 になり、在庫・Square に触らないこと。"""
        sb = _sb_with_products(_products(('product-1', 60)))
        http = _make_http_mock_success()
        resp = _post_order(_items(('product-1', 1), ('product-9', 1)), sb, http)
        assert resp.status_code == 404
        _untouched(sb, http)

    @pytest.mark.parametrize('bad', [90, 0, '60', True, 60.0, None, 'missing'])
    def test_発送サイズが読めないか8サイズ以外は503で在庫もSquareも触らない(self, bad):
        """商品の shipping_size が列なし・None・8 サイズ以外・文字列・bool・小数のとき 503（固定の文言）になり、在庫・Square に触らないこと。"""
        product = _products(('product-1', 60))[0]
        if bad == 'missing':
            del product['shipping_size']
        else:
            product['shipping_size'] = bad
        sb, http = _sb_with_products([product]), _make_http_mock_success()
        resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        _untouched(sb, http)

    def test_checkout_idありでも発送サイズ不正は503で試行の行を作らない(self):
        """checkout_id ありの新しい購入で発送サイズが不正なら 503 になり、行を作らず在庫・Square に触らないこと。"""
        sb, http, resend = _env()
        sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = _products(('product-1', 90))
        resp = _send(sb, http, resend)
        assert resp.status_code == 503
        assert sb.attempts.rows == {}
        _untouched(sb, http)

    def test_送料表が障害なら商品の発送サイズが正しくても503(self):
        """送料表を読めないときは、商品の発送サイズが正しくても既定値で決済せず 503 になること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(error=RuntimeError('x'))):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        assert resp.json() == {'detail': PUBLIC_UNAVAILABLE_MESSAGE}
        _untouched(sb, http)

    def test_未対応の都道府県は400(self):
        """お届け先が表に無い都道府県のとき 400 になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'prefecture': '蝦夷国'}, sb, http)
        assert resp.status_code == 400
        _untouched(sb, http)


class TestExpectedShippingFee:
    """expected_shipping_fee（購入画面で見た送料の合計）の照合。違えば 409。"""

    def test_合計と一致すれば通る(self):
        """expected_shipping_fee が個数×サイズ別の合計（3410）と同じなら注文が通ること。"""
        sb = _sb_with_products(_products(('product-1', 60), ('product-2', 100)))
        resp = _post_order({**_items(('product-1', 2), ('product-2', 1)), 'expected_shipping_fee': 3410}, sb, _make_http_mock_success())
        assert resp.status_code == 200

    def test_60サイズ1個ぶんだけの値だと409で合計を返す(self):
        """複数商品なのに 1 件ぶんの送料（940）を送ると 409 になり、detail.shipping_fee が合計 3410 になり、在庫・Square を呼ばないこと。"""
        sb = _sb_with_products(_products(('product-1', 60), ('product-2', 100)))
        http = _make_http_mock_success()
        resp = _post_order({**_items(('product-1', 2), ('product-2', 1)), 'expected_shipping_fee': 940}, sb, http)
        assert resp.status_code == 409
        detail = resp.json()['detail']
        assert detail['code'] == 'shipping_fee_changed'
        assert detail['shipping_fee'] == 3410
        assert isinstance(detail['message'], str) and detail['message']
        _untouched(sb, http)

    def test_管理で変えた送料と違えば409で新しい合計を返す(self):
        """管理で 60 サイズ・東京都を 1500 円にしたあと、古い 940 円を送ると 409 で shipping_fee が 1500 になること。"""
        rows = _db_rows(lambda i, s, p: 1500 if (s, p) == (60, '東京都') else 999)
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(rows)):
            resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': 940}, sb, http)
        assert resp.status_code == 409
        assert resp.json()['detail']['shipping_fee'] == 1500
        _untouched(sb, http)

    def test_Noneなら照合しない(self):
        """expected_shipping_fee が null（または無し）なら照合せず通ること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': None}, sb, http)
        assert resp.status_code == 200

    @pytest.mark.parametrize('bad', [True, False, 1000.5, '1000', -1, MAX_ORDER_SHIPPING + 1])
    def test_不正値は422で在庫に触らない(self, bad):
        """bool・小数・文字列・負数・注文の送料の上限（MAX_ORDER_SHIPPING）+1 は 422 になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': bad}, sb, http)
        assert resp.status_code == 422
        _untouched(sb, http)

    def test_注文の送料の上限は1件の運賃の上限より大きい(self):
        """MAX_ORDER_SHIPPING は 10 億円で、1 件の運賃の上限 MAX_FEE（10 万円）より大きいこと。"""
        assert MAX_ORDER_SHIPPING == 1_000_000_000 and MAX_ORDER_SHIPPING > MAX_FEE

    def test_上限ちょうどは422にならず合計と違うので409(self):
        """expected_shipping_fee が MAX_ORDER_SHIPPING ちょうどなら 422 にならず、サーバーの合計と違うので 409 になること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        resp = _post_order({**ORDER_REQUEST, 'expected_shipping_fee': MAX_ORDER_SHIPPING}, sb, http)
        assert resp.status_code == 409
        _untouched(sb, http)

    def test_10万円を超える送料の合計でも通る(self):
        """沖縄県へ 200 サイズを 12 個（8860 × 12 = 106,320 円）の送料が、expected_shipping_fee と一致すれば注文が通り、その額で決済されること。"""
        sb = _sb_with_products(_products(('product-1', 200)))
        http = _make_http_mock_success()
        payload = {**_items(('product-1', 12)), 'prefecture': '沖縄県', 'expected_shipping_fee': 106320}
        resp = _post_order(payload, sb, http)
        assert resp.status_code == 200
        order_call, pay_call = http.post.call_args_list
        assert order_call.kwargs['json']['order']['service_charges'][0]['amount_money']['amount'] == 106320
        assert pay_call.kwargs['json']['amount_money']['amount'] == 3000 * 12 + 106320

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
        """送料表が 375 件で欠けているときも 503（既定値で決済しない）になること。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(_db_rows()[:-1])):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 503
        _untouched(sb, http)

    @pytest.mark.parametrize('data', [None, {}, ''])
    def test_結果が空のリスト以外なら503で在庫に触らない(self, data):
        """送料表の結果が None・空の辞書・空文字のとき、注文は 503 になり、在庫・Square に触らないこと。"""
        sb, http = _make_admin_sb_for_create(stock=5), _make_http_mock_success()
        with patch('app.routes.shipping.admin_supabase', _sb(data)):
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

    def test_支払い済みの復旧は送料の計算も商品の発送サイズの読み込みもしない(self):
        """charged の再送では _resolve_shipping_fee（送料表・発送サイズの読み込み）が呼ばれないこと。"""
        sb, http, resend = _env(None, _sq_payment())
        _seed(sb, 'charged', square_order_id='sq-order-1', square_payment_id='pay-5')
        with patch('app.routes.orders._resolve_shipping_fee', side_effect=AssertionError('呼ばれてはいけない')):
            resp = _send(sb, http, resend)
        assert resp.status_code == 200


class TestZeroTotal:
    """商品代金と送料の合計が 0 円の注文。

    044 から、checkout_id 付きの流れで条件（event・combined・送料 0・使用ポイント = 小計・会員・expected_* あり）を
    すべて満たす全額ポイント払いだけは 0 円で受け付ける（tests/orders/test_orders_free_points.py）。
    ここで見る「ポイントを使わない 0 円（0 円の商品だけ）」と、checkout_id の無い流れの 0 円は、今までどおり 400。
    """

    def test_合計0円は400で在庫確保の前に断る_checkout_idなし(self):
        """checkout_id の無い流れで、商品 0 円・送料 0 円（ポイントなし）の合計 0 円は 400 になり、在庫確保・Square に触らないこと。
        （この流れではポイントを使えないので、044 の全額ポイント払いの対象にならない）"""
        sb = _sb_with_products(_products(('product-1', 60, 0)))
        http = _make_http_mock_success()
        with patch('app.routes.orders.get_shipping_rates', return_value={s: {'東京都': 0} for s in SIZES}):
            resp = _post_order(ORDER_REQUEST, sb, http)
        assert resp.status_code == 400
        assert resp.json() == {'detail': '金額が 0 円の注文は受け付けられません。'}
        _untouched(sb, http)


def _rpc_sb(error: Exception | None = None, rows=None) -> MagicMock:
    """rpc の結果（または例外）を固定した admin_supabase のモックを作る。

    Args:
        error: 指定すると rpc(...).execute() がこの例外を投げる
        rows: 従来経路（フォールバック）が table().select() で読む行

    Returns:
        モック
    """
    # 1. 読み込みの結果を設定し、rpc の execute に例外を仕込む。
    sb = _sb([] if rows is None else rows)
    if error is not None:
        sb.rpc.return_value.execute.side_effect = error
    return sb


class TestAdminUpdateAtomic:
    """PUT /shipping/rates: DB 関数 shipping_size_rates_save による不可分な保存。"""

    def test_rpcに渡す引数(self, as_admin):
        """p_expected_version=本文の版、p_empty_version=既定表の版、p_pref_order=PREFECTURES、p_rows=376 件が渡ること。"""
        sb = _rpc_sb()
        rows = _db_rows(lambda i, s, p: 1500 + i)
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body(rows, version='abcdef0123456789'))
        assert resp.status_code == 200
        name, params = sb.rpc.call_args.args
        assert name == 'shipping_size_rates_save'
        assert set(params) == {'p_expected_version', 'p_empty_version', 'p_pref_order', 'p_rows'}
        assert params['p_expected_version'] == 'abcdef0123456789'
        assert params['p_empty_version'] == rates_version(build_default_rates()) == DEFAULT_VERSION
        assert params['p_pref_order'] == PREFECTURES
        assert params['p_rows'] == rows and len(params['p_rows']) == 376
        # 1. サイズ昇順・北から順で、updated_at は関数側で付けるので渡さない
        assert all(set(r) == {'size', 'prefecture', 'fee'} for r in params['p_rows'])

    def test_受け取った順序が違っても行はサイズ昇順_北から順で渡す(self, as_admin):
        """逆順で送っても p_rows はサイズ昇順・北から順になること。"""
        sb = _rpc_sb()
        rows = list(reversed(_db_rows(lambda i, s, p: 1500)))
        with patch('app.routes.shipping.admin_supabase', sb):
            TestClient(app).put(URL, json=_body(rows))
        got = [(r['size'], r['prefecture']) for r in sb.rpc.call_args.args[1]['p_rows']]
        assert got == [(s, p) for s in SIZES for p in PREFECTURES]

    @pytest.mark.parametrize('error', [_CodedError('P0001'), RuntimeError('version_conflict')])
    def test_version_conflictは409(self, as_admin, error):
        """コード P0001 またはメッセージ version_conflict なら 409 と固定の文言になること。"""
        with patch('app.routes.shipping.admin_supabase', _rpc_sb(error)):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 409
        assert resp.json() == {'detail': VERSION_CONFLICT_MESSAGE}

    @pytest.mark.parametrize('error', [_CodedError('P0002'), RuntimeError('table_incomplete')])
    def test_table_incompleteは503(self, as_admin, error):
        """コード P0002 またはメッセージ table_incomplete なら 503 になること。"""
        with patch('app.routes.shipping.admin_supabase', _rpc_sb(error)):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 503
        assert resp.json() == {'detail': ADMIN_UNAVAILABLE_MESSAGE}

    def test_その他の例外は500で詳細を返さない(self, as_admin, caplog):
        """想定外の例外は 500 の固定文言になり、例外の中身は応答に出ないこと。"""
        with patch('app.routes.shipping.admin_supabase', _rpc_sb(RuntimeError('secret-detail'))):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 500
        assert resp.json() == {'detail': '送料を保存できませんでした'}
        assert 'secret-detail' not in resp.text

    @pytest.mark.parametrize('code', ['PGRST202', '42883'])
    def test_関数が無いときは従来経路で保存する(self, as_admin, code):
        """関数が未作成（PGRST202・42883）なら、読み -> 照合 -> upsert の従来経路で保存すること。"""
        sb = _rpc_sb(_CodedError(code))
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 200
        up = sb.table.return_value.upsert
        assert up.call_count == 1
        payload = up.call_args.args[0]
        assert len(payload) == 376 and all(p['fee'] == 1500 and p['updated_at'] for p in payload)
        assert up.call_args.kwargs == {'on_conflict': 'size,prefecture'}

    def test_従来経路でも版が違えば409で保存しない(self, as_admin):
        """フォールバック先でも版が違うと 409 になり、upsert されないこと。"""
        sb = _rpc_sb(_CodedError('PGRST202'))
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body(version='0000000000000000'))
        assert resp.status_code == 409
        sb.table.return_value.upsert.assert_not_called()

    def test_従来経路で読み込みに失敗すると503で保存しない(self, as_admin):
        """フォールバック先で版の照合の読み込みが失敗すると 503 になり、upsert されないこと。"""
        sb = _sb(error=RuntimeError('x'))
        sb.rpc.return_value.execute.side_effect = _CodedError('42883')
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 503
        sb.table.return_value.upsert.assert_not_called()

    def test_従来経路のupsert失敗は500(self, as_admin):
        """フォールバック先の upsert が失敗すると 500 になること。"""
        sb = _rpc_sb(_CodedError('PGRST202'))
        sb.table.return_value.upsert.return_value.execute.side_effect = RuntimeError('x')
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body())
        assert resp.status_code == 500

    def test_422のときはrpcを呼ばない(self, as_admin):
        """本文の検証（欠け）で 422 のとき、DB 関数は呼ばれないこと。"""
        sb = _rpc_sb()
        with patch('app.routes.shipping.admin_supabase', sb):
            resp = TestClient(app).put(URL, json=_body(_db_rows()[:-1]))
        assert resp.status_code == 422
        sb.rpc.assert_not_called()

    def test_migration034に計算式と権限がある(self):
        """034 の SQL が、版の計算式・エラーコード・権限（service_role のみ）を含むこと。"""
        sql = (Path(__file__).resolve().parents[2] / 'migrations' / '034_shipping_rates_atomic_save.sql').read_text(encoding='utf-8')
        for needle in ('pg_advisory_xact_lock', "ERRCODE = 'P0001'", "ERRCODE = 'P0002'", 'array_position(p_pref_order, prefecture)',
                       "E'\\n'", 'left(encode(sha256(', 'REVOKE EXECUTE ON FUNCTION', 'TO service_role', "NOTIFY pgrst, 'reload schema'"):
            assert needle in sql, needle
