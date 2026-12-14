"""送料（都道府県ごとの固定額）の API。

送料は DB の shipping_rates 表（031）で管理画面から変更できる。表がまだ無い（移行前）か空のときだけ、
このファイルの RATES（既定値）を使う。それ以外の読み込み障害は ShippingRatesUnavailable として呼び出し側に伝え、既定額で決済しない。注文の作成（routes/orders.py）も get_shipping_rates() で送料を引く。
"""
import hashlib
import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from ..auth import require_auth
from ..db import admin_supabase

# 変数の内容: logger: このモジュールのログ出力先。
logger = logging.getLogger(__name__)

# 変数の内容: router: この API 群のルーター。
# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/shipping', tags=['shipping'])

# 送料の上限（円）。031 の CHECK 制約と同じ値
MAX_FEE = 100000

# 都道府県別送料（円）。実際の送料に合わせて変更してください
RATES: dict[str, int] = {
    '北海道': 1600,
    '青森県': 1200, '岩手県': 1200, '宮城県': 1200, '秋田県': 1200, '山形県': 1200, '福島県': 1200,
    '茨城県': 1000, '栃木県': 1000, '群馬県': 1000, '埼玉県': 1000, '千葉県': 1000,
    '東京都': 1000, '神奈川県': 1000, '山梨県': 1000, '長野県': 1000, '新潟県': 1000,
    '富山県': 1100, '石川県': 1100, '福井県': 1100, '静岡県': 1100,
    '愛知県': 1100, '三重県': 1100, '岐阜県': 1100,
    '大阪府': 1200, '京都府': 1200, '兵庫県': 1200, '奈良県': 1200, '和歌山県': 1200, '滋賀県': 1200,
    '鳥取県': 1300, '島根県': 1300, '岡山県': 1300, '広島県': 1300, '山口県': 1300,
    '香川県': 1300, '徳島県': 1300, '愛媛県': 1300, '高知県': 1300,
    '福岡県': 1400, '佐賀県': 1400, '長崎県': 1400, '熊本県': 1400,
    '大分県': 1400, '宮崎県': 1400, '鹿児島県': 1400,
    '沖縄県': 1800,
}

# 都道府県名の一覧（RATES の並び順＝北から順）
PREFECTURES = list(RATES.keys())


def _is_valid_fee(fee: object) -> bool:
    """送料の値が 0 以上 MAX_FEE 以下の整数（bool 以外）かを返す。

    Args:
        fee: 検査する値

    Returns:
        正しければ True
    """
    # 1. bool は int のサブクラスなので先に除外し、範囲を確かめる。
    return isinstance(fee, int) and not isinstance(fee, bool) and 0 <= fee <= MAX_FEE


# 変数の内容: _TABLE_MISSING_CODES: 「表が存在しない」ことを示すエラーコード（PostgREST の PGRST205、PostgreSQL の 42P01）。
_TABLE_MISSING_CODES = {'PGRST205', '42P01'}

# 変数の内容: NO_STORE: 送料の応答に付けるキャッシュ禁止のヘッダー（古い送料を表示・使用させない）。
NO_STORE = {'Cache-Control': 'no-store'}

# 変数の内容: PUBLIC_UNAVAILABLE_MESSAGE: 公開 API・注文 API が送料を確認できないときの 503 の文言。
PUBLIC_UNAVAILABLE_MESSAGE = '送料を確認できませんでした。時間をおいて、もう一度お試しください。'

# 変数の内容: ADMIN_UNAVAILABLE_MESSAGE: 管理用 API が送料を読み込めないときの 503 の文言。
ADMIN_UNAVAILABLE_MESSAGE = '送料を読み込めませんでした。時間をおいて、もう一度お試しください。'

# 変数の内容: VERSION_CONFLICT_MESSAGE: 保存時に送料表の版が合わないときの 409 の文言。
VERSION_CONFLICT_MESSAGE = '他の画面で送料が変更されています。再読み込みしてから、もう一度変更してください。'


class ShippingRatesUnavailable(Exception):
    """送料表を確認できない（読み込みの例外・欠け・不正値・重複など）ことを表す。決済を始めてはいけない状態。"""


def _error_code(e: BaseException) -> Optional[str]:
    """例外から PostgREST / PostgreSQL のエラーコードを取り出す（メッセージの文言には頼らない）。

    Args:
        e: 読み込み中に起きた例外

    Returns:
        エラーコードの文字列。取り出せなければ None
    """
    # 1. supabase-py の APIError は code 属性を持つ。無ければ args[0] の辞書の code を見る
    code = getattr(e, 'code', None)
    if code is None and e.args and isinstance(e.args[0], dict):
        code = e.args[0].get('code')
    return code if isinstance(code, str) else None


def rates_version(rates: dict[str, int]) -> str:
    """送料表の版（変更の検出用）を返す。北から順の「都道府県:金額」を改行でつないだ sha256 の先頭 16 文字。

    Args:
        rates: {都道府県名: 送料}（47 件）

    Returns:
        16 文字の 16 進文字列
    """
    # 1. RATES の並び（北から順）で「都道府県:金額」を作り、ハッシュを取る
    text = '\n'.join(f'{pref}:{rates[pref]}' for pref in RATES)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


def get_shipping_rates() -> dict[str, int]:
    """都道府県別の送料表を返す。

    - 表が存在しない（移行前）・表が空（0 行）のときだけ、既定値 RATES を返す。
    - DB に 47 都道府県すべての正しい整数の fee が過不足なく揃っていれば、DB の値を返す（北から順）。
    - それ以外（読み込みの例外・欠け・不正値・重複・未対応の名前）は障害として ShippingRatesUnavailable を投げる。
      ログには障害の種類（例外クラス名・エラーコード）だけを残す。

    Returns:
        {都道府県名: 送料（円）}（47 件）

    Raises:
        ShippingRatesUnavailable: 送料表を確認できないとき
    """
    # 1. DB から全行を読む。表が無いことがコードで分かるときだけ既定値。その他の例外は障害
    try:
        rows = admin_supabase.table('shipping_rates').select('prefecture,fee').execute().data
    except Exception as e:
        # 変数の内容: code: 例外から取り出したエラーコード（無ければ None）
        code = _error_code(e)
        if code in _TABLE_MISSING_CODES:
            logger.warning('shipping_rates table is missing (%s); using defaults', code)
            return dict(RATES)
        logger.error('shipping_rates read failed: %s code=%s', type(e).__name__, code)
        raise ShippingRatesUnavailable() from e
    # 2. 結果はリストでなければ障害（None・空の辞書・空文字などを 0 件扱いにしない）。空のリスト [] のときだけ既定値
    if not isinstance(rows, list):
        logger.error('shipping_rates returned unexpected data type: %s', type(rows).__name__)
        raise ShippingRatesUnavailable()
    if len(rows) == 0:
        return dict(RATES)
    # 3. 行の形・重複・名前・値を検査する。1 つでも不正なら障害
    # 変数の内容: db_rates: DB から読んだ {都道府県名: 送料}、names: 読んだ行の都道府県名の並び（重複の検出用）。
    try:
        names = [r['prefecture'] for r in rows]
        db_rates = {r['prefecture']: r['fee'] for r in rows}
    except Exception as e:
        logger.error('shipping_rates rows are malformed: %s', type(e).__name__)
        raise ShippingRatesUnavailable() from e
    if len(names) != len(db_rates) or set(db_rates) != set(RATES) or not all(_is_valid_fee(f) for f in db_rates.values()):
        logger.error('shipping_rates is incomplete or invalid (rows=%s)', len(rows))
        raise ShippingRatesUnavailable()
    # 4. 北から順に並べて返す
    return {pref: db_rates[pref] for pref in RATES}


class ShippingRateItem(BaseModel):
    """送料 1 件（都道府県と送料）。値の範囲は PUT の中で日本語メッセージ付きで検証する。"""

    # 都道府県名
    prefecture: str
    # 送料（円）。型の検査は検証関数で行う（bool や小数を 422 にするため Any 相当で受ける）
    fee: object


class ShippingRatesBody(BaseModel):
    """管理画面から送る送料表の入力。"""

    # 送料の一覧（47 都道府県すべてを 1 回ずつ）
    rates: list[ShippingRateItem]
    # 管理画面が GET で受け取った送料表の版（必須）。保存の直前の版と違えば 409
    version: str


@router.get('/rate')
def get_rate(prefecture: str, response: Response) -> dict:
    """都道府県の送料を返す。

    Args:
        prefecture: 都道府県名（例 '東京都'）
        response: キャッシュ禁止ヘッダーを付けるための応答

    Returns:
        {"fee": 送料（円）}

    Raises:
        HTTPException(400): 送料の表に無い都道府県の場合
        HTTPException(503): 送料表を確認できない場合
    """
    # 1. キャッシュさせない
    response.headers['Cache-Control'] = 'no-store'
    # 2. 送料表を読む。障害は 503
    try:
        rates = get_shipping_rates()
    except ShippingRatesUnavailable:
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE, headers=NO_STORE)
    # 3. 都道府県の送料を引き、対応表に無い場合は入力エラーを返す。
    # 変数の内容: fee: 指定された都道府県の送料（無ければ None）。
    fee = rates.get(prefecture)
    if fee is None:
        raise HTTPException(400, f'未対応の都道府県です: {prefecture}')
    return {'fee': fee}


@router.get('/prefectures')
def list_prefectures(response: Response) -> list[str]:
    """送料の表にある都道府県の一覧を返す（注文フォームの選択肢用）。

    Args:
        response: キャッシュ禁止ヘッダーを付けるための応答

    Returns:
        都道府県名のリスト（北から順）

    Raises:
        HTTPException(503): 送料表を確認できない場合
    """
    # 1. キャッシュさせない
    response.headers['Cache-Control'] = 'no-store'
    # 2. 送料の表にある都道府県の一覧を返す。障害は 503
    try:
        return list(get_shipping_rates().keys())
    except ShippingRatesUnavailable:
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE, headers=NO_STORE)


def _rates_payload(rates: dict[str, int]) -> dict:
    """送料表を管理画面用の形（一覧と版）にして返す。

    Args:
        rates: {都道府県名: 送料}（47 件、北から順）

    Returns:
        {"rates": [{"prefecture": 名前, "fee": 送料}, ...], "version": 版}
    """
    return {'rates': [{'prefecture': p, 'fee': f} for p, f in rates.items()], 'version': rates_version(rates)}


@router.get('/rates')
def admin_list_rates(response: Response, _=Depends(require_auth)) -> dict:
    """送料表と版を返す（管理者のみ）。表が無い・空のときだけ既定値。

    Args:
        response: キャッシュ禁止ヘッダーを付けるための応答
        _: 認証依存として注入される値（この関数では使用しません）。

    Returns:
        {"rates": [{"prefecture": ..., "fee": ...}, ...], "version": 版}

    Raises:
        HTTPException(503): 送料表を読み込めない場合（既定値は返さない）
    """
    # 1. キャッシュさせない
    response.headers['Cache-Control'] = 'no-store'
    # 2. 現在の送料表を返す。障害は既定値でごまかさず 503
    try:
        return _rates_payload(get_shipping_rates())
    except ShippingRatesUnavailable:
        raise HTTPException(503, ADMIN_UNAVAILABLE_MESSAGE, headers=NO_STORE)


@router.put('/rates')
def admin_update_rates(body: ShippingRatesBody, response: Response, _=Depends(require_auth)) -> dict:
    """送料表を保存する（管理者のみ）。

    Args:
        body: 47 都道府県すべてを 1 回ずつ含む送料の一覧と、GET で受け取った版
        response: キャッシュ禁止ヘッダーを付けるための応答
        _: 認証依存として注入される値（この関数では使用しません）。

    Returns:
        保存した送料表と新しい版（GET と同じ形）

    Raises:
        HTTPException(409): 版が今の送料表と違う場合（他の画面で変更された）
        HTTPException(422): 都道府県の過不足・重複・不正な送料の場合
        HTTPException(500): 保存に失敗した場合（詳細は返さない）
        HTTPException(503): 版の照合のための読み込みに失敗した場合
    """
    response.headers['Cache-Control'] = 'no-store'
    # 1. 都道府県が 47 件すべて 1 回ずつ揃っているか確かめる。
    # 変数の内容: names: 送られてきた都道府県名の並び（重複・欠けの検出用）、unknown: 送料表に無い都道府県名のリスト。
    names = [r.prefecture for r in body.rates]
    if len(names) != len(set(names)):
        raise HTTPException(422, '同じ都道府県が複数含まれています')
    unknown = [n for n in names if n not in RATES]
    if unknown:
        raise HTTPException(422, f'未対応の都道府県です: {unknown[0]}')
    if set(names) != set(RATES):
        raise HTTPException(422, '47 都道府県すべての送料を指定してください')
    # 2. 送料が 0 以上 100000 以下の整数かを確かめる。
    for r in body.rates:
        if not _is_valid_fee(r.fee):
            raise HTTPException(422, f'{r.prefecture} の送料は 0 以上 {MAX_FEE} 以下の整数で指定してください')
    # 3. 保存の直前に今の送料表から版を計算し、画面の版と違えば 409（表が無いときは既定値で照合。障害は 503）
    try:
        current_version = rates_version(get_shipping_rates())
    except ShippingRatesUnavailable:
        raise HTTPException(503, ADMIN_UNAVAILABLE_MESSAGE)
    if body.version != current_version:
        raise HTTPException(409, VERSION_CONFLICT_MESSAGE)
    # 4. upsert で保存する。失敗は詳細を出さず 500 にする。
    # 変数の内容: payload: upsert に渡す行のリスト（都道府県・送料・更新日時）、saved: 保存した {都道府県名: 送料}（北から順）。
    saved = {pref: next(r.fee for r in body.rates if r.prefecture == pref) for pref in RATES}
    try:
        now = datetime.now(timezone.utc).isoformat()
        payload = [{'prefecture': p, 'fee': f, 'updated_at': now} for p, f in saved.items()]
        admin_supabase.table('shipping_rates').upsert(payload, on_conflict='prefecture').execute()
    except Exception as e:
        logger.error('shipping_rates save failed: %s', type(e).__name__)
        raise HTTPException(500, '送料を保存できませんでした')
    # 5. 読み直さず、今保存した内容と、そこから計算した版を返す。
    return _rates_payload(saved)
