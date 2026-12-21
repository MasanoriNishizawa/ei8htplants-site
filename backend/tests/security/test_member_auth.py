"""会員用に auth.py へ追加した関数の単体テスト（段階 2-1）。

対象: _single_row_or_none・is_withdrawn_row・admin_users_contains・_is_admin_user_strict・
is_admin_account_for_deletion・order_member_or_none。既存の require_admin の判定が変わっていないことも確かめる。
Supabase はモック。本番には接続しない。
"""
import os
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app import auth
from tests.members._fakes import EMAIL_A, UID_A, UID_B, auth_db, auth_sb, member_auth


def _user(user_id=UID_A, email=EMAIL_A, confirmed=True):
    """検証済みのユーザー情報（AuthUser の形）を作る。"""
    return {'id': user_id, 'email': email, 'email_confirmed': confirmed}


class TestSingleRowOrNone:
    """_single_row_or_none（主キーで 1 件引いた応答の厳しい確認）。"""

    def test_空のリストだけがNoneで正しい1行はその行(self):
        """空のリストは None、ID が一致し必要な列がそろった 1 行はその行を返すこと（必要な列の値は None でもよい）。"""
        assert auth._single_row_or_none([], UID_A, ('withdrawn_at',)) is None
        row = {'user_id': UID_A, 'withdrawn_at': None}
        assert auth._single_row_or_none([row], UID_A, ('withdrawn_at',)) is row

    @pytest.mark.parametrize('rows', [
        None, {}, 'x', [{}], [None], ['x'], [{'user_id': UID_B, 'withdrawn_at': None}],
        [{'user_id': UID_A, 'withdrawn_at': None}] * 2, [{'user_id': UID_A}],
    ])
    def test_異常な応答は例外(self, rows):
        """リストでない・辞書でない・ID が違う・2 行・必要な列が無い応答は ValueError になること。"""
        with pytest.raises(ValueError):
            auth._single_row_or_none(rows, UID_A, ('withdrawn_at',))


class TestIsWithdrawnRow:
    """is_withdrawn_row（withdrawn_at の値の厳しい判定）。"""

    def test_Noneは有効_日時の文字列は退会済み(self):
        """withdrawn_at が None なら False、空でない文字列なら True になること。"""
        assert auth.is_withdrawn_row({'withdrawn_at': None}) is False
        assert auth.is_withdrawn_row({'withdrawn_at': '2026-12-20T00:00:00+00:00'}) is True

    @pytest.mark.parametrize('value', ['', '   ', False, 0, 1, [], {}])
    def test_想定外の値は例外(self, value):
        """空文字・空白・False・数値・リストなどは、有効とも退会済みとも決めず ValueError になること。"""
        with pytest.raises(ValueError):
            auth.is_withdrawn_row({'withdrawn_at': value})


def _rpc_db(data=None, exc=None):
    """rpc('is_admin_user').execute().data を決めたモックを作る。"""
    db = MagicMock()
    if exc is not None:
        db.rpc.return_value.execute.side_effect = exc
    else:
        db.rpc.return_value.execute.return_value.data = data
    return db


class TestAdminUsersContains:
    """admin_users_contains と _is_admin_user_strict。"""

    @pytest.mark.parametrize('data', [True, False])
    def test_真偽値だけを採用する(self, data):
        """is_admin_user が True・False ならその値を返し、本人の ID で呼ぶこと。"""
        db = _rpc_db(data)
        with patch.object(auth, 'admin_supabase', db):
            assert auth.admin_users_contains(UID_A) is data
        db.rpc.assert_called_once_with('is_admin_user', {'p_user_id': UID_A})

    @pytest.mark.parametrize('data', [None, [], [True], [{}], 'true', 1, 0, {'is_admin_user': True}])
    def test_真偽値以外は判定失敗(self, data):
        """応答が厳密な True・False でなければ AuthUnavailableError（判定失敗）になること。"""
        with patch.object(auth, 'admin_supabase', _rpc_db(data)), pytest.raises(auth.AuthUnavailableError):
            auth.admin_users_contains(UID_A)

    def test_呼び出しの例外は判定失敗(self):
        """呼び出しが例外なら AuthUnavailableError になること。"""
        with patch.object(auth, 'admin_supabase', _rpc_db(exc=RuntimeError('down'))), \
                pytest.raises(auth.AuthUnavailableError):
            auth.admin_users_contains(UID_A)

    def test_strictは判定失敗を503にする(self):
        """_is_admin_user_strict は判定失敗を 503 にし、管理者でないとして通さないこと。"""
        with patch.object(auth, 'admin_supabase', _rpc_db([])), patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': ''}), \
                pytest.raises(HTTPException) as e:
            auth._is_admin_user_strict(_user())
        assert e.value.status_code == 503

    def test_strictは許可リストを先に見てDBを呼ばない(self):
        """メール確認済みで ADMIN_ALLOWED_EMAILS にあれば True で、is_admin_user を呼ばないこと。"""
        db = _rpc_db(False)
        with patch.object(auth, 'admin_supabase', db), patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': EMAIL_A}):
            assert auth._is_admin_user_strict(_user()) is True
        db.rpc.assert_not_called()

    def test_strictはユーザーIDが無ければFalse(self):
        """ユーザー ID が無ければ DB を呼ばずに False（呼び出し側で 401 にする）こと。"""
        db = _rpc_db(True)
        with patch.object(auth, 'admin_supabase', db), patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': ''}):
            assert auth._is_admin_user_strict(_user(user_id=None)) is False
        db.rpc.assert_not_called()

    def test_require_adminの判定は従来の表の検索のまま(self):
        """require_admin（_is_admin_user）は is_admin_user を使わず admin_users の表を引き、想定外の形は「登録なし」のまま
        （会員用の厳しい判定に変わっていない）こと。"""
        db = MagicMock()
        db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value.data = None
        with patch.object(auth, 'admin_supabase', db), patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': ''}):
            assert auth._is_admin_user(_user()) is False
        db.rpc.assert_not_called()
        assert db.table.call_args.args == ('admin_users',)


class TestIsAdminAccountForDeletion:
    """is_admin_account_for_deletion（Auth のユーザー削除の直前の確認）。"""

    @pytest.mark.parametrize('email', [None, '', '  ', 3])
    def test_メールが取れなければ判定失敗(self, email):
        """メールが空でない文字列でなければ、DB を呼ばずに AuthUnavailableError（消さない）になること。"""
        db = _rpc_db(False)
        with patch.object(auth, 'admin_supabase', db), pytest.raises(auth.AuthUnavailableError):
            auth.is_admin_account_for_deletion(UID_A, email)
        db.rpc.assert_not_called()

    def test_許可リストのメールはメール確認の有無を問わず管理者(self):
        """ADMIN_ALLOWED_EMAILS にあるメールなら（確認の条件なしで）True で、DB を呼ばないこと。"""
        db = _rpc_db(False)
        with patch.object(auth, 'admin_supabase', db), patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': 'A@x.com'}):
            assert auth.is_admin_account_for_deletion(UID_A, ' a@X.com ') is True
        db.rpc.assert_not_called()

    def test_許可リストに無ければadmin_usersで判定する(self):
        """許可リストに無ければ is_admin_user の結果を返し、判定失敗はそのまま例外にすること。"""
        with patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': ''}):
            with patch.object(auth, 'admin_supabase', _rpc_db(True)):
                assert auth.is_admin_account_for_deletion(UID_A, EMAIL_A) is True
            with patch.object(auth, 'admin_supabase', _rpc_db(False)):
                assert auth.is_admin_account_for_deletion(UID_A, EMAIL_A) is False
            with patch.object(auth, 'admin_supabase', _rpc_db(None)), pytest.raises(auth.AuthUnavailableError):
                auth.is_admin_account_for_deletion(UID_A, EMAIL_A)


class TestOrderMemberOrNone:
    """order_member_or_none（注文の作成用の任意の会員認証。例外を出さない）。"""

    def test_有効な会員ならユーザーID(self):
        """確認済み・管理者でない・有効な members の行があればユーザー ID を返すこと。"""
        with member_auth(auth_sb(), auth_db()):
            assert auth.order_member_or_none('Bearer t') == UID_A

    def test_ヘッダーが無ければAuthを呼ばずNone(self):
        """ヘッダーが None・空なら Supabase を呼ばずに None を返すこと。"""
        asb = auth_sb()
        with member_auth(asb, auth_db()):
            assert auth.order_member_or_none(None) is None
            assert auth.order_member_or_none('') is None
        asb.auth.get_user.assert_not_called()

    def test_想定外の例外もNone(self):
        """内部で想定外の例外が起きても、例外を出さずに None を返すこと。"""
        with patch.object(auth, '_verify_bearer', side_effect=KeyError('x')):
            assert auth.order_member_or_none('Bearer t') is None
        with patch.object(auth, '_verify_bearer', return_value=_user()), \
                patch.object(auth, '_is_admin_user_strict', return_value=False), \
                patch.object(auth, 'is_withdrawn_row', side_effect=TypeError('x')), \
                patch.object(auth, 'fetch_member_row', return_value={'user_id': UID_A, 'withdrawn_at': None}):
            assert auth.order_member_or_none('Bearer t') is None
