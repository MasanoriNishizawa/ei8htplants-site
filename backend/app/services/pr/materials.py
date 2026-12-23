"""発信案の材料（公開済みの自社情報）を集める。

守ること（設計会議で決めたこと）:
- 列は許可リストで明示する（select('*') を使わない。chat.py の _build_site_context も流用しない）
- 公開フラグのある表（イベント・商品・記事）は「公開が明示的に true のもの」だけを使う。
  DB の問い合わせで is_published = true に絞ったうえで、Python でも `is True` で確かめる
  （utils/event_visibility.is_event_published は列が無い・NULL を公開扱いにするので、材料の判定には使わない）
- 取扱店（stockists）には公開フラグが無く、公開の一覧 API（GET /api/stockists）でそのまま全件見える情報なので、全件を候補にする
- 材料に入れない: 予約・注文・問い合わせ・チャット履歴・購入者・メール・収支・原価・出店料・非公開データ・
  商品説明・Q&A・過去の提案の本文。過去の提案は「話題キー・チャンネル・使った日」だけを重複避けに渡す
- 価格・日付・URL などの事実は AI に渡さず、サーバーが差し込む（facts に持ち、validate.py が置き換える）

材料 1 件は、AI に見せる内容（ai_view）と、差し込み用の実際の値（facts）を分けて持つ。
参照の記号（ref）は 'E1'・'P2' のような短いもので、AI はこれを差し込み記法 {{event:E1:date}} で使う。
"""
import json
import logging
import re
import unicodedata
from dataclasses import dataclass, field
from urllib.parse import quote
from datetime import date, timedelta
from typing import Any

from ...config import SITE_ORIGIN
from ...db import admin_supabase
from ...utils.dates import event_end_date
from ...utils.errors import error_summary
from ...utils.formatting import fmt_yen
from ...utils.urls import normalize_url
from .calendar import WEEKDAY_JA, calendar_context
from .constants import BRAND_KEYS, MAX_MATERIALS_CHARS, RECENT_TOPIC_DAYS, brand_keys

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 読む列の許可リスト（ここに無い列は読まない）
# ---------------------------------------------------------------------------

# イベント: 名前・日付・会場・ブランド・ワークショップの有無・公開状態・URL 用の slug
EVENT_COLUMNS = 'id, slug, name, start_date, end_date, location, brands, has_workshop, is_published'
# 商品: 名前・カテゴリー・ブランド・価格（差し込み用）・在庫（在庫ありかの判定だけ）・公開状態。説明文（description）は読まない
PRODUCT_COLUMNS = 'id, name, category, brands, price, stock, is_published'
# 記事: タイトル・タグ・公開状態・公開日時。本文（content）は読まない
ARTICLE_COLUMNS = 'id, title, tags, is_published, published_at'
# 取扱店: 店名・地域・ブランド・店の URL（差し込み用）。住所は読まない
STOCKIST_COLUMNS = 'id, name, area, brands, url'
# 過去の提案: 話題キー・チャンネル・対象日・ブランドだけ（本文・題は読まない）
RECENT_PROPOSAL_COLUMNS = 'brand, channel, topic_key, target_date'

# 開催予定のイベントとして拾う日数（今日から何日先の開始まで）
EVENT_LOOKAHEAD_DAYS = 60
# DB から読む行数の上限（表ごと）
_FETCH_LIMIT = 100
# 1 ブランドの資料に入れる件数の上限（種類ごと）
_PER_BRAND_LIMITS: dict[str, int] = {'events': 8, 'products': 15, 'articles': 8, 'stockists': 10, 'recent_topics': 30}
# 資料に入れる文字列 1 つの最大文字数
_MAX_TEXT = 120
# 制御文字（改行・タブを含む）を見つけるパターン。資料の文字列は 1 行にする
_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f]')
# 話題キーとして資料に戻してよい形（保存の前に正規化済みのはずだが、念のためもう一度確かめる）
_TOPIC_KEY_RE = re.compile(r'^[a-z0-9][a-z0-9_-]{0,47}$')


def clean_text(value: Any, max_len: int = _MAX_TEXT) -> str:
    """資料に入れる文字列を整える（制御文字を空白にし、空白をまとめ、長さを切る）。

    Args:
        value: DB の値（文字列以外は空文字にする）
        max_len: 最大文字数

    Returns:
        整えた文字列
    """
    # 1. 文字列だけを扱う
    if not isinstance(value, str):
        return ''
    # 2. 互換文字をそろえ、制御文字を空白にし、連続する空白を 1 つにして長さを切る
    # 変数の内容: text: 整えた文字列。
    text = unicodedata.normalize('NFKC', value)
    text = _CONTROL_RE.sub(' ', text)
    text = re.sub(r'\s+', ' ', text).strip()
    return text[:max_len]


@dataclass
class Material:
    """材料 1 件。

    Attributes:
        ref: 資料の中の参照の記号（例 'E1'）。差し込み記法の ID に使う
        type: 種類（'event' / 'product' / 'article' / 'stockist'）
        id: DB の行の ID（source_refs に保存する）
        brands: 関係するブランドのキー（空なら全ブランド共通）
        ai_view: AI に見せる内容（数値の事実は入れない）
        facts: 差し込み用の実際の値（項目名 → 表示する文字列）。AI には見せない
    """

    ref: str
    type: str
    id: str
    brands: list[str]
    ai_view: dict
    facts: dict


@dataclass
class MaterialSet:
    """1 回の実行で集めた材料の全体。

    Attributes:
        today: 日本時間の今日
        calendar: calendar_context の結果
        items: 材料の一覧（全ブランド分）
        recent_topics: ブランド → 直近の提案の [{'topic_key', 'channel', 'date'}]
        errors: 読み取りに失敗した表の名前の一覧（失敗しても他の表は続ける）
    """

    today: date
    calendar: dict
    items: list[Material] = field(default_factory=list)
    recent_topics: dict[str, list[dict]] = field(default_factory=dict)
    errors: list[str] = field(default_factory=list)


def _format_event_date(start: str, end: str | None, today: date) -> str:
    """イベントの開催日の表示を作る（例 '12月20日(土)〜12月21日(日)'。今年でなければ年を付ける）。

    Args:
        start: 開始日（'YYYY-MM-DD'）
        end: 終了日（'YYYY-MM-DD'。無い・同じ日なら 1 日だけ）
        today: 日本時間の今日

    Returns:
        表示用の文字列。日付が読めなければ空文字
    """
    def one(d: date) -> str:
        """1 日分の表示を作る。

        Args:
            d: 日付

        Returns:
            '12月20日(土)'（今年でなければ '2027年1月5日(火)'）
        """
        # 1. 年が違えば年を付ける
        # 変数の内容: year: 年の表示（今年なら空）。
        year = f'{d.year}年' if d.year != today.year else ''
        return f'{year}{d.month}月{d.day}日({WEEKDAY_JA[d.weekday()]})'

    # 1. 日付を読み、終了日が別の日なら「〜」でつなぐ
    try:
        # 変数の内容: s: 開始日、e: 終了日。
        s = date.fromisoformat(start)
        e = date.fromisoformat(end) if end else s
    except (TypeError, ValueError):
        return ''
    return one(s) if e == s else f'{one(s)}〜{one(e)}'


def query_rows_or_empty(query) -> list[dict]:
    """問い合わせを実行し、行のリストを返す（data が無ければ空）。

    Args:
        query: supabase の問い合わせ

    Returns:
        行のリスト
    """
    # 1. 実行して data を取り出す
    # 変数の内容: data: 応答の行。
    data = query.execute().data
    return data if isinstance(data, list) else []


def _load_events(today: date) -> list[dict]:
    """公開中で、開催中または近く開催するイベントを読む。

    Args:
        today: 日本時間の今日

    Returns:
        is_published が True で、最終日が今日以降、開始が EVENT_LOOKAHEAD_DAYS 日以内のイベントの行
    """
    # 1. 公開のものだけを、開始日が先すぎず、まだ終わっていないものに絞って読む。
    #    「終わっていない」（終了日が今日以降、終了日が空なら開始日が今日以降）は件数を制限する前に DB の条件に入れる
    #    （Python で後から除くと、過去のイベントが _FETCH_LIMIT 件以上あるときに開催中・開催予定のものが取れなくなるため）
    # 変数の内容: horizon: 開始日の上限、today_s: 今日の文字列、not_ended: 終わっていないことの条件（PostgREST の or 記法）、rows: 読んだ行。
    horizon = (today + timedelta(days=EVENT_LOOKAHEAD_DAYS)).isoformat()
    today_s = today.isoformat()
    not_ended = f'end_date.gte.{today_s},and(end_date.is.null,start_date.gte.{today_s})'
    rows = query_rows_or_empty(
        admin_supabase.table('events').select(EVENT_COLUMNS)
        .eq('is_published', True).lte('start_date', horizon).or_(not_ended).order('start_date').limit(_FETCH_LIMIT)
    )
    # 2. 公開が明示的に True で、まだ終わっていないものだけ残す（NULL・列なしは公開扱いにしない）
    return [r for r in rows if r.get('is_published') is True and r.get('id') and event_end_date(r) >= today_s]


def _load_products() -> list[dict]:
    """公開中で在庫のある商品を読む（新しい順）。

    Returns:
        is_published が True で stock が 1 以上の商品の行
    """
    # 1. 公開・在庫ありに絞って読む
    rows = query_rows_or_empty(
        admin_supabase.table('products').select(PRODUCT_COLUMNS)
        .eq('is_published', True).gt('stock', 0).order('created_at', desc=True).limit(_FETCH_LIMIT)
    )
    # 2. 公開が明示的に True のものだけ残す
    return [
        r for r in rows
        if r.get('is_published') is True and r.get('id') and isinstance(r.get('stock'), int) and r['stock'] > 0
    ]


def _load_articles() -> list[dict]:
    """公開中の記事を読む（公開日の新しい順）。

    Returns:
        is_published が True の記事の行（本文は読まない）
    """
    # 1. 公開に絞って読む
    rows = query_rows_or_empty(
        admin_supabase.table('articles').select(ARTICLE_COLUMNS)
        .eq('is_published', True).order('published_at', desc=True).limit(_FETCH_LIMIT)
    )
    # 2. 公開が明示的に True のものだけ残す
    return [r for r in rows if r.get('is_published') is True and r.get('id')]


def _load_stockists() -> list[dict]:
    """取扱店を読む（公開の一覧 API で全件見える情報）。

    Returns:
        取扱店の行
    """
    # 1. 表示順で読む
    return [r for r in query_rows_or_empty(admin_supabase.table('stockists').select(STOCKIST_COLUMNS).order('display_order').limit(_FETCH_LIMIT)) if r.get('id')]


def _load_recent_topics(today: date) -> dict[str, list[dict]]:
    """直近の提案の話題キー・チャンネル・対象日を、ブランドごとに読む（本文は読まない）。

    Args:
        today: 日本時間の今日

    Returns:
        ブランド → [{'topic_key', 'channel', 'date'}]（新しい順）
    """
    # 1. 直近 RECENT_TOPIC_DAYS 日の提案を読む
    # 変数の内容: since: 読み始める日、rows: 読んだ行、result: ブランドごとの一覧。
    since = (today - timedelta(days=RECENT_TOPIC_DAYS)).isoformat()
    rows = query_rows_or_empty(
        admin_supabase.table('pr_proposals').select(RECENT_PROPOSAL_COLUMNS)
        .gte('target_date', since).order('target_date', desc=True).limit(300)
    )
    result: dict[str, list[dict]] = {b: [] for b in BRAND_KEYS}
    # 2. 形の正しい話題キーだけを、ブランドごとに分ける
    for r in rows:
        # 変数の内容: key: 話題キー、brand: ブランド。
        key = r.get('topic_key')
        brand = r.get('brand')
        if brand in result and isinstance(key, str) and _TOPIC_KEY_RE.match(key):
            result[brand].append({'topic_key': key, 'channel': r.get('channel'), 'date': str(r.get('target_date'))})
    return result


def _event_material(row: dict, ref: str, today: date) -> Material:
    """イベントの行から材料を作る。

    Args:
        row: events の行（EVENT_COLUMNS）
        ref: 参照の記号（例 'E1'）
        today: 日本時間の今日

    Returns:
        材料
    """
    # 1. 開催中か開催予定か、開始までの日数を計算する
    # 変数の内容: start: 開始日、status: 開催の状態、days_until: 開始までの日数（開催中は 0）。
    start = date.fromisoformat(row['start_date'])
    status = '開催中' if start <= today else '開催予定'
    days_until = max((start - today).days, 0)
    # 2. URL（slug があれば slug、無ければ ID）と日付の表示は facts にだけ入れる。
    #    slug は日本語・空白・記号を含みうるので、URL のパスの 1 区切りとしてエンコードする（/ も %2F にする）
    # 変数の内容: key: URL のキー（エンコード済み）。
    key = quote(clean_text(row.get('slug'), 200) or str(row['id']), safe='')
    return Material(
        ref=ref, type='event', id=str(row['id']), brands=brand_keys(row.get('brands')),
        ai_view={
            'ref': ref, 'name': clean_text(row.get('name')), 'status': status, 'days_until_start': days_until,
            'location': clean_text(row.get('location')), 'has_workshop': bool(row.get('has_workshop')),
        },
        facts={
            'name': clean_text(row.get('name')),
            'date': _format_event_date(row.get('start_date'), row.get('end_date'), today),
            'location': clean_text(row.get('location')),
            'url': f'{SITE_ORIGIN}/official/events/{key}',
        },
    )


def _product_material(row: dict, ref: str) -> Material:
    """商品の行から材料を作る（価格・在庫の数は AI に見せない）。

    Args:
        row: products の行（PRODUCT_COLUMNS）
        ref: 参照の記号（例 'P1'）

    Returns:
        材料
    """
    # 1. 価格は差し込み用にだけ持つ（整数でなければ価格の差し込みはできない）
    # 変数の内容: facts: 差し込み用の値。
    facts = {'name': clean_text(row.get('name')), 'url': f"{SITE_ORIGIN}/official/shop/{row['id']}"}
    if isinstance(row.get('price'), int) and row['price'] >= 0:
        facts['price'] = fmt_yen(row['price'])
    return Material(
        ref=ref, type='product', id=str(row['id']), brands=brand_keys(row.get('brands')),
        ai_view={'ref': ref, 'name': clean_text(row.get('name')), 'category': clean_text(row.get('category'), 40)},
        facts=facts,
    )


def _article_material(row: dict, ref: str) -> Material:
    """記事の行から材料を作る（本文は使わない）。

    Args:
        row: articles の行（ARTICLE_COLUMNS）
        ref: 参照の記号（例 'A1'）

    Returns:
        材料（ブランドは無いので全ブランド共通）
    """
    # 1. タイトルとタグだけを見せる
    # 変数の内容: tags: タグの一覧（最大 5 件）。
    tags = [clean_text(t, 30) for t in (row.get('tags') or []) if isinstance(t, str)][:5]
    return Material(
        ref=ref, type='article', id=str(row['id']), brands=[],
        ai_view={'ref': ref, 'title': clean_text(row.get('title')), 'tags': [t for t in tags if t]},
        facts={'title': clean_text(row.get('title')), 'url': f"{SITE_ORIGIN}/official/journal/{row['id']}"},
    )


def _stockist_material(row: dict, ref: str) -> Material:
    """取扱店の行から材料を作る（店の URL は形を確かめたものだけ差し込み用に持つ）。

    Args:
        row: stockists の行（STOCKIST_COLUMNS）
        ref: 参照の記号（例 'S1'）

    Returns:
        材料
    """
    # 1. 店名・地域を見せ、URL は http/https の正しい形のときだけ facts に入れる
    # 変数の内容: facts: 差し込み用の値。
    facts = {'name': clean_text(row.get('name')), 'area': clean_text(row.get('area'), 40)}
    try:
        # 変数の内容: url: 確認済みの URL（空なら None）。
        url = normalize_url(row.get('url'))
    except ValueError:
        url = None
    if url:
        facts['url'] = url
    return Material(
        ref=ref, type='stockist', id=str(row['id']), brands=brand_keys(row.get('brands')),
        ai_view={'ref': ref, 'name': facts['name'], 'area': facts['area']},
        facts=facts,
    )


def collect_materials(today: date) -> MaterialSet:
    """1 回の実行で使う材料を、全ブランド分まとめて集める。

    表ごとの読み取りに失敗しても他の表は続け、失敗した表の名前を errors に残す（例外の原文は残さない）。

    Args:
        today: 日本時間の今日

    Returns:
        MaterialSet
    """
    # 1. 暦の情報
    # 変数の内容: result: 集めた材料。
    result = MaterialSet(today=today, calendar=calendar_context(today))
    # 2. 表ごとに読み、参照の記号を振って材料にする
    # 変数の内容: loaders: (表の名前, 読む関数, 材料にする関数, 記号の頭文字) の一覧。
    loaders = (
        ('events', lambda: _load_events(today), lambda r, ref: _event_material(r, ref, today), 'E'),
        ('products', _load_products, _product_material, 'P'),
        ('articles', _load_articles, _article_material, 'A'),
        ('stockists', _load_stockists, _stockist_material, 'S'),
    )
    for name, load, build, prefix in loaders:
        try:
            # 変数の内容: rows: 読んだ行、n: 振った記号の数。
            rows = load()
            n = 0
            for row in rows:
                try:
                    result.items.append(build(row, f'{prefix}{n + 1}'))
                    n += 1
                except (KeyError, TypeError, ValueError) as e:
                    # 形の壊れた行は材料にしない（他の行は続ける）
                    logger.error('広報の材料の行を読めませんでした（%s）: %s', name, error_summary(e))
        except Exception as e:
            logger.error('広報の材料の読み取りに失敗しました（%s）: %s', name, error_summary(e))
            result.errors.append(name)
    # 3. 直近の話題キー（重複避け）
    try:
        result.recent_topics = _load_recent_topics(today)
    except Exception as e:
        logger.error('広報の直近の話題の読み取りに失敗しました: %s', error_summary(e))
        result.errors.append('pr_proposals')
        result.recent_topics = {b: [] for b in BRAND_KEYS}
    return result


def materials_for_brand(ms: MaterialSet, brand: str) -> list[Material]:
    """そのブランドの生成に使う材料を選ぶ（種類ごとの件数の上限まで）。

    イベント・商品・取扱店はそのブランドを含むもの（イベントのブランドが空なら全ブランド共通）、記事は全ブランド共通。

    Args:
        ms: collect_materials の結果
        brand: ブランドのキー

    Returns:
        材料の一覧
    """
    # 1. 種類ごとに数えながら選ぶ
    # 変数の内容: picked: 選んだ材料、counts: 種類ごとの件数、kind_key: 種類 → 上限の表のキー。
    picked: list[Material] = []
    counts: dict[str, int] = {}
    kind_key = {'event': 'events', 'product': 'products', 'article': 'articles', 'stockist': 'stockists'}
    for m in ms.items:
        # 変数の内容: shared: 全ブランド共通の材料か。
        shared = m.type == 'article' or (m.type == 'event' and not m.brands)
        if not shared and brand not in m.brands:
            continue
        # 変数の内容: k: 上限の表のキー。
        k = kind_key[m.type]
        if counts.get(k, 0) >= _PER_BRAND_LIMITS[k]:
            continue
        counts[k] = counts.get(k, 0) + 1
        picked.append(m)
    return picked


def build_brand_payload(ms: MaterialSet, brand: str, materials: list[Material]) -> dict:
    """AI に渡す資料（JSON にする前の dict）を作る。入力文字数の上限に収まるよう後ろから減らす。

    資料には、AI に見せてよい内容（ai_view）・暦・直近の話題キーだけを入れる。facts（実際の価格・URL など）は入れない。

    Args:
        ms: collect_materials の結果
        brand: ブランドのキー
        materials: materials_for_brand の結果

    Returns:
        {'calendar', 'events', 'products', 'articles', 'stockists', 'recent_topics'}
    """
    # 1. 種類ごとに並べる
    # 変数の内容: payload: 資料。
    payload: dict[str, Any] = {
        'calendar': ms.calendar,
        'events': [m.ai_view for m in materials if m.type == 'event'],
        'products': [m.ai_view for m in materials if m.type == 'product'],
        'articles': [m.ai_view for m in materials if m.type == 'article'],
        'stockists': [m.ai_view for m in materials if m.type == 'stockist'],
        'recent_topics': ms.recent_topics.get(brand, [])[:_PER_BRAND_LIMITS['recent_topics']],
    }
    # 2. 上限を超えていれば、いちばん長い一覧の最後を 1 件ずつ減らす
    while len(json.dumps(payload, ensure_ascii=False)) > MAX_MATERIALS_CHARS:
        # 変数の内容: lists: 減らせる一覧の名前。
        lists = [k for k in ('recent_topics', 'products', 'stockists', 'articles', 'events') if payload[k]]
        if not lists:
            break
        # 変数の内容: longest: いちばん長い一覧の名前。
        longest = max(lists, key=lambda k: len(json.dumps(payload[k], ensure_ascii=False)))
        payload[longest].pop()
    return payload


def visible_refs(payload: dict, materials: list[Material]) -> dict[str, Material]:
    """資料に実際に入った材料だけを、参照の記号 → 材料 の辞書にする（減らした材料の記号は使えない）。

    Args:
        payload: build_brand_payload の結果
        materials: materials_for_brand の結果

    Returns:
        参照の記号 → 材料
    """
    # 1. 資料に残った ref を集める
    # 変数の内容: refs: 資料に残った参照の記号の集合。
    refs = {v['ref'] for k in ('events', 'products', 'articles', 'stockists') for v in payload[k]}
    return {m.ref: m for m in materials if m.ref in refs}
