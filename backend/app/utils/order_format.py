"""注文の表示に使う共通の部品（注文番号・配送会社の追跡ページ）。

orders.py（メール・注文 API）と members.py（購入履歴）で同じ表記になるよう、ここにまとめている。
"""
import re

# 配送会社ごとの追跡ページの URL。{} があるものは追跡番号を入れた結果ページ、{} が無いものは番号を入力して探す検索ページ。
# None は追跡ページが無いもの。
# ヤマト運輸: 公式の「荷物お問い合わせシステム」は番号をフォームから送る形（POST）だけで、URL に番号を付けても結果は出ない。
#   以前の jizen.kuronekoyamato.co.jp の URL は 2026-12-23 時点で「ページが見つかりません」になるため、検索ページを案内する。
CARRIER_TRACKING_URL = {
    'ヤマト運輸': 'https://toi.kuronekoyamato.co.jp/cgi-bin/tneko',
    '佐川急便': 'https://k2k.sagawa-exp.co.jp/p/web/okurijosearch.do?okurijoNo={}',
    '日本郵便（ゆうパック）': 'https://trackings.post.japanpost.jp/services/srv/search/direct?searchNum={}&locale=ja',
    'その他': None,
}

# 追跡番号の区切りに使う文字（改行・カンマ・読点。全角も含む）
_TRACKING_SPLIT_RE = re.compile(r'[\r\n,，、]+')


def split_tracking_numbers(value: str | None) -> list[str]:
    """保存された追跡番号の文字列を、番号ごとのリストに分ける。

    Args:
        value: orders.tracking_number の値（改行区切りが基本。古いカンマ・読点区切りも読める）。None 可

    Returns:
        前後の空白を除いた番号のリスト（空の要素は捨てる。順番は保つ）
    """
    # 1. 空なら空のリスト
    if not value or not isinstance(value, str):
        return []
    # 2. 区切り文字で分け、空白を除いて空を捨てる
    return [part.strip() for part in _TRACKING_SPLIT_RE.split(value) if part.strip()]


def tracking_url_for(carrier: str | None, number: str) -> str | None:
    """配送会社と番号から、追跡ページの URL を返す。

    Args:
        carrier: 配送会社の名前（None 可）
        number: 追跡番号

    Returns:
        {} のある配送会社は番号入りの URL、無いもの（ヤマト運輸）は検索ページの URL、ページが無ければ None
    """
    # 1. ひな形を引き、{} があれば番号を差し込む
    template = CARRIER_TRACKING_URL.get(carrier) if isinstance(carrier, str) else None
    if not template:
        return None
    return template.format(number) if '{}' in template else template


def order_no(order_id: str) -> str:
    """注文 ID（UUID）から、メールや画面に出す短い注文番号を作る。

    Args:
        order_id: 注文の UUID

    Returns:
        UUID の最初の区切りを大文字にしたもの（例 '1A2B3C4D'）
    """
    # 1. UUID を '-' で区切った最初の部分を大文字にして注文番号にする。
    return order_id.split('-')[0].upper()
