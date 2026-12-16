"""管理画面の共通 API（管理者のみ）。

GET /api/admin/me: 今のログインが管理者かどうかを管理画面が確かめるための API。
会員（購入者）も同じ Supabase Auth にログインできるため、ログインできただけでは管理画面に入れてはいけない。
管理画面はログイン直後や画面を開いたときにこの API を呼び、200 なら管理者、403 なら管理者ではない、
401 ならログインが無効、503 なら認証基盤・DB の障害で確かめられなかった（再試行してもらう）、と判断する。
"""
from fastapi import APIRouter, Depends

from ..auth import AuthUser, require_admin

# 変数の内容: router: この API 群のルーター。router_registry.py から '/api' 付きで登録する。
router = APIRouter(prefix='/admin', tags=['admin'])


@router.get('/me')
def get_admin_me(_: AuthUser = Depends(require_admin)) -> dict:
    """今のログインが管理者であることを返す（管理者でなければ require_admin が 401 / 403 / 503 を返す）。

    メールアドレスなどの個人情報は返さない（管理画面は 200 かどうかだけを見ればよい）。

    Args:
        _: require_admin が返す管理者のユーザー情報（この関数では使わない）

    Returns:
        {'ok': True}
    """
    # 1. require_admin を通った時点で管理者なので、固定の応答を返す。
    return {'ok': True}
