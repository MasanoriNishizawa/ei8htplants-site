"""会員機能のテストで共通に使う部品（Supabase Auth・DB のモックと、再認証のトークンの組み立て）。

本物の Supabase には接続しない。
- app.auth.supabase（トークンの検証 get_user）と app.auth.admin_supabase（is_admin_user・members の読み込み）を差し替える
- app.routes.members.admin_supabase（会員 API の DB 操作）は、各テストで別のモックに差し替える
"""
import base64
import json
import os
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator, Optional
from unittest.mock import MagicMock, patch

# 定数の内容: UID_A・UID_B: 会員 A・会員 B のユーザー ID（UUID の形）。
UID_A = 'aaaaaaaa-0000-4000-8000-00000000000a'
UID_B = 'bbbbbbbb-0000-4000-8000-00000000000b'
# 定数の内容: EMAIL_A・EMAIL_B: 会員 A・会員 B のメールアドレス（テスト用のダミー）。
EMAIL_A = 'member-a@example.com'
EMAIL_B = 'member-b@example.com'
# 定数の内容: CONFIRMED_AT: メール確認済みのユーザーの email_confirmed_at（supabase-py では datetime で入る）。
CONFIRMED_AT = datetime(2026, 1, 1, tzinfo=timezone.utc)
# 定数の内容: _DEFAULT: members の行の既定（有効な会員 1 行）を表す印。
_DEFAULT = object()


def auth_sb(user_id: Optional[str] = UID_A, email: Optional[str] = EMAIL_A, confirmed: bool = True,
            exc: Optional[Exception] = None) -> MagicMock:
    """app.auth.supabase の代わりに、get_user が指定のユーザーを返す（または例外を投げる）モックを作る。

    Args:
        user_id: ユーザー ID
        email: メールアドレス（None なら取れない）
        confirmed: True ならメール確認済み（email_confirmed_at に日時）、False なら未確認
        exc: get_user で投げる例外（無効なトークン・Auth の障害の再現）。指定したときはユーザーを返さない

    Returns:
        モック
    """
    # 1. 例外の指定があれば投げるようにし、無ければユーザーを返すようにする。
    sb = MagicMock()
    if exc is not None:
        sb.auth.get_user.side_effect = exc
    else:
        sb.auth.get_user.return_value.user = MagicMock(
            id=user_id, email=email, email_confirmed_at=CONFIRMED_AT if confirmed else None,
        )
    return sb


def auth_db(user_id: str = UID_A, is_admin: Any = False, member_rows: Any = _DEFAULT,
            member_exc: Optional[Exception] = None, admin_exc: Optional[Exception] = None) -> MagicMock:
    """app.auth.admin_supabase の代わりに、is_admin_user の結果と members の読み込み結果を返すモックを作る。

    Args:
        user_id: members の既定の行に入れるユーザー ID
        is_admin: rpc('is_admin_user') の戻り値（True・False のほか、想定外の値も入れられる）
        member_rows: members の検索結果の data（省略時は有効な会員 1 行）
        member_exc: members の検索で投げる例外（表が無い・DB 障害の再現）
        admin_exc: is_admin_user の呼び出しで投げる例外

    Returns:
        モック。rpc の呼び出しは db.rpc.call_args_list、members の検索の実行は db.members_exec で確かめられる
    """
    # 1. rpc は名前に関係なく is_admin の値（または例外）を返す。
    db = MagicMock()

    def rpc(_name, _params):
        """DB 関数の呼び出しのモック（execute().data に is_admin を入れる）。

        Args:
            _name: 関数名（使わない）
            _params: 引数（使わない）

        Returns:
            execute() を持つモック
        """
        # 変数の内容: call: execute() を持つモック。
        call = MagicMock()
        if admin_exc is not None:
            call.execute.side_effect = admin_exc
        else:
            call.execute.return_value.data = is_admin
        return call

    db.rpc.side_effect = rpc
    # 2. members の検索（table().select().eq().limit().execute()）の結果を決める。
    # 変数の内容: exe: members の検索の execute。
    exe = db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute
    if member_exc is not None:
        exe.side_effect = member_exc
    else:
        exe.return_value.data = [{'user_id': user_id, 'withdrawn_at': None}] if member_rows is _DEFAULT else member_rows
    db.members_exec = exe
    return db


@contextmanager
def member_auth(sb: MagicMock, db: MagicMock, allowed: str = '') -> Iterator[None]:
    """with の中だけ、Auth と DB のモックと ADMIN_ALLOWED_EMAILS を差し替える。

    Args:
        sb: auth_sb で作ったモック
        db: auth_db で作ったモック
        allowed: ADMIN_ALLOWED_EMAILS に入れる値（既定は空。誰も許可リストに一致しない）

    Yields:
        なし
    """
    # 1. 3 つをまとめて差し替える。
    with patch('app.auth.supabase', sb), patch('app.auth.admin_supabase', db), \
            patch.dict(os.environ, {'ADMIN_ALLOWED_EMAILS': allowed}):
        yield


def jwt_header(claims: dict) -> str:
    """claims を入れた 'Bearer <JWT>' の形のヘッダーを作る（署名はダミー。検証は get_user のモックが行う）。

    Args:
        claims: JWT の payload

    Returns:
        'Bearer xxx.yyy.sig'
    """
    # 1. header と payload を base64url（= を除く）にして '.' でつなぐ。
    def enc(d: dict) -> str:
        """辞書を JSON にして base64url にする。"""
        return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b'=').decode()
    return 'Bearer ' + enc({'alg': 'HS256', 'typ': 'JWT'}) + '.' + enc(claims) + '.sig'


def reauth_header(user_id: str = UID_A, seconds_ago: float = 10, method: str = 'password') -> str:
    """直近にパスワードでログインしたトークンのヘッダーを作る（退会の再認証用）。

    Args:
        user_id: sub に入れるユーザー ID
        seconds_ago: 何秒前にログインしたことにするか
        method: amr の method

    Returns:
        'Bearer <JWT>'
    """
    # 1. amr に {"method", "timestamp"} を入れる。
    return jwt_header({'sub': user_id, 'amr': [{'method': method, 'timestamp': int(time.time() - seconds_ago)}]})


def profile_row(user_id: str = UID_A, **fields) -> dict:
    """members の行（会員情報の列をすべて持つ）を作る。

    Args:
        user_id: ユーザー ID
        fields: 上書きする列

    Returns:
        行の辞書
    """
    # 1. 既定の値に上書きして返す。
    row = {
        'user_id': user_id, 'name': '会員 太郎', 'name_kana': 'カイイン タロウ', 'phone': '090-0000-0000',
        'postal_code': '100-0001', 'prefecture': '東京都', 'city': '千代田区', 'address_line1': '千代田1-1',
        'address_line2': None, 'created_at': '2026-12-01T00:00:00+00:00',
        'updated_at': '2026-12-20T05:36:37.409353+00:00', 'withdrawn_at': None,
    }
    row.update(fields)
    return row
