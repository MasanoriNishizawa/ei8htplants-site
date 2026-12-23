"""発送のお知らせメール（_send_shipping_notification）の本文のテスト。

配送会社ごとに、お問い合わせ番号と追跡ページの案内が正しく載るかを確かめる。
- ヤマト運輸: URL で番号を渡せないため、検索ページの URL と「番号を入力して検索」の案内を載せる
- 佐川急便・日本郵便: 番号を入れた追跡 URL を載せる
- 番号が無いとき: 追跡ページの行を載せない
メールは送らず、send_mail を差し替えて本文だけを確かめる（外部には接続しない）。
"""
from unittest.mock import patch

import pytest

from app.routes import orders
from app.utils.order_format import CARRIER_TRACKING_URL

# ヤマト運輸の公式の荷物お問い合わせ（番号の検索）ページ
YAMATO_SEARCH_URL = 'https://toi.kuronekoyamato.co.jp/cgi-bin/tneko'


def _order(**extra) -> dict:
    """発送済みの注文の行（テスト用の最小の項目）を作る。

    Args:
        **extra: 上書き・追加する項目（carrier・tracking_number・delivery_method など）

    Returns:
        注文の行の dict
    """
    # 1. 本文に使う項目をそろえ、指定された項目で上書きする
    base = {
        'id': '1a2b3c4d-0000-0000-0000-000000000000',
        'customer_name': '山田 花子',
        'customer_email': 'buyer@example.com',
        'postal_code': '1500001',
        'prefecture': '東京都',
        'city': '渋谷区',
        'address_line1': '神宮前1-1-1',
        'address_line2': None,
        'total': 3300,
        'delivery_method': 'standard',
        'carrier': None,
        'tracking_number': None,
    }
    base.update(extra)
    return base


def _sent_text(order: dict) -> str:
    """発送のお知らせを組み立てさせ、送ろうとした本文を返す。

    Args:
        order: 注文の行

    Returns:
        send_mail に渡された本文（text）
    """
    # 1. 送信キーがある状態にし、send_mail を差し替えて呼ぶ
    with patch.object(orders, 'RESEND_API_KEY', 'test-key'), patch.object(orders, 'send_mail') as send:
        orders._send_shipping_notification(order)
    # 2. 1 回だけ送ろうとしたことを確かめ、本文を返す
    assert send.call_count == 1
    payload = send.call_args.args[1]
    assert payload['to'] == ['buyer@example.com']
    assert payload['subject'] == '発送のお知らせ（注文番号: 1A2B3C4D）| ei8ht plants'
    return payload['text']


def test_ヤマト運輸は検索ページのURLと番号の入力の案内を載せる():
    """ヤマト運輸では、お問い合わせ番号・検索ページの URL・入力の案内が載り、番号入りの追跡 URL は載らない。"""
    text = _sent_text(_order(carrier='ヤマト運輸', tracking_number='1234-5678-9012'))
    assert '配送会社: ヤマト運輸' in text
    assert 'お問い合わせ番号: 1234-5678-9012' in text
    assert f'お問い合わせ番号検索ページ: {YAMATO_SEARCH_URL}' in text
    assert '上のページで、お問い合わせ番号を入力して検索してください' in text
    assert '追跡URL' not in text
    # 以前の使えなくなった URL が残っていない
    assert 'jizen.kuronekoyamato.co.jp' not in text


def test_ヤマト運輸の追跡ページは公式の検索ページになっている():
    """設定の URL が公式の検索ページで、番号を差し込む {} を含まない。"""
    assert CARRIER_TRACKING_URL['ヤマト運輸'] == YAMATO_SEARCH_URL
    assert '{}' not in CARRIER_TRACKING_URL['ヤマト運輸']


@pytest.mark.parametrize('carrier', ['佐川急便', '日本郵便（ゆうパック）'])
def test_番号を渡せる配送会社は番号入りの追跡URLを載せる(carrier):
    """佐川急便・日本郵便では、番号を入れた追跡 URL を載せ、検索ページの案内は載せない。"""
    text = _sent_text(_order(carrier=carrier, tracking_number='9999'))
    assert f'追跡URL: {CARRIER_TRACKING_URL[carrier].format("9999")}' in text
    assert 'お問い合わせ番号検索ページ' not in text


def test_番号が無いときは追跡ページの行を載せない():
    """配送会社だけでお問い合わせ番号が無いときは、番号・URL の行を載せない。"""
    text = _sent_text(_order(carrier='ヤマト運輸', tracking_number=None))
    assert '配送会社: ヤマト運輸' in text
    assert 'お問い合わせ番号' not in text
    assert 'toi.kuronekoyamato.co.jp' not in text


# ============================================================
# 複数口（荷物ごとに別の番号）
# ============================================================

def test_ヤマト運輸の複数口は番号を並べ検索ページは1回だけ載せる():
    """ヤマト運輸で 2 件のとき、個口の数と連番で並べ、検索ページの URL と案内は 1 回だけ載る。"""
    text = _sent_text(_order(carrier='ヤマト運輸', tracking_number='1111\n2222'))
    assert 'お問い合わせ番号（2 個口）:' in text
    assert '    1. 1111' in text and '    2. 2222' in text
    assert text.count(YAMATO_SEARCH_URL) == 1
    assert '複数の番号をまとめて検索できます' in text
    assert '追跡URL' not in text


def test_佐川急便の複数口は番号ごとに追跡URLを載せる():
    """佐川急便で 2 件のとき、番号ごとの追跡 URL が並ぶ。"""
    text = _sent_text(_order(carrier='佐川急便', tracking_number='1111\n2222'))
    assert 'お問い合わせ番号（2 個口）:' in text
    assert CARRIER_TRACKING_URL['佐川急便'].format('1111') in text
    assert CARRIER_TRACKING_URL['佐川急便'].format('2222') in text
    assert 'お問い合わせ番号検索ページ' not in text


def test_カンマで保存された古い値も複数口として読む():
    """カンマ・読点区切りで保存された古い値も、複数口として並べる。"""
    text = _sent_text(_order(carrier='ヤマト運輸', tracking_number='1111, 2222、3333'))
    assert 'お問い合わせ番号（3 個口）:' in text
    assert '    3. 3333' in text


def test_空の要素は捨てて1件ならこれまでの書き方():
    """空の要素を除いて 1 件になれば、従来の「お問い合わせ番号: X」の書き方になる。"""
    text = _sent_text(_order(carrier='ヤマト運輸', tracking_number='\n 1111 \n,\n'))
    assert 'お問い合わせ番号: 1111' in text
    assert '個口' not in text
