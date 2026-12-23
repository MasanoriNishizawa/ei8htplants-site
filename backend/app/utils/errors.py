"""例外まわりの共通の部品（ログに出す例外の要約・{code, message} 形式の HTTP エラー）。"""
from typing import Any

from fastapi import HTTPException


def error_summary(e: BaseException) -> str:
    """例外を「型名（コード）」の短い文字列にする。

    メール送信や DB の例外の文字列には、メールアドレス・氏名などの個人情報が入ることがあるため、
    個人情報を扱う処理のログには例外の文字列ではなくこれを出す。

    Args:
        e: 例外

    Returns:
        例 'APIError(code=23505)'・'ConnectionError'
    """
    # 1. 個人情報を含む例外本文を避けるため、識別コードと例外クラス名だけを取り出す。
    # 変数の内容: code: 例外に設定されたエラーコードまたはHTTPステータス、name: 例外クラスの名前。
    code: Any = getattr(e, 'code', None) or getattr(e, 'status_code', None)
    name = type(e).__name__
    return f'{name}(code={code})' if code else name


def coded_error(status: int, code: str, message: str) -> HTTPException:
    """4xx・5xx を、フロントが見分けられる {code, message} の形の detail で作る（会員 API・会場の付与 API で共用する）。

    Args:
        status: HTTP ステータス（403・409・503 など）
        code: 機械が読む識別子（'email_not_confirmed' など）
        message: 利用者・管理者に見せる日本語の文言（メール・トークン・名前などの値は入れない）

    Returns:
        detail が {'code': code, 'message': message} の HTTPException（投げるのは呼び出し側）
    """
    # 1. 決まった形の detail で例外を作って返す（投げるのは呼び出し側）。
    return HTTPException(status_code=status, detail={'code': code, 'message': message})
