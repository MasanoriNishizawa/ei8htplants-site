"""
商品の公開・非公開の一括設定 PATCH /api/products/bulk-publish のテスト（BE-AT-01〜）。
対象: backend/app/routes/products.py の bulk_publish_products
テスト概要: 正常（公開・非公開）・更新する列が is_published だけであること・重複 ID の除去・
存在しない ID（missing_ids）・入力の検証（422）・認証（401）・DB 例外（500。内部の詳細を出さない）・
既存の経路（PATCH /{id}/stock・PUT /{id}）と衝突しないことを確かめる。DB はモックで、本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.main import app
from tests._helpers import as_admin

# 変数の内容: ID_A, ID_B, ID_C: テスト用の商品 ID（UUID の形）。
ID_A = '11111111-1111-4111-8111-111111111111'
ID_B = '22222222-2222-4222-8222-222222222222'
ID_C = '33333333-3333-4333-8333-333333333333'


def _row(pid: str, published: bool) -> dict:
    """更新後の商品の行（DB が返す形の一部）を作る。

    Args:
        pid: 商品 ID
        published: 更新後の公開状態

    Returns:
        商品の行の dict。
    """
    # 1. 最小限の列だけを持つ行を返す。
    return {'id': pid, 'name': f'商品{pid[:2]}', 'is_published': published, 'stock': 3, 'price': 1000}


def _sb(rows) -> MagicMock:
    """update().in_().execute().data が rows を返す admin_supabase のモックを作る。

    Args:
        rows: 更新後の行のリスト

    Returns:
        モック。
    """
    # 1. チェーンの末尾に rows を設定する。
    sb = MagicMock()
    sb.table.return_value.update.return_value.in_.return_value.execute.return_value.data = rows
    return sb


def _patch(body, sb, admin: bool = True):
    """bulk-publish を呼び、レスポンスを返す。

    Args:
        body: リクエスト本文（dict）
        sb: admin_supabase のモック
        admin: True なら管理者としてログインした扱いにする

    Returns:
        レスポンス。
    """
    # 1. 管理者の扱いにして（必要なら）、DB をモックに差し替えて呼ぶ。
    client = TestClient(app, raise_server_exceptions=False)
    with patch('app.routes.products.admin_supabase', sb):
        if admin:
            with as_admin():
                return client.patch('/api/products/bulk-publish', json=body)
        return client.patch('/api/products/bulk-publish', json=body)


class TestBulkPublish:
    """一括設定の正常系。"""

    def test_公開にすると_is_publishedがTrueで更新され_更新後の行が返る(self):
        """is_published=true で 200・products に更新後の行・missing_ids は空。"""
        # 1. 2 件を公開にする。
        sb = _sb([_row(ID_A, True), _row(ID_B, True)])
        resp = _patch({'ids': [ID_A, ID_B], 'is_published': True}, sb)
        assert resp.status_code == 200
        data = resp.json()
        assert [p['id'] for p in data['products']] == [ID_A, ID_B]
        assert all(p['is_published'] is True for p in data['products'])
        assert data['missing_ids'] == []
        sb.table.assert_called_once_with('products')
        sb.table.return_value.update.assert_called_once_with({'is_published': True})

    def test_非公開にすると_is_publishedがFalseで更新される(self):
        """is_published=false で 200・更新に渡す値は False。"""
        # 1. 1 件を非公開にする。
        sb = _sb([_row(ID_A, False)])
        resp = _patch({'ids': [ID_A], 'is_published': False}, sb)
        assert resp.status_code == 200
        assert resp.json()['products'][0]['is_published'] is False
        sb.table.return_value.update.assert_called_once_with({'is_published': False})

    def test_更新に渡す列はis_publishedだけ_価格や在庫などは渡さない(self):
        """一覧の古い値で別の変更を巻き戻さないよう、update の引数のキーは is_published のみ。"""
        # 1. 呼び出した update の引数を確かめる。
        sb = _sb([_row(ID_A, True)])
        _patch({'ids': [ID_A], 'is_published': True, 'price': 1, 'stock': 99, 'name': 'x'}, sb)
        (arg,), _ = sb.table.return_value.update.call_args
        assert set(arg.keys()) == {'is_published'}

    def test_更新は1回だけで_in_にidsが渡る(self):
        """1 回の更新（.in_('id', ids)）で書き換える。複数回の update はしない。"""
        # 1. in_ の引数を確かめる。
        sb = _sb([_row(ID_A, True), _row(ID_B, True)])
        _patch({'ids': [ID_A, ID_B], 'is_published': True}, sb)
        assert sb.table.return_value.update.call_count == 1
        sb.table.return_value.update.return_value.in_.assert_called_once_with('id', [ID_A, ID_B])

    def test_重複したidsは除かれ_先に出た順で1回だけ渡る(self):
        """ids に同じ ID が複数あっても、DB に渡すのは重複なし（順は保つ）。"""
        # 1. 重複を含めて送る。
        sb = _sb([_row(ID_A, True), _row(ID_B, True)])
        resp = _patch({'ids': [ID_A, ID_B, ID_A, ID_B, ID_A], 'is_published': True}, sb)
        assert resp.status_code == 200
        sb.table.return_value.update.return_value.in_.assert_called_once_with('id', [ID_A, ID_B])
        assert resp.json()['missing_ids'] == []

    def test_存在しないIDはmissing_idsに入り_見つかった分は更新される(self):
        """DB が返した行に無い ID が missing_ids に入る（入力の順）。"""
        # 1. 3 件中 B だけが見つからない。
        sb = _sb([_row(ID_A, True), _row(ID_C, True)])
        resp = _patch({'ids': [ID_A, ID_B, ID_C], 'is_published': True}, sb)
        assert resp.status_code == 200
        data = resp.json()
        assert [p['id'] for p in data['products']] == [ID_A, ID_C]
        assert data['missing_ids'] == [ID_B]

    def test_全部見つからなくても200で_productsは空でmissing_idsに全部入る(self):
        """404 にはならず、200 で返す。"""
        # 1. 更新結果が空。
        sb = _sb([])
        resp = _patch({'ids': [ID_A, ID_B], 'is_published': False}, sb)
        assert resp.status_code == 200
        assert resp.json() == {'products': [], 'missing_ids': [ID_A, ID_B]}

    def test_200件ちょうどは受け付ける(self):
        """上限の 200 件は 200 で通る（境界）。"""
        # 1. 200 件の UUID を作って送る。
        ids = [f'00000000-0000-4000-8000-{i:012d}' for i in range(200)]
        sb = _sb([_row(i, True) for i in ids])
        resp = _patch({'ids': ids, 'is_published': True}, sb)
        assert resp.status_code == 200
        assert len(resp.json()['products']) == 200


class TestBulkPublishValidation:
    """入力の検証（422）。DB には触れない。"""

    @pytest.mark.parametrize('body', [
        {'ids': [], 'is_published': True},
        {'ids': ['x'] * 0, 'is_published': False},
        {'is_published': True},
        {'ids': 'not-a-list', 'is_published': True},
        {'ids': None, 'is_published': True},
    ], ids=['0件', '0件_非公開', 'ids省略', 'idsが配列でない', 'idsがnull'])
    def test_idsが0件_省略_配列でないと422(self, body):
        """ids は 1 件以上の配列が必須。"""
        # 1. 不正な ids を送ると 422 で、DB を呼ばない。
        sb = _sb([])
        resp = _patch(body, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    def test_idsが201件だと422(self):
        """上限の 200 件を 1 件超えると 422（境界）。"""
        # 1. 201 件の UUID を送る。
        ids = [f'00000000-0000-4000-8000-{i:012d}' for i in range(201)]
        sb = _sb([])
        resp = _patch({'ids': ids, 'is_published': True}, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    def test_重複込みで201件でも_形の検証の段階では422になる(self):
        """重複を除く前の件数で上限を判定する（201 件の重複込みは 422）。"""
        # 1. 同じ ID を 201 回。
        sb = _sb([])
        resp = _patch({'ids': [ID_A] * 201, 'is_published': True}, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    @pytest.mark.parametrize('bad_id', ['abc', '123', '', 'p1', '11111111-1111-4111-8111-11111111111g', 123, None])
    def test_UUIDでないidが混ざると422(self, bad_id):
        """ids の各要素は UUID の形でなければならない。"""
        # 1. 1 件だけ不正な ID を混ぜる。
        sb = _sb([])
        resp = _patch({'ids': [ID_A, bad_id], 'is_published': True}, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    @pytest.mark.parametrize('value', ['true', 'false', 'yes', '1', 1, 0, None, [], {}], ids=lambda v: repr(v))
    def test_is_publishedが真偽値以外だと422(self, value):
        """is_published は厳密な真偽値のみ（文字列・数値・null は不可）。"""
        # 1. 真偽値以外を送る。
        sb = _sb([])
        resp = _patch({'ids': [ID_A], 'is_published': value}, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    def test_is_publishedを省略すると422(self):
        """is_published は必須。省略で勝手に公開・非公開にしない。"""
        # 1. 省略して送る。
        sb = _sb([])
        resp = _patch({'ids': [ID_A]}, sb)
        assert resp.status_code == 422
        sb.table.assert_not_called()

    def test_本文が空でも422(self):
        """本文なし（JSON でない）でも 422。"""
        # 1. 本文なしで呼ぶ。
        sb = _sb([])
        with patch('app.routes.products.admin_supabase', sb), as_admin():
            resp = TestClient(app, raise_server_exceptions=False).patch('/api/products/bulk-publish')
        assert resp.status_code == 422
        sb.table.assert_not_called()


class TestBulkPublishSecurity:
    """認証と失敗時の応答。"""

    def test_認証なしだと401でDBに触れない(self):
        """未ログインは 401。DB を呼ばない。"""
        # 1. 管理者の差し替えなしで呼ぶ。
        sb = _sb([_row(ID_A, True)])
        resp = _patch({'ids': [ID_A], 'is_published': True}, sb, admin=False)
        assert resp.status_code == 401
        sb.table.assert_not_called()

    def test_DB例外のとき500で_日本語の短い文言だけ返し内部の詳細は出さない(self):
        """DB の例外メッセージ・テーブル名・SQL などをレスポンスに含めない。"""
        # 1. DB が内部情報を含む例外を投げる。
        sb = MagicMock()
        secret = 'connection refused host=db.internal.example password=hunter2 relation "products"'
        sb.table.return_value.update.return_value.in_.return_value.execute.side_effect = RuntimeError(secret)
        resp = _patch({'ids': [ID_A], 'is_published': True}, sb)
        assert resp.status_code == 500
        text = resp.text
        assert '公開状態の一括変更に失敗しました' in resp.json()['detail']
        for leaked in ('hunter2', 'db.internal', 'connection refused', 'RuntimeError', 'Traceback', 'relation'):
            assert leaked not in text


class TestBulkPublishRouting:
    """既存の経路との衝突がないこと。"""

    def test_bulk_publishはproduct_idとして扱われない(self):
        """PATCH /products/bulk-publish が /{product_id}/stock などに食われず、専用の処理に届く。"""
        # 1. 専用の処理に届けば、ids の検証で 422（stock の検証ではない）か 200 になる。
        sb = _sb([_row(ID_A, True)])
        resp = _patch({'ids': [ID_A], 'is_published': True}, sb)
        assert resp.status_code == 200
        assert 'products' in resp.json()

    def test_PATCH_id_stockは従来どおり在庫を更新する(self):
        """PATCH /products/{id}/stock が従来どおり動く（衝突しない）。"""
        # 1. 在庫の更新。
        sb = MagicMock()
        sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [{'id': 'p1', 'stock': 7}]
        with patch('app.routes.products.admin_supabase', sb), as_admin():
            resp = TestClient(app, raise_server_exceptions=False).patch('/api/products/p1/stock', json={'stock': 7})
        assert resp.status_code == 200
        assert resp.json()['stock'] == 7

    def test_PUT_idは従来どおり更新される(self):
        """PUT /products/{id} が従来どおり動く（衝突しない）。"""
        # 1. 更新。
        sb = MagicMock()
        row = {'id': 'p1', 'name': '更新', 'is_published': True}
        sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [row]
        with patch('app.routes.products.admin_supabase', sb), as_admin():
            resp = TestClient(app, raise_server_exceptions=False).put('/api/products/p1', json={'name': '更新', 'price': 6000, 'is_published': True})
        assert resp.status_code == 200
        assert resp.json()['name'] == '更新'

    def test_bulk_publishへのPUTやGETは一括設定として動かない(self):
        """メソッドが違えば bulk-publish は一括設定にならない（PUT は商品 ID 'bulk-publish' の更新として扱われ、一括処理には届かない）。"""
        # 1. GET は商品 1 件の取得。一括の応答（missing_ids）にはならない。
        sb = MagicMock()
        sb.table.return_value.select.return_value.eq.return_value.single.return_value.execute.return_value.data = None
        with patch('app.routes.products.admin_supabase', sb):
            resp = TestClient(app, raise_server_exceptions=False).get('/api/products/bulk-publish')
        assert 'missing_ids' not in resp.text
