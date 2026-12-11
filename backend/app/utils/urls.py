"""管理者が入力する URL の形を確かめる共通部品。

`javascript:`・`data:` などの危険な形が公開ページのリンクや画像に入らないよう、
http:// または https:// で始まるものだけを受け付ける（site_assets の検証と同じ流儀）。
"""
import re
import unicodedata
from typing import Optional
from urllib.parse import urlsplit

# 変数の内容: _URL_FORBIDDEN_CHARS: URL の中に入っていたら拒否する文字のパターン。
#   空白・制御文字（U+0000〜U+0020 と U+007F）とバックスラッシュ。ブラウザが別の URL に読み替えるのを防ぐ。
_URL_FORBIDDEN_CHARS = re.compile(r'[\x00-\x20\x7f\\]')


def _has_forbidden_char(v: str) -> bool:
    """文字列に、拒否する文字（ASCII の空白・制御文字・バックスラッシュ、Unicode の空白・制御文字）があるか調べる。

    Args:
        v: 調べる文字列

    Returns:
        1 文字でも該当すれば True
    """
    # 1. ASCII の禁止文字を正規表現で調べる。
    if _URL_FORBIDDEN_CHARS.search(v):
        return True
    # 2. Unicode の空白（isspace・カテゴリ Zs）と制御文字（カテゴリ Cc）を 1 文字ずつ調べる。
    return any(ch.isspace() or unicodedata.category(ch) in ('Cc', 'Zs') for ch in v)


def _is_valid_absolute_http_url(v: str) -> bool:
    """絶対 URL を urllib.parse で解析し、scheme が http/https で hostname があるか確かめる。

    Args:
        v: 前後の空白を除いた URL

    Returns:
        http/https で、ホスト名が空でなければ True
    """
    # 1. 解析に失敗（不正なポートや IPv6 表記など）したら不正。
    try:
        # 変数の内容: parts: URL を分解した結果（scheme・hostname など）。
        parts = urlsplit(v)
        host = parts.hostname
        # port の取り出しで不正なポート番号を検出する。
        parts.port
    except ValueError:
        return False
    # 2. scheme が http/https（urlsplit は小文字にそろえる）で、ホスト名が空でなければ有効。
    return parts.scheme in ('http', 'https') and bool(host)


def normalize_url(v: object, allow_relative: bool = False) -> Optional[str]:
    """URL の形を確かめ、前後の空白を除いた文字列を返す。空は None にする。

    Args:
        v: 送られてきた値（None・文字列）
        allow_relative: True なら '/' で始まるサイト内のパス（'//' 始まりは除く）も受け付ける

    Returns:
        確認を通った URL。None・空文字・空白だけのときは None

    Raises:
        ValueError: 文字列でない・禁止文字を含む・許可する形でないとき（FastAPI が 422 にする）
    """
    # 1. None と空文字は「未設定」として None を返す。
    if v is None:
        return None
    if not isinstance(v, str):
        raise ValueError('URL は文字列で指定してください')
    # 2. 前後の空白を取り除く。取り除いて空なら未設定。
    v = v.strip()
    if v == '':
        return None
    # 3. 途中の空白・制御文字（Unicode のものを含む）・バックスラッシュは拒否する。
    if _has_forbidden_char(v):
        raise ValueError('URL に空白・制御文字・バックスラッシュは使えません')
    # 4. http:// または https:// で始まるもの（大文字小文字は区別しない）は、解析してホスト名があれば受け付ける。
    lowered = v.lower()
    if lowered.startswith('https://') or lowered.startswith('http://'):
        if _is_valid_absolute_http_url(v):
            return v
        raise ValueError('URL にホスト名がありません')
    # 5. 許可されている場合だけ、サイト内のパスを受け付ける。
    if allow_relative and v.startswith('/') and not v.startswith('//'):
        return v
    # 6. それ以外（javascript:・data:・//〜 など）は拒否する。
    if allow_relative:
        raise ValueError("URL は 'http://'・'https://' で始まるか、'/' で始まるサイト内のパスにしてください")
    raise ValueError("URL は 'http://' または 'https://' で始まるものにしてください")
