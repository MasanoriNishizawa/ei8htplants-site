"""
products エンドポイントのテスト。
対象: backend/app/routes/products.py
テスト概要: 商品の一覧取得・単件取得・作成・更新・削除・在庫更新の正常/異常ケースを確認する。
"""
from unittest.mock import MagicMock, patch
from fastapi.testclient import TestClient
from app.main import app
from app.auth import require_auth
from tests._helpers import as_admin, not_found_error

# --- テスト用サンプルデータ ---

# 公開済み商品サンプル
PUBLISHED_PRODUCT = {
    'id': 'p1',
    'name': '公開商品',
    'description': '説明',
    'price': 5000,
    'stock': 10,
    'image_urls': [],
    'tags': [],
    'is_published': True,
    'display_order': 1,
    'category': 'アガベ',
}

# 非公開商品サンプル
DRAFT_PRODUCT = {
    'id': 'p2',
    'name': '非公開商品',
    'description': '説明2',
    'price': 3000,
    'stock': 5,
    'image_urls': [],
    'tags': [],
    'is_published': False,
    'display_order': 2,
    'category': '鉢',
}


def _make_sb_mock():
    """admin_supabase の MagicMock を返す。各テストで個別に設定する。

    Returns:
        設定したテスト用モックを返す。
    """
    # 1. admin_supabase の MagicMock を返す。各テストで個別に設定する。
    return MagicMock()


def _auth_override():
    """認証を無効化するオーバーライド関数。テスト時のみ使用する。

    Returns:
        認証依存関係を差し替える関数を返す。
    """
    # 1. 認証を無効化するオーバーライド関数。テスト時のみ使用する。
    return None


class TestListProducts:
    """商品一覧 GET /api/products のテスト。"""

    def test_デフォルトは公開済みのみ返す(self):
        """?all 未指定のとき is_published=True の商品のみ返ること。

        Returns:
            なし。
        """
        # 変数の内容: chain: Supabase クエリの呼び出し連鎖モック、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. ?all 未指定のとき is_published=True の商品のみ返ること。
        mock_sb = _make_sb_mock()
        # table().select().order().eq().execute().data のチェーン
        chain = mock_sb.table.return_value.select.return_value.order.return_value
        # 変数の内容: chain.eq.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ、chain.execute.return_value.data: モックのクエリ応答に含めるデータ。
        chain.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        chain.execute.return_value.data = [PUBLISHED_PRODUCT, DRAFT_PRODUCT]

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products')

        assert resp.status_code == 200
        # 変数の内容: data: Supabase モックが返す公開商品レコード一覧。。
        data = resp.json()
        assert len(data) == 1
        assert data[0]['id'] == 'p1'

    def test_ログイン済みでall_trueを指定すると非公開も含む全件が返る(self):
        """管理者としてログインして ?all=true を指定すると、非公開を含む全件が返り is_published で絞らないこと。

        Returns:
            なし。
        """
        # 変数の内容: chain: Supabase クエリの呼び出し連鎖モック、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 管理者としてログインして ?all=true を指定すると、非公開を含む全件が返り is_published で絞らないこと。
        mock_sb = _make_sb_mock()
        chain = mock_sb.table.return_value.select.return_value.order.return_value
        # all=true では eq を呼ばずそのまま execute する
        chain.execute.return_value.data = [PUBLISHED_PRODUCT, DRAFT_PRODUCT]

        with patch('app.routes.products.admin_supabase', mock_sb), as_admin():
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products?all=true')

        assert resp.status_code == 200
        assert len(resp.json()) == 2
        chain.eq.assert_not_called()

    def test_未ログインでall_trueを指定すると401になりDBを読まない(self):
        """Authorization ヘッダーなしで ?all=true を指定すると 401 になり、非公開の商品が漏れないこと。

        Returns:
            なし。
        """
        # 変数の内容: mock_sb: 公開用 Supabase クライアントのモック。
        # 1. Authorization ヘッダーなしで ?all=true を指定すると 401 になり、非公開の商品が漏れないこと。
        mock_sb = _make_sb_mock()

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products?all=true')

        assert resp.status_code == 401
        mock_sb.table.assert_not_called()

    def test_商品が0件のとき空配列(self):
        """DBが空のとき空配列が返ること。

        Returns:
            なし。
        """
        # 変数の内容: chain: Supabase クエリの呼び出し連鎖モック、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. DBが空のとき空配列が返ること。
        mock_sb = _make_sb_mock()
        chain = mock_sb.table.return_value.select.return_value.order.return_value
        # 変数の内容: chain.eq.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        chain.eq.return_value.execute.return_value.data = []

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products')

        assert resp.status_code == 200
        assert resp.json() == []


class TestGetProduct:
    """商品単件取得 GET /api/products/:id のテスト。"""

    def test_存在するIDで商品を取得できる(self):
        """未ログインで公開中の商品の ID を指定すると、is_published=True で絞った上で商品が返ること。

        Returns:
            なし。
        """
        # 変数の内容: eq_id: 対象 ID で絞り込むモック条件、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 未ログインで公開中の商品の ID を指定すると、is_published=True で絞った上で商品が返ること。
        mock_sb = _make_sb_mock()
        eq_id = mock_sb.table.return_value.select.return_value.eq.return_value
        # 変数の内容: eq_id.eq.return_value.single.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        eq_id.eq.return_value.single.return_value.execute.return_value.data = PUBLISHED_PRODUCT

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products/p1')

        assert resp.status_code == 200
        assert resp.json()['id'] == 'p1'
        assert resp.json()['name'] == '公開商品'
        eq_id.eq.assert_called_once_with('is_published', True)

    def test_存在しないIDで404(self):
        """存在しない ID（single() が PGRST116 を投げる）を指定すると 404 が返ること。

        Returns:
            なし。
        """
        # 変数の内容: eq_id: 対象 ID で絞り込むモック条件、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 存在しない ID（single() が PGRST116 を投げる）を指定すると 404 が返ること。
        mock_sb = _make_sb_mock()
        eq_id = mock_sb.table.return_value.select.return_value.eq.return_value
        # 変数の内容: eq_id.eq.return_value.single.return_value.execute.side_effect: モック呼び出し時に返す例外または副作用。
        eq_id.eq.return_value.single.return_value.execute.side_effect = not_found_error()

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products/nonexistent')

        assert resp.status_code == 404

    def test_未ログインで非公開の商品を指定すると404になる(self):
        """非公開の商品は公開で絞ると 0 件になるため、未ログインでは 404 が返り商品名が漏れないこと。

        Returns:
            なし。
        """
        # 変数の内容: eq_id: 対象 ID で絞り込むモック条件、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 非公開の商品は公開で絞ると 0 件になるため、未ログインでは 404 が返り商品名が漏れないこと。
        mock_sb = _make_sb_mock()
        eq_id = mock_sb.table.return_value.select.return_value.eq.return_value
        # 変数の内容: eq_id.eq.return_value.single.return_value.execute.side_effect: モック呼び出し時に返す例外または副作用、eq_id.single.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        eq_id.eq.return_value.single.return_value.execute.side_effect = not_found_error()
        eq_id.single.return_value.execute.return_value.data = DRAFT_PRODUCT

        with patch('app.routes.products.admin_supabase', mock_sb):
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products/p2')

        assert resp.status_code == 404
        assert '非公開商品' not in resp.text

    def test_ログイン済みなら非公開の商品も取得できる(self):
        """管理者としてログインしていれば is_published で絞らず、非公開の商品も返ること。

        Returns:
            なし。
        """
        # 変数の内容: eq_id: 対象 ID で絞り込むモック条件、mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 管理者としてログインしていれば is_published で絞らず、非公開の商品も返ること。
        mock_sb = _make_sb_mock()
        eq_id = mock_sb.table.return_value.select.return_value.eq.return_value
        # 変数の内容: eq_id.single.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        eq_id.single.return_value.execute.return_value.data = DRAFT_PRODUCT

        with patch('app.routes.products.admin_supabase', mock_sb), as_admin():
            # 変数の内容: resp: API から返されたレスポンス。
            resp = TestClient(app).get('/api/products/p2')

        assert resp.status_code == 200
        assert resp.json()['id'] == 'p2'
        eq_id.eq.assert_not_called()


class TestCreateProduct:
    """商品作成 POST /api/products のテスト。"""

    def test_正常に商品を作成できる(self):
        """正しいリクエストボディで商品が作成され、作成されたレコードが返ること。

        Returns:
            なし。
        """
        # 変数の内容: mock_sb: 公開用 Supabase クライアントのモック。
        mock_sb = _make_sb_mock()
        # 変数の内容: mock_sb.table.return_value.insert.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        mock_sb.table.return_value.insert.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]

        # 変数の内容: payload: DB に保存する値。
        payload = {
            'name': '新商品',
            'price': 5000,
            'stock': 10,
            'is_published': True,
        }

        # 1. app.dependency_overrides で require_auth を無効化する
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb):
                # 変数の内容: resp: API から返されたレスポンス。
                resp = TestClient(app).post('/api/products', json=payload)
        finally:
            # 2. テスト後に必ずオーバーライドを解除する
            app.dependency_overrides.pop(require_auth, None)

        assert resp.status_code == 200
        assert resp.json()['id'] == 'p1'


class TestUpdateProduct:
    """商品更新 PUT /api/products/:id のテスト。"""

    def test_正常に商品を更新できる(self):
        """既存商品の更新ができ、更新後レコードが返ること。

        Returns:
            なし。
        """
        # 変数の内容: mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 既存商品の更新ができ、更新後レコードが返ること。
        mock_sb = _make_sb_mock()
        # 変数の内容: mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]

        # 変数の内容: payload: DB に保存する値。
        payload = {
            'name': '更新後商品名',
            'price': 6000,
            'stock': 8,
            'is_published': True,
        }

        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb):
                # 変数の内容: resp: API から返されたレスポンス。
                resp = TestClient(app).put('/api/products/p1', json=payload)
        finally:
            app.dependency_overrides.pop(require_auth, None)

        assert resp.status_code == 200
        assert resp.json()['id'] == 'p1'


class TestDeleteProduct:
    """商品削除 DELETE /api/products/:id のテスト。"""

    def test_正常に商品を削除するとokが返る(self):
        """削除に成功すると {"ok": True} が返ること。

        Returns:
            なし。
        """
        # 変数の内容: mock_sb: 公開用 Supabase クライアントのモック。
        # 1. 削除に成功すると {"ok": True} が返ること。
        mock_sb = _make_sb_mock()

        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb):
                # 変数の内容: resp: API から返されたレスポンス。
                resp = TestClient(app).delete('/api/products/p1')
        finally:
            app.dependency_overrides.pop(require_auth, None)

        assert resp.status_code == 200
        assert resp.json() == {'ok': True}


class TestUpdateStock:
    """在庫更新 PATCH /api/products/:id/stock のテスト。"""

    def test_在庫数を正常に更新できる(self):
        """在庫数の更新ができ、更新後レコードが返ること。

        Returns:
            なし。
        """
        # 変数の内容: mock_sb: 公開用 Supabase クライアントのモック、updated: 更新後の DB レコード。
        # 1. 在庫数の更新ができ、更新後レコードが返ること。
        mock_sb = _make_sb_mock()
        updated = {**PUBLISHED_PRODUCT, 'stock': 20}
        # 変数の内容: mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data: モックのクエリ応答に含めるデータ。
        mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [updated]

        # 変数の内容: payload: DB に保存する値。
        payload = {'stock': 20}

        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb):
                # 変数の内容: resp: API から返されたレスポンス。
                resp = TestClient(app).patch('/api/products/p1/stock', json=payload)
        finally:
            app.dependency_overrides.pop(require_auth, None)

        assert resp.status_code == 200
        assert resp.json()['stock'] == 20


class TestProductBrands:
    """商品のブランド（brands）の検証・保存・絞り込みのテスト。"""

    def _post(self, brands=None, mock_sb=None):
        """商品作成を呼ぶ（brands 未指定なら送らない）。

        Args:
            brands: 送る brands。None なら項目ごと省く
            mock_sb: 差し替える admin_supabase

        Returns:
            レスポンス
        """
        # 1. 最小の入力に brands を足して POST する。
        payload = {'name': '新商品', 'price': 100}
        if brands is not None:
            payload['brands'] = brands
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb or MagicMock()):
                return TestClient(app).post('/api/products', json=payload)
        finally:
            app.dependency_overrides.pop(require_auth, None)

    def test_未指定はei8htplantsになり保存される(self):
        """brands を省くと ['ei8htplants'] で保存されること。"""
        mock_sb = MagicMock()
        mock_sb.table.return_value.insert.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        assert self._post(mock_sb=mock_sb).status_code == 200
        assert mock_sb.table.return_value.insert.call_args[0][0]['brands'] == ['ei8htplants']

    def test_重複は除いて保存される(self):
        """重複したキーは 1 つにまとめて保存されること。"""
        mock_sb = MagicMock()
        mock_sb.table.return_value.insert.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        assert self._post(['hue', 'ei8htplants', 'hue'], mock_sb).status_code == 200
        assert mock_sb.table.return_value.insert.call_args[0][0]['brands'] == ['hue', 'ei8htplants']

    def test_空と不正なキーは422(self):
        """空配列・許可されないキーは 422 になること。"""
        assert self._post([]).status_code == 422
        assert self._post(['unknown']).status_code == 422

    def test_更新でも保存される(self):
        """PUT で brands が更新内容に含まれること。"""
        mock_sb = MagicMock()
        mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb), patch('app.routes.products._previous_stock', return_value=1):
                resp = TestClient(app).put('/api/products/p1', json={'name': 'x', 'price': 1, 'brands': ['habitat-oides']})
        finally:
            app.dependency_overrides.pop(require_auth, None)
        assert resp.status_code == 200
        assert mock_sb.table.return_value.update.call_args[0][0]['brands'] == ['habitat-oides']

    def test_更新でbrands省略なら更新内容に含まれない(self):
        """PUT で brands を省くと、保存済みの値を上書きしないこと。"""
        mock_sb = MagicMock()
        mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb), patch('app.routes.products._previous_stock', return_value=1):
                resp = TestClient(app).put('/api/products/p1', json={'name': 'x', 'price': 1})
        finally:
            app.dependency_overrides.pop(require_auth, None)
        assert resp.status_code == 200
        assert 'brands' not in mock_sb.table.return_value.update.call_args[0][0]

    def test_brand指定で包含条件が付く(self):
        """?brand=hue で brands に hue を含む条件が付き、公開条件も維持されること。"""
        mock_sb = MagicMock()
        q = mock_sb.table.return_value.select.return_value.order.return_value
        q.eq.return_value = q
        q.contains.return_value = q
        q.execute.return_value.data = [PUBLISHED_PRODUCT]
        with patch('app.routes.products.admin_supabase', mock_sb):
            resp = TestClient(app).get('/api/products?brand=hue')
        assert resp.status_code == 200
        q.eq.assert_called_once_with('is_published', True)
        q.contains.assert_called_once_with('brands', ['hue'])

    def test_brand未指定は絞り込まない(self):
        """brand 未指定なら contains を呼ばないこと。"""
        mock_sb = MagicMock()
        q = mock_sb.table.return_value.select.return_value.order.return_value
        q.eq.return_value = q
        q.execute.return_value.data = []
        with patch('app.routes.products.admin_supabase', mock_sb):
            assert TestClient(app).get('/api/products').status_code == 200
        q.contains.assert_not_called()

    def test_不正なbrandは422(self):
        """?brand に許可されないキーを渡すと 422 になること。"""
        with patch('app.routes.products.admin_supabase', MagicMock()):
            assert TestClient(app).get('/api/products?brand=foo').status_code == 422


class TestProductStockOptional:
    """商品の stock が省略できること（作成は 0・更新は保存済みを維持）のテスト。"""

    def _put(self, extra, before=0):
        """商品更新を呼び、(応答, モック, 再入荷予約のモック) を返す。

        Args:
            extra: 本文に足す項目（stock など）
            before: 更新前の在庫数

        Returns:
            (レスポンス, admin_supabase のモック, 再入荷通知予約のモック)
        """
        # 1. update の結果を用意して PUT する。
        mock_sb = MagicMock()
        mock_sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb), \
                    patch('app.routes.products._previous_stock', return_value=before), \
                    patch('app.routes.products._schedule_restock_notice') as sched:
                resp = TestClient(app).put('/api/products/p1', json={'name': 'x', 'price': 1, **extra})
        finally:
            app.dependency_overrides.pop(require_auth, None)
        return resp, mock_sb, sched

    def _post(self, extra):
        """商品作成を呼び、(応答, モック) を返す。

        Args:
            extra: 本文に足す項目

        Returns:
            (レスポンス, admin_supabase のモック)
        """
        # 1. insert の結果を用意して POST する。
        mock_sb = MagicMock()
        mock_sb.table.return_value.insert.return_value.execute.return_value.data = [PUBLISHED_PRODUCT]
        app.dependency_overrides[require_auth] = _auth_override
        try:
            with patch('app.routes.products.admin_supabase', mock_sb):
                resp = TestClient(app).post('/api/products', json={'name': '新商品', 'price': 100, **extra})
        finally:
            app.dependency_overrides.pop(require_auth, None)
        return resp, mock_sb

    def test_更新でstock省略なら更新内容に含まれず再入荷通知も予約しない(self):
        """PUT で stock を省くと、保存済みの在庫を上書きせず、再入荷通知も予約しないこと。"""
        resp, mock_sb, sched = self._put({})
        assert resp.status_code == 200
        assert 'stock' not in mock_sb.table.return_value.update.call_args[0][0]
        sched.assert_not_called()

    def test_作成でstock省略なら0で保存される(self):
        """POST で stock を省くと 0 で insert されること。"""
        resp, mock_sb = self._post({})
        assert resp.status_code == 200
        assert mock_sb.table.return_value.insert.call_args[0][0]['stock'] == 0

    def test_作成でstock明示ならそのまま保存される(self):
        """POST で stock を指定するとその値で insert されること。"""
        resp, mock_sb = self._post({'stock': 7})
        assert resp.status_code == 200
        assert mock_sb.table.return_value.insert.call_args[0][0]['stock'] == 7

    def test_更新でstock明示ならそのまま保存され再入荷通知を予約する(self):
        """PUT で stock を指定すると更新内容に含まれ、通知の予約の判定に渡ること。"""
        resp, mock_sb, sched = self._put({'stock': 5}, before=0)
        assert resp.status_code == 200
        assert mock_sb.table.return_value.update.call_args[0][0]['stock'] == 5
        sched.assert_called_once()
        assert sched.call_args[0][2:] == (0, 5)

    def test_更新でstock0を明示すると0で保存される(self):
        """PUT で stock: 0 を指定すると（省略と区別されて）0 で更新されること。"""
        resp, mock_sb, _ = self._put({'stock': 0}, before=3)
        assert resp.status_code == 200
        assert mock_sb.table.return_value.update.call_args[0][0]['stock'] == 0

    def test_stockが負なら作成も更新も422(self):
        """stock が負の値だと作成・更新とも 422 になり、DB に書かないこと。"""
        resp, mock_sb = self._post({'stock': -1})
        assert resp.status_code == 422
        mock_sb.table.return_value.insert.assert_not_called()
        resp, mock_sb, _ = self._put({'stock': -1})
        assert resp.status_code == 422
        mock_sb.table.return_value.update.assert_not_called()
