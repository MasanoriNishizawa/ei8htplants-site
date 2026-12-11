"""管理者のログイン（Supabase Auth のアクセストークン）を確かめる FastAPI の依存関数。"""
import os
from typing import Optional

from fastapi import Header, HTTPException

from .db import supabase

# Authorization ヘッダーの先頭に付く文字列
_BEARER_PREFIX = 'Bearer '


def _is_admin_email_allowed(email: Optional[str]) -> bool:
    """管理者として許可するメールアドレスか確かめる。

    環境変数 ADMIN_ALLOWED_EMAILS（カンマ区切り・大文字小文字を区別しない）が設定されているときだけ
    一覧に含まれるか見る。完全に未設定・空文字のときは制限なしで True（従来どおり）。
    値に空白以外の文字があるのに有効な項目が 0 件（',' や ', ,' など）のときは、設定ミスとみなして全員拒否（False）。

    Args:
        email: トークンのユーザーのメールアドレス（無い場合は None）

    Returns:
        許可されていれば True
    """
    # 0. 設定の生の値を取り出す。空白以外の文字があれば「設定されている」とみなす。
    # 変数の内容: raw: 環境変数 ADMIN_ALLOWED_EMAILS の生の文字列（未設定なら空文字）。
    raw = os.getenv('ADMIN_ALLOWED_EMAILS', '')
    # 1. 許可リストを作る（前後の空白と空の要素は捨て、小文字にそろえる）。
    # 変数の内容: allowed: 許可するメールアドレスを小文字にそろえた集合。
    allowed = {item.strip().lower() for item in raw.split(',') if item.strip()}
    # 2. 完全に未設定（空白だけを含む）なら制限なし。値があるのに有効項目が 0 件なら全員拒否。
    if not allowed:
        return not raw.strip()
    # 3. メールが取れない・一覧に無ければ不許可。
    return isinstance(email, str) and email.strip().lower() in allowed


def _verify_bearer(authorization: str) -> None:
    """'Bearer <トークン>' の形のヘッダーを Supabase で確かめる。

    Args:
        authorization: Authorization ヘッダーの値

    Raises:
        HTTPException(401): 形が違う・トークンが無効・Supabase の呼び出しに失敗した場合
        HTTPException(403): ADMIN_ALLOWED_EMAILS が設定されていて、ユーザーのメールが一覧に無い場合

    Returns:
        なし。
    """
    # 1. 形を確かめる
    if not authorization.startswith(_BEARER_PREFIX):
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 変数の内容: token: 認証に使うトークン。
    token = authorization.removeprefix(_BEARER_PREFIX)
    # 2. Supabase でトークンを確かめる。SDK が投げる例外も 401 にそろえる
    try:
        # 変数の内容: result: Supabase Auth が返す検証済みユーザー情報。
        result = supabase.auth.get_user(token)
    except Exception:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 3. ユーザーが取れなければ無効
    if not result or not getattr(result, 'user', None):
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 4. 許可リスト（ADMIN_ALLOWED_EMAILS）が設定されているときは、メールが一覧にあるか確かめる
    if not _is_admin_email_allowed(getattr(result.user, 'email', None)):
        raise HTTPException(status_code=403, detail='Forbidden')


def require_auth(authorization: Optional[str] = Header(None)) -> None:
    """管理者のログインを必須にする依存関数。ログインしていなければ 401 を返す。

    Args:
        authorization: Authorization リクエストヘッダーの値（'Bearer <トークン>'）

    Raises:
        HTTPException(401): ヘッダーが無い・形が違う・トークンが無効な場合
        HTTPException(403): 許可リスト（ADMIN_ALLOWED_EMAILS）に無いメールの場合

    Returns:
        なし。
    """
    # 1. Authorization ヘッダーが無い場合は、認証必須の API として 401 を返す。
    if not authorization:
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 2. ヘッダーがある場合は共通検証へ渡し、無効なトークンも 401 にする。
    _verify_bearer(authorization)


def optional_auth(authorization: Optional[str] = Header(None)) -> bool:
    """ログインは任意で、管理者としてログインしているかどうかを返す依存関数。

    公開と管理画面で同じ API を使い、管理者にだけ非公開のデータも返すときに使う。
    Authorization ヘッダーが無ければ未ログイン（False）。ヘッダーがあるのにトークンが
    無効なときは、期限切れに気づけるよう 401 を返す。

    Args:
        authorization: Authorization リクエストヘッダーの値

    Returns:
        有効なトークンがあれば True、ヘッダーが無ければ False

    Raises:
        HTTPException(401): ヘッダーはあるがトークンが無効な場合
        HTTPException(403): 許可リスト（ADMIN_ALLOWED_EMAILS）に無いメールの場合
    """
    # 1. ヘッダーが無ければ未ログインとして False を返す。
    if not authorization:
        return False
    # 2. ヘッダーがある場合だけ検証し、成功したときに True を返す。
    _verify_bearer(authorization)
    return True
