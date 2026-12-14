"""送料（発送サイズ × 都道府県の固定額）の API。

送料は DB の shipping_size_rates 表（032）で管理画面から変更できる。表がまだ無い（移行前）か空のときだけ、
このファイルの定数から作る既定値（build_default_rates）を使う。それ以外の読み込み障害は ShippingRatesUnavailable として
呼び出し側に伝え、既定額で決済しない。注文の作成（routes/orders.py）も get_shipping_rates() で送料を引く。
旧表 shipping_rates（031）は、デプロイ中の古いコードのために DB に残すが、このコードは読み書きしない。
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

# 送料の上限（円）。032 の CHECK 制約と同じ値
MAX_FEE = 100000

# 発送サイズの一覧（ヤマト運輸の 60〜200 サイズ。コンパクトは対象外）。032 の CHECK 制約・商品の shipping_size と同じ
SIZES: list[int] = [60, 80, 100, 120, 140, 160, 180, 200]

# 都道府県名の一覧（北から順）
PREFECTURES: list[str] = [
    '北海道',
    '青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県',
    '茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県', '山梨県',
    '長野県', '新潟県',
    '富山県', '石川県', '福井県',
    '静岡県', '愛知県', '三重県', '岐阜県',
    '大阪府', '京都府', '兵庫県', '奈良県', '和歌山県', '滋賀県',
    '鳥取県', '島根県', '岡山県', '広島県', '山口県',
    '香川県', '徳島県', '愛媛県', '高知県',
    '福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県',
    '沖縄県',
]

# 地域の並び（REGION_RATES の各リストの並びと同じ）
REGIONS: list[str] = [
    '北海道', '北東北', '南東北', '関東', '信越', '北陸', '中部', '関西', '中国', '四国', '九州', '沖縄',
]

# 都道府県 → 地域（ヤマト運輸の地域区分。発送元は関東＝埼玉県）
PREFECTURE_REGION: dict[str, str] = {
    '北海道': '北海道',
    '青森県': '北東北', '秋田県': '北東北', '岩手県': '北東北',
    '宮城県': '南東北', '山形県': '南東北', '福島県': '南東北',
    '茨城県': '関東', '栃木県': '関東', '群馬県': '関東', '埼玉県': '関東', '千葉県': '関東',
    '神奈川県': '関東', '東京都': '関東', '山梨県': '関東',
    '新潟県': '信越', '長野県': '信越',
    '富山県': '北陸', '石川県': '北陸', '福井県': '北陸',
    '静岡県': '中部', '愛知県': '中部', '三重県': '中部', '岐阜県': '中部',
    '大阪府': '関西', '京都府': '関西', '滋賀県': '関西', '奈良県': '関西', '和歌山県': '関西', '兵庫県': '関西',
    '岡山県': '中国', '広島県': '中国', '山口県': '中国', '鳥取県': '中国', '島根県': '中国',
    '香川県': '四国', '徳島県': '四国', '愛媛県': '四国', '高知県': '四国',
    '福岡県': '九州', '佐賀県': '九州', '長崎県': '九州', '熊本県': '九州',
    '大分県': '九州', '宮崎県': '九州', '鹿児島県': '九州',
    '沖縄県': '沖縄',
}

# サイズ → 地域別の運賃（円・税込・現金）。並びは REGIONS と同じ。発送元は関東（埼玉県）
REGION_RATES: dict[int, list[int]] = {
    60: [1460, 1060, 940, 940, 940, 940, 940, 1060, 1190, 1190, 1460, 1460],
    80: [1740, 1350, 1230, 1230, 1230, 1230, 1230, 1350, 1480, 1480, 1740, 2070],
    100: [2050, 1650, 1530, 1530, 1530, 1530, 1530, 1650, 1790, 1790, 2050, 2710],
    120: [2610, 2170, 2040, 2040, 2040, 2040, 2040, 2170, 2310, 2310, 2610, 3360],
    140: [3250, 2780, 2630, 2630, 2630, 2630, 2630, 2780, 2930, 2930, 3250, 4030],
    160: [3630, 3160, 3020, 3020, 3020, 3020, 3020, 3160, 3320, 3320, 3630, 4680],
    180: [5220, 4480, 3680, 3680, 3680, 3680, 3680, 4480, 4900, 4900, 5220, 7210],
    200: [6540, 5410, 4470, 4470, 4470, 4470, 4470, 5410, 6220, 6220, 6540, 8860],
}

# 発送元と同じ都道府県（埼玉県）の中で送るときの運賃（サイズ → 円）
SAME_PREFECTURE: str = '埼玉県'
SAME_PREFECTURE_RATES: dict[int, int] = {
    60: 790, 80: 1090, 100: 1410, 120: 1730, 140: 2090, 160: 2410, 180: 3030, 200: 3690,
}


# サイズごとの目安（ヤマト運輸の公式表の「3辺計の上限（cm）／重量の上限（kg）」）。送料表ページと商品の発送サイズの説明用
SIZE_INFO: list[dict[str, int]] = [
    {'size': 60, 'max_edge_cm': 60, 'max_kg': 2},
    {'size': 80, 'max_edge_cm': 80, 'max_kg': 5},
    {'size': 100, 'max_edge_cm': 100, 'max_kg': 10},
    {'size': 120, 'max_edge_cm': 120, 'max_kg': 15},
    {'size': 140, 'max_edge_cm': 140, 'max_kg': 20},
    {'size': 160, 'max_edge_cm': 160, 'max_kg': 25},
    {'size': 180, 'max_edge_cm': 180, 'max_kg': 30},
    {'size': 200, 'max_edge_cm': 200, 'max_kg': 30},
]


def build_default_rates() -> dict[int, dict[str, int]]:
    """定数（地域別の表・都道府県の地域・同一都道府県内の値）から既定の送料表を作る。

    Returns:
        {サイズ: {都道府県名: 送料（円）}}。サイズは昇順、都道府県は北から順（8 × 47 件）
    """
    # 1. サイズごとに、都道府県の地域の運賃を引く。発送元と同じ都道府県だけ同一都道府県内の値にする
    result: dict[int, dict[str, int]] = {}
    for size in SIZES:
        result[size] = {}
        for pref in PREFECTURES:
            if pref == SAME_PREFECTURE:
                result[size][pref] = SAME_PREFECTURE_RATES[size]
            else:
                result[size][pref] = REGION_RATES[size][REGIONS.index(PREFECTURE_REGION[pref])]
    return result


def _is_valid_fee(fee: object) -> bool:
    """送料の値が 0 以上 MAX_FEE 以下の整数（bool 以外）かを返す。

    Args:
        fee: 検査する値

    Returns:
        正しければ True
    """
    # 1. bool は int のサブクラスなので先に除外し、範囲を確かめる。
    return isinstance(fee, int) and not isinstance(fee, bool) and 0 <= fee <= MAX_FEE


def _is_valid_size(size: object) -> bool:
    """発送サイズが SIZES のどれか（bool 以外の整数）かを返す。

    Python では True == 1 のため、bool を除かないと True が 1 サイズとして通ってしまう。それを防ぐ。

    Args:
        size: 検査する値（DB・リクエストから来た未検証の値）

    Returns:
        正しければ True、型が違う・bool・SIZES に無い値なら False
    """
    # 1. 整数であること（小数・文字列・None は不可）
    # 2. bool ではないこと（True/False は int のサブクラスなので別に弾く）
    # 3. SIZES（8 サイズ）に含まれること
    return isinstance(size, int) and not isinstance(size, bool) and size in SIZES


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


def rates_version(rates: dict[int, dict[str, int]]) -> str:
    """送料表の版（変更の検出用）を返す。サイズ昇順・都道府県は北から順の「サイズ:都道府県:金額」を改行でつないだ sha256 の先頭 16 文字。

    Args:
        rates: {サイズ: {都道府県名: 送料}}（8 × 47 件）

    Returns:
        16 文字の 16 進文字列
    """
    # 1. SIZES・PREFECTURES の並びで「サイズ:都道府県:金額」を作り、ハッシュを取る
    text = '\n'.join(f'{size}:{pref}:{rates[size][pref]}' for size in SIZES for pref in PREFECTURES)
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


def get_shipping_rates() -> dict[int, dict[str, int]]:
    """サイズ別・都道府県別の送料表を返す。

    - 表が存在しない（移行前）・表が空（0 行）のときだけ、既定値 build_default_rates() を返す。
    - DB に 8 サイズ × 47 都道府県すべての正しい整数の fee が過不足なく揃っていれば、DB の値を返す。
    - それ以外（読み込みの例外・欠け・不正値・重複・未対応の名前やサイズ・リスト以外の結果）は障害として
      ShippingRatesUnavailable を投げる。ログには障害の種類（例外クラス名・エラーコード）だけを残す。

    Returns:
        {サイズ: {都道府県名: 送料（円）}}（サイズは昇順、都道府県は北から順）

    Raises:
        ShippingRatesUnavailable: 送料表を確認できないとき
    """
    # 1. DB から全行を読む（既定の 1000 行上限に当たらないよう、376 件より十分大きい範囲を指定する）。
    #    表が無いことがコードで分かるときだけ既定値。その他の例外は障害
    try:
        rows = admin_supabase.table('shipping_size_rates').select('size,prefecture,fee').range(0, 4999).execute().data
    except Exception as e:
        # 変数の内容: code: 例外から取り出したエラーコード（無ければ None）
        code = _error_code(e)
        if code in _TABLE_MISSING_CODES:
            logger.warning('shipping_size_rates table is missing (%s); using defaults', code)
            return build_default_rates()
        logger.error('shipping_size_rates read failed: %s code=%s', type(e).__name__, code)
        raise ShippingRatesUnavailable() from e
    # 2. 結果はリストでなければ障害。空のリスト [] のときだけ既定値
    if not isinstance(rows, list):
        logger.error('shipping_size_rates returned unexpected data type: %s', type(rows).__name__)
        raise ShippingRatesUnavailable()
    if len(rows) == 0:
        return build_default_rates()
    # 3. 行の形・重複・名前・サイズ・値を検査する。1 つでも不正なら障害
    # 変数の内容: db_rates: DB から読んだ {(サイズ, 都道府県名): 送料}、count: 読んだ行数（重複の検出用）。
    try:
        db_rates = {(r['size'], r['prefecture']): r['fee'] for r in rows}
        count = len(rows)
    except Exception as e:
        logger.error('shipping_size_rates rows are malformed: %s', type(e).__name__)
        raise ShippingRatesUnavailable() from e
    # 変数の内容: expected_keys: 全部揃っているべき (サイズ, 都道府県) の集合。
    expected_keys = {(size, pref) for size in SIZES for pref in PREFECTURES}
    try:
        keys_ok = count == len(db_rates) and set(db_rates) == expected_keys
    except TypeError:
        keys_ok = False
    if not keys_ok or not all(_is_valid_fee(f) for f in db_rates.values()):
        logger.error('shipping_size_rates is incomplete or invalid (rows=%s)', count)
        raise ShippingRatesUnavailable()
    # 4. サイズ昇順・北から順に並べて返す
    return {size: {pref: db_rates[(size, pref)] for pref in PREFECTURES} for size in SIZES}


class ShippingRateItem(BaseModel):
    """送料 1 件（サイズ・都道府県・送料）。値の範囲は PUT の中で日本語メッセージ付きで検証する。"""

    # 発送サイズ（SIZES のどれか。型・範囲の検査は検証側で行う）
    size: object
    # 都道府県名
    prefecture: str
    # 送料（円）。型の検査は検証関数で行う（bool や小数を 422 にするため object で受ける）
    fee: object


class ShippingRatesBody(BaseModel):
    """管理画面から送る送料表の入力。"""

    # 送料の一覧（8 サイズ × 47 都道府県すべてを 1 回ずつ）
    rates: list[ShippingRateItem]
    # 管理画面が GET で受け取った送料表の版（必須）。保存の直前の版と違えば 409
    version: str


def _fees_for(rates: dict[int, dict[str, int]], prefecture: str) -> Optional[dict[int, int]]:
    """都道府県の、サイズごとの送料を返す。

    Args:
        rates: {サイズ: {都道府県名: 送料}}
        prefecture: 都道府県名

    Returns:
        {サイズ: 送料}。未対応の都道府県なら None
    """
    # 1. 表に無い都道府県は None
    if prefecture not in PREFECTURES:
        return None
    return {size: rates[size][prefecture] for size in SIZES}


@router.get('/rate')
def get_rate(prefecture: str, response: Response) -> dict:
    """都道府県の 60 サイズの送料を返す（古い画面との互換用）。

    Args:
        prefecture: 都道府県名（例 '東京都'）
        response: キャッシュ禁止ヘッダーを付けるための応答

    Returns:
        {"fee": 60 サイズの送料（円）}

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
    # 3. 60 サイズの送料を返す。対応表に無い場合は入力エラー
    # 変数の内容: fees: 指定された都道府県のサイズ別送料（無ければ None）。
    fees = _fees_for(rates, prefecture)
    if fees is None:
        raise HTTPException(400, f'未対応の都道府県です: {prefecture}')
    return {'fee': fees[60]}


@router.get('/fees')
def get_fees(prefecture: str, response: Response) -> dict:
    """都道府県の、サイズごとの送料を返す（購入画面用）。

    Args:
        prefecture: 都道府県名（例 '東京都'）
        response: キャッシュ禁止ヘッダーを付けるための応答

    Returns:
        {"prefecture": 都道府県名, "fees": {"60": 940, ..., "200": 4470}}（キーは文字列）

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
    # 3. サイズ別の送料を返す（JSON のキーは文字列になる）
    fees = _fees_for(rates, prefecture)
    if fees is None:
        raise HTTPException(400, f'未対応の都道府県です: {prefecture}')
    return {'prefecture': prefecture, 'fees': {str(size): fee for size, fee in fees.items()}}


@router.get('/table')
def get_table(response: Response) -> dict:
    """送料表の全体（サイズ × 都道府県）とサイズの目安を返す（公開の「送料表」ページ用。認証なし）。

    Args:
        response: キャッシュ禁止ヘッダーを付けるための応答

    Returns:
        {"sizes": [...], "rates": [{"size", "prefecture", "fee"}, ...（376 件）], "size_info": [{"size", "max_edge_cm", "max_kg"}, ...]}

    Raises:
        HTTPException(503): 送料表を確認できない場合
    """
    # 1. キャッシュさせない
    response.headers['Cache-Control'] = 'no-store'
    # 2. 送料表を読む。障害は 503
    try:
        rates = get_shipping_rates()
    except ShippingRatesUnavailable:
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE, headers=NO_STORE)
    # 3. 版を除いた管理用と同じ形で返す
    payload = _rates_payload(rates)
    payload.pop('version')
    return payload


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
        rates = get_shipping_rates()
    except ShippingRatesUnavailable:
        raise HTTPException(503, PUBLIC_UNAVAILABLE_MESSAGE, headers=NO_STORE)
    return list(rates[SIZES[0]].keys())


def _rates_payload(rates: dict[int, dict[str, int]]) -> dict:
    """送料表を管理画面用の形（サイズ一覧・送料の一覧・版）にして返す。

    Args:
        rates: {サイズ: {都道府県名: 送料}}（8 × 47 件）

    Returns:
        {"sizes": [...], "rates": [{"size", "prefecture", "fee"}, ...（376 件）], "size_info": [...], "version": 版}
    """
    return {
        'sizes': list(SIZES),
        'rates': [{'size': s, 'prefecture': p, 'fee': rates[s][p]} for s in SIZES for p in PREFECTURES],
        'size_info': [dict(i) for i in SIZE_INFO],
        'version': rates_version(rates),
    }


@router.get('/rates')
def admin_list_rates(response: Response, _=Depends(require_auth)) -> dict:
    """送料表と版を返す（管理者のみ）。表が無い・空のときだけ既定値。

    Args:
        response: キャッシュ禁止ヘッダーを付けるための応答
        _: 認証依存として注入される値（この関数では使用しません）。

    Returns:
        {"sizes": [...], "rates": [{"size": ..., "prefecture": ..., "fee": ...}, ...], "version": 版}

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


# 変数の内容: _FUNCTION_MISSING_CODES: 「DB 関数が存在しない」ことを示すエラーコード（PostgREST の PGRST202、PostgreSQL の 42883）。
_FUNCTION_MISSING_CODES = {'PGRST202', '42883'}


def _legacy_save_rates(expected_version: str, payload: list[dict]) -> None:
    """従来の「読む -> 版を照合 -> upsert」で保存する（034 の SQL がまだ実行されていないときだけの代替経路）。

    注意: この経路は照合と保存が不可分ではないため、同時保存の競合の保護が働かない。SQL 実行後は使われない。

    Args:
        expected_version: 画面が GET で受け取った版（今の送料表の版と照合する）
        payload: [{'size', 'prefecture', 'fee'}, ...]（376 件）

    Raises:
        HTTPException(409): 版が違う場合
        HTTPException(500): 保存に失敗した場合
        HTTPException(503): 版の照合のための読み込みに失敗した場合
    """
    # 1. 今の送料表から版を計算し、違えば 409（表が無いときは既定値で照合。障害は 503）
    try:
        current_version = rates_version(get_shipping_rates())
    except ShippingRatesUnavailable:
        raise HTTPException(503, ADMIN_UNAVAILABLE_MESSAGE)
    if expected_version != current_version:
        raise HTTPException(409, VERSION_CONFLICT_MESSAGE)
    # 2. upsert で保存する。失敗は詳細を出さず 500 にする
    try:
        now = datetime.now(timezone.utc).isoformat()
        rows = [{**row, 'updated_at': now} for row in payload]
        admin_supabase.table('shipping_size_rates').upsert(rows, on_conflict='size,prefecture').execute()
    except Exception as e:
        logger.error('shipping_size_rates save failed: %s', type(e).__name__)
        raise HTTPException(500, '送料を保存できませんでした')


@router.put('/rates')
def admin_update_rates(body: ShippingRatesBody, response: Response, _=Depends(require_auth)) -> dict:
    """送料表を保存する（管理者のみ）。

    Args:
        body: 8 サイズ × 47 都道府県すべてを 1 回ずつ含む送料の一覧と、GET で受け取った版
        response: キャッシュ禁止ヘッダーを付けるための応答
        _: 認証依存として注入される値（この関数では使用しません）。

    Returns:
        保存した送料表と新しい版（GET と同じ形）

    Raises:
        HTTPException(409): 版が今の送料表と違う場合（他の画面で変更された）
        HTTPException(422): サイズ・都道府県の過不足・重複・不正な送料の場合
        HTTPException(500): 保存に失敗した場合（詳細は返さない）
        HTTPException(503): 今の送料表が欠けている、または従来経路で版の照合のための読み込みに失敗した場合
    """
    response.headers['Cache-Control'] = 'no-store'
    # 1. サイズと都道府県の形を確かめる（未対応の名前・サイズ・重複・欠け）。
    # 変数の内容: keys: 送られてきた (サイズ, 都道府県名) の並び（重複・欠けの検出用）。
    for r in body.rates:
        if not _is_valid_size(r.size):
            raise HTTPException(422, f'未対応のサイズです: {r.size}')
        if r.prefecture not in PREFECTURES:
            raise HTTPException(422, f'未対応の都道府県です: {r.prefecture}')
    keys = [(r.size, r.prefecture) for r in body.rates]
    if len(keys) != len(set(keys)):
        raise HTTPException(422, '同じサイズ・都道府県の組が複数含まれています')
    if set(keys) != {(s, p) for s in SIZES for p in PREFECTURES}:
        raise HTTPException(422, '全サイズ・全都道府県の送料を指定してください')
    # 2. 送料が 0 以上 MAX_FEE 以下の整数かを確かめる。
    for r in body.rates:
        if not _is_valid_fee(r.fee):
            raise HTTPException(422, f'{r.size} サイズ {r.prefecture} の送料は 0 以上 {MAX_FEE} 以下の整数で指定してください')
    # 3. 保存する。DB 関数 shipping_size_rates_save が、1 つのトランザクションの中で
    # 「保存どうしの直列化 -> 版の照合 -> upsert」を行う（照合と保存の間に別の保存が入れない）。
    # 変数の内容: saved: 保存する {サイズ: {都道府県名: 送料}}、payload: 関数に渡す行（376 件）。
    by_key = {(r.size, r.prefecture): r.fee for r in body.rates}
    saved = {s: {p: by_key[(s, p)] for p in PREFECTURES} for s in SIZES}
    payload = [{'size': s, 'prefecture': p, 'fee': saved[s][p]} for s in SIZES for p in PREFECTURES]
    try:
        admin_supabase.rpc('shipping_size_rates_save', {
            'p_expected_version': body.version,
            'p_empty_version': rates_version(build_default_rates()),
            'p_pref_order': PREFECTURES,
            'p_rows': payload,
        }).execute()
    except Exception as e:
        code = _error_code(e)
        text = str(e)
        if code == 'P0001' or 'version_conflict' in text:
            # 3a. 版が違う（他の画面で変更された）
            raise HTTPException(409, VERSION_CONFLICT_MESSAGE)
        if code == 'P0002' or 'table_incomplete' in text:
            # 3b. 今の送料表が欠けている
            raise HTTPException(503, ADMIN_UNAVAILABLE_MESSAGE)
        if code in _FUNCTION_MISSING_CODES:
            # 3c. 関数がまだ DB に無い（デプロイと SQL 実行の順序のずれ）。従来の経路に戻す
            logger.warning('shipping_size_rates_save is missing (code=%s); using legacy save path', code)
            _legacy_save_rates(body.version, payload)
        else:
            logger.error('shipping_size_rates save failed: %s', type(e).__name__)
            raise HTTPException(500, '送料を保存できませんでした')
    # 5. 読み直さず、今保存した内容と、そこから計算した版を返す。
    return _rates_payload(saved)
