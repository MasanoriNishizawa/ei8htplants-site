"""広報の生成の実行の本体と、記事の下書き化。

実行の流れ（run_generation）:
1. 設定（pr_settings）を読み、対象のブランドを決める。設定を読めない・設定の行が無いときは生成しない（既定値で動かさない）
2. DB 関数 pr_claim_run で実行枠を確保する（cron は対象日に 1 件だけ・手動は 1 日の上限まで。成功済みなら何もしない）
3. 材料を集める（materials.py。全ブランド分を 1 回だけ読む）
4. ブランドごとに: 資料を作る → pr_reserve_call で月の予算を 1 回分予約（予算の月は DB 関数がその時点の日本時間で決め、
   ブランドが設定で有効かも DB 関数が確かめる） → Gemini を 1 回呼ぶ（DB のロックは持たない）
   → pr_settle_call で結果を記録 → 5xx・接続の失敗なら 2〜4 秒（ジッター付き）待ってから、予算をもう 1 回予約して
   1 回だけ再試行（429 は再試行しない）
   → 応答を検査する。検査に通った案が 0 件ならそのブランドは失敗。1 ブランドの失敗（想定外の例外を含む）は他のブランドを止めない
5. pr_finish_run で、提案の保存と実行の記録を 1 つのトランザクションで行う（試行番号が今のものと同じときだけ）

プロンプト・生成文・例外の原文・鍵は、ログにも pr_runs にも書かない（型名とコード、理由の種類と数だけ）。
run_generation・make_article の想定外の例外は、ここ（境界）で要約（error_summary）だけをログに書き、
原因の例外を連鎖させない PrInternalError に置き換えて上げる（上位のログに例外の原文・トレースバックが出ないようにする）。
"""
import json
import logging
import random
import time
from dataclasses import dataclass, field
from datetime import date
from typing import Optional
from uuid import UUID

from ...config import PR_GEMINI_API_KEY, PR_GEMINI_MODEL, PR_MANUAL_DAILY_LIMIT_DEFAULT, PR_MONTHLY_CALL_LIMIT_DEFAULT
from ...db import admin_supabase
from ...utils.dates import today_jst
from ...utils.errors import error_summary
from . import gemini_client
from .calendar import article_brand_for
from .constants import (
    ARTICLE_TITLE_MAX_CHARS,
    BRAND_KEYS,
    EDIT_BODY_MAX_CHARS,
    GEMINI_RETRY_WAIT_SECONDS,
    RUN_LEASE_SECONDS,
)
from .materials import (
    MaterialSet,
    build_brand_payload,
    collect_materials,
    materials_for_brand,
    visible_refs,
)
from .prompts import build_task, build_user_content, system_instruction_for
from .validate import (
    Discard,
    ValidatedProposal,
    allowed_numbers,
    ADMIN_TRADEMARK_ERRORS,
    body_to_blocks,
    check_article_blocks,
    check_edit_with_notice,
    parse_response,
    validate_all,
)

logger = logging.getLogger(__name__)

# pr_runs.error_summary に書く最大文字数
_ERROR_SUMMARY_MAX = 500

# 再試行の前に待つ関数（秒を受け取る）。テストでは差し替えて、実際の時間を待たずに「何秒待とうとしたか」を確かめる
_sleep = time.sleep


def _retry_wait_seconds() -> float:
    """再試行の前に待つ秒数を、GEMINI_RETRY_WAIT_SECONDS の範囲からジッター付きで選ぶ。

    Returns:
        待つ秒数（既定は 2.0〜4.0 の一様な乱数）
    """
    # 1. 範囲の中から一様に選ぶ（同時に失敗した呼び出しが同じ瞬間に再試行しないよう、毎回ずらす）
    # 変数の内容: lo・hi: 待つ秒数の最小と最大。
    lo, hi = GEMINI_RETRY_WAIT_SECONDS
    return random.uniform(lo, hi)


# ---------------------------------------------------------------------------
# 例外（呼び出し側で HTTP の応答に変える）
# ---------------------------------------------------------------------------

class PrNotFound(Exception):
    """提案が見つからない（404）。"""


class PrNotArticle(Exception):
    """記事の提案ではない（400）。"""


class PrInvalidState(Exception):
    """今の状態ではできない操作（409）。"""


class PrInvalidArticle(Exception):
    """記事の本文・タイトルが記事の形になっていない・商標の決まりに合わない（422）。

    Attributes:
        detail: 画面にそのまま出す日本語の理由（商標のハッシュタグ・注記で上限超えなど。無ければ None で、
            呼び出し側が従来の英語の説明にする）
    """

    def __init__(self, detail: Optional[str] = None) -> None:
        """例外を作る。

        Args:
            detail: 画面に出す日本語の理由（無ければ None）

        Returns:
            なし。
        """
        # 1. 理由だけを持つ（原文の本文などは持たない）
        super().__init__(detail or 'invalid_article')
        self.detail = detail


class PrConflict(Exception):
    """読んだあとに提案が変わった（別のタブで編集された など）ので、古い内容では作らない（409）。"""


class PrSettingsUnavailable(Exception):
    """生成の判断に使う設定（pr_settings の 1 行）を読めない・行が無い・形が違う（生成を止める。503）。"""


class PrInternalError(Exception):
    """想定外の失敗（DB の障害など）。原因の例外は連鎖させない（__cause__・__context__ は None）。

    ログに書くのは境界での要約（error_summary）だけで、この例外自体は中身を持たない。
    """


class _BrandFailed(Exception):
    """1 ブランドの生成が失敗したことを表す内部の例外。

    Attributes:
        result: brand_results に書く値（'failed' / 'budget'）
    """

    def __init__(self, result: str) -> None:
        """例外を作る。

        Args:
            result: 'failed' / 'budget'

        Returns:
            なし。
        """
        # 1. 結果の種類だけを持つ
        super().__init__(result)
        self.result = result


class _StaleRun(Exception):
    """この試行が古くなった（別の試行に引き継がれた）ことを表す内部の例外。以降の処理をやめる。"""


# ---------------------------------------------------------------------------
# 共通
# ---------------------------------------------------------------------------

def today_date() -> date:
    """日本時間の今日を date で返す。

    Returns:
        今日（JST）
    """
    # 1. utils.dates.today_jst の文字列を読む
    return date.fromisoformat(today_jst())


def month_key(d: date) -> str:
    """予算を数える月（'YYYY-MM'）を返す（状態の表示用。予約の計上月は DB 関数 pr_reserve_call がその時点の日本時間で決める）。

    Args:
        d: 日本時間の日付

    Returns:
        例 '2026-12'
    """
    # 1. 年と月を 0 埋めでつなぐ
    return f'{d.year:04d}-{d.month:02d}'


def _read_settings_row() -> Optional[dict]:
    """設定（pr_settings の id = 1 の行）を読む。

    Returns:
        設定の行（無ければ None）

    Raises:
        Exception: DB の読み取りの失敗（呼び出し側で扱う）
    """
    # 1. 1 行だけ読む
    # 変数の内容: rows: 読んだ行。
    rows = admin_supabase.table('pr_settings').select('monthly_call_limit, manual_daily_limit, enabled_brands').eq('id', 1).limit(1).execute().data or []
    return rows[0] if rows and isinstance(rows[0], dict) else None


def load_settings() -> dict:
    """表示用の設定（pr_settings の 1 行）を読む。読めないときは既定値を返す。

    状態の表示（/pr/status）と試走（dry_run）だけで使う。生成するかどうかの判断には使わない
    （生成は load_settings_for_generation を使い、読めなければ止める）。

    Returns:
        {'monthly_call_limit', 'manual_daily_limit', 'enabled_brands'}
    """
    # 1. 既定値
    # 変数の内容: settings: 設定。
    settings = {
        'monthly_call_limit': PR_MONTHLY_CALL_LIMIT_DEFAULT,
        'manual_daily_limit': PR_MANUAL_DAILY_LIMIT_DEFAULT,
        'enabled_brands': list(BRAND_KEYS),
    }
    # 2. DB の値で上書きする（形の正しいものだけ）
    try:
        # 変数の内容: row: 設定の行（無ければ None）。
        row = _read_settings_row()
        if row:
            if isinstance(row.get('monthly_call_limit'), int):
                settings['monthly_call_limit'] = row['monthly_call_limit']
            if isinstance(row.get('manual_daily_limit'), int):
                settings['manual_daily_limit'] = row['manual_daily_limit']
            if isinstance(row.get('enabled_brands'), list):
                settings['enabled_brands'] = [b for b in BRAND_KEYS if b in row['enabled_brands']]
    except Exception as e:
        logger.error('広報の設定の読み取りに失敗しました: %s', error_summary(e))
    return settings


def load_settings_for_generation() -> dict:
    """生成の判断に使う設定を読む。読めない・行が無い・形が違うときは既定値を使わずに止める。

    既定値（全ブランド）で動かすと、管理者が止めたブランドまで Gemini を呼んでしまうため。

    Returns:
        {'monthly_call_limit', 'manual_daily_limit', 'enabled_brands'}

    Raises:
        PrSettingsUnavailable: 読めない・行が無い・形が違う（原因の例外は連鎖させない）
    """
    # 1. 読む（失敗は要約だけをログに書き、例外の外で止める）
    # 変数の内容: row: 設定の行、failed: 読み取りに失敗したか。
    row: Optional[dict] = None
    failed = False
    try:
        row = _read_settings_row()
    except Exception as e:
        logger.error('広報の設定の読み取りに失敗したため、生成を止めました: %s', error_summary(e))
        failed = True
    if failed:
        raise PrSettingsUnavailable()
    # 2. 行が無い・形が違うなら止める（bool は int の仲間なので除く）
    if row is None:
        logger.error('広報の設定の行が無いため、生成を止めました')
        raise PrSettingsUnavailable()
    # 変数の内容: limits_ok: 上限の 2 つが整数か。
    limits_ok = all(isinstance(row.get(k), int) and not isinstance(row.get(k), bool) for k in ('monthly_call_limit', 'manual_daily_limit'))
    if not limits_ok or not isinstance(row.get('enabled_brands'), list):
        logger.error('広報の設定の形が違うため、生成を止めました')
        raise PrSettingsUnavailable()
    # 3. 有効なブランドは知っているキーだけ（並びは BRAND_KEYS の順）
    return {
        'monthly_call_limit': row['monthly_call_limit'],
        'manual_daily_limit': row['manual_daily_limit'],
        'enabled_brands': [b for b in BRAND_KEYS if b in row['enabled_brands']],
    }


def _rpc(name: str, params: dict):
    """DB 関数を呼び、戻り値（data）を返す。

    Args:
        name: 関数名
        params: 引数

    Returns:
        関数の戻り値（jsonb は dict、boolean は bool）
    """
    # 1. supabase-py の rpc で呼ぶ
    return admin_supabase.rpc(name, params).execute().data


# ---------------------------------------------------------------------------
# 試走（dry_run）
# ---------------------------------------------------------------------------

def dry_run(target: date, settings: Optional[dict] = None) -> dict:
    """材料の件数と入力の文字数だけを返す。Gemini を呼ばず、実行枠・予算・提案の保存を一切しない（書き込みなし）。

    Args:
        target: 対象日（日本時間）
        settings: 設定（省略時は読む）

    Returns:
        {'dry_run': True, 'target_date', 'article_brand', 'brands': {ブランド: {'materials': {...}, 'input_chars'}}, 'material_errors'}
    """
    # 1. 設定と材料を読む（読み取りだけ）
    # 変数の内容: settings: 設定、ms: 材料、article_brand: 記事の日の担当ブランド。
    settings = settings or load_settings()
    ms = collect_materials(target)
    article_brand = article_brand_for(target, settings['enabled_brands'])
    # 2. ブランドごとに資料と入力を作って数える
    # 変数の内容: brands: ブランドごとの結果。
    brands: dict[str, dict] = {}
    for brand in settings['enabled_brands']:
        # 変数の内容: materials・payload・user: 材料・資料・入力。
        materials = materials_for_brand(ms, brand)
        payload = build_brand_payload(ms, brand, materials)
        user = build_user_content(build_task(brand, target.isoformat(), brand == article_brand), payload)
        brands[brand] = {
            'materials': {k: len(payload[k]) for k in ('events', 'products', 'articles', 'stockists', 'recent_topics')},
            'input_chars': len(user) + len(system_instruction_for(brand)),
        }
    return {
        'dry_run': True, 'target_date': target.isoformat(), 'article_brand': article_brand,
        'brands': brands, 'material_errors': ms.errors,
    }


# ---------------------------------------------------------------------------
# 生成の実行
# ---------------------------------------------------------------------------

@dataclass
class _RunContext:
    """1 回の試行の情報と集計。

    Attributes:
        run_id: 実行の ID
        attempt_no: 試行番号
        target: 対象日
        discard_reasons: 捨てた理由の種類 → 数
        brand_results: ブランド → 'ok' / 'failed' / 'budget' / 'disabled'
        gemini_calls: Gemini を呼んだ回数（再試行を含む）
        input_tokens・output_tokens: トークン数の合計
        errors: 失敗の要約（型名とコード・理由の種類だけ）
        proposals: 検査に通った案
    """

    run_id: str
    attempt_no: int
    target: date
    discard_reasons: dict[str, int] = field(default_factory=dict)
    brand_results: dict[str, str] = field(default_factory=dict)
    gemini_calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    errors: list[str] = field(default_factory=list)
    proposals: list[ValidatedProposal] = field(default_factory=list)

    def stats(self) -> dict:
        """pr_finish_run の p_stats を作る。

        Returns:
            dict
        """
        # 1. 重複を除いた失敗の要約をつなぎ、長さを切る
        # 変数の内容: summary: 失敗の要約。
        summary = '; '.join(dict.fromkeys(self.errors))[:_ERROR_SUMMARY_MAX] or None
        return {
            'discarded_count': sum(self.discard_reasons.values()),
            'discard_reasons': self.discard_reasons,
            'brand_results': self.brand_results,
            'gemini_calls': self.gemini_calls,
            'input_tokens': self.input_tokens,
            'output_tokens': self.output_tokens,
            'error_summary': summary,
        }


def _settle(usage_id: str, status: str, input_tokens: int = 0, output_tokens: int = 0) -> None:
    """予約した呼び出しの結果を記録する（失敗しても予約の行は「1 回」として残るので、生成は続ける）。

    Args:
        usage_id: pr_usage の ID
        status: 'succeeded' / 'failed' / 'unknown'
        input_tokens・output_tokens: トークン数

    Returns:
        なし。
    """
    # 1. DB 関数で記録する
    try:
        _rpc('pr_settle_call', {'p_usage_id': usage_id, 'p_status': status, 'p_input_tokens': input_tokens, 'p_output_tokens': output_tokens})
    except Exception as e:
        logger.error('広報の呼び出しの結果を記録できませんでした: %s', error_summary(e))


def _call_with_budget(ctx: _RunContext, brand: str, system: str, user: str) -> gemini_client.GeminiResult:
    """予算を予約してから Gemini を呼ぶ。5xx・接続の失敗のときだけ、2〜4 秒（ジッター付き）待ってから、
    もう 1 回予約して 1 回だけ再試行する（429 は再試行しない）。

    費用の数え方は変えない: 呼び出し 1 回ごとに予算を 1 回予約する（再試行したら合計 2 回と数える）。待つ間は予約しない。

    Args:
        ctx: 試行の情報
        brand: ブランドのキー
        system: システム指示
        user: 入力

    Returns:
        GeminiResult

    Raises:
        _BrandFailed: 予算が無い（'budget'）・ブランドが設定で無効・設定の行が無い（'disabled'）・呼び出しに失敗した（'failed'）
        _StaleRun: 試行が古くなった
    """
    for attempt in range(2):
        # 1. 予算の予約（DB 関数の中で、ブランドが有効かの確認・上限の確認・予約を原子的に行う）。
        #    予算を数える月は、DB 関数がその時点の日本時間で決める（対象日の月ではない。月をまたいだ呼び出しは翌月に数える）
        # 変数の内容: reserve: 予約の結果。
        reserve = _rpc('pr_reserve_call', {
            'p_run_id': ctx.run_id, 'p_attempt_no': ctx.attempt_no, 'p_brand': brand,
        })
        if not isinstance(reserve, dict) or not reserve.get('ok'):
            # 変数の内容: reason: 予約できなかった理由。
            reason = reserve.get('reason') if isinstance(reserve, dict) else None
            if reason == 'stale':
                raise _StaleRun()
            if reason in ('disabled', 'no_settings'):
                ctx.errors.append(f'brand_{reason}')
                raise _BrandFailed('disabled')
            ctx.errors.append('budget_exceeded')
            raise _BrandFailed('budget')
        # 2. Gemini を 1 回呼ぶ（DB のロックは持っていない）
        ctx.gemini_calls += 1
        try:
            # 変数の内容: result: 応答。
            result = gemini_client.generate(PR_GEMINI_API_KEY, PR_GEMINI_MODEL, system, user)
        except gemini_client.GeminiCallError as e:
            # 3. 失敗を記録し、再試行してよい失敗（5xx・接続の失敗。gemini_client が判定）の 1 回目だけ再試行する
            _settle(reserve['usage_id'], e.usage_status)
            ctx.errors.append(e.summary)
            logger.error('広報の生成で Gemini の呼び出しに失敗しました（%s）: %s', brand, e.summary)
            if e.retryable and attempt == 0:
                # 3-1. 混み合い（503 など）の直後にすぐ呼ぶと同じ失敗になりやすいので、少し待ってから再試行する。
                #      待つのは 1 回目の失敗のあとだけ（2 回目の失敗のあとは再試行しないので待たない）
                _sleep(_retry_wait_seconds())
                continue
            raise _BrandFailed('failed') from None
        # 4. 成功を記録する
        _settle(reserve['usage_id'], 'succeeded', result.input_tokens, result.output_tokens)
        ctx.input_tokens += result.input_tokens
        ctx.output_tokens += result.output_tokens
        return result
    raise _BrandFailed('failed')  # pragma: no cover - ループは必ず return か raise で終わる


def _generate_for_brand(ctx: _RunContext, ms: MaterialSet, brand: str, include_article: bool,
                        articles_only: bool = False, direction: Optional[str] = None) -> None:
    """1 ブランド分の案を作って検査し、通ったものを ctx.proposals に足す。

    Args:
        ctx: 試行の情報
        ms: 材料
        brand: ブランドのキー
        include_article: 記事の案も作るか
        articles_only: 記事の案だけを作るか（True なら SNS は作らず、記事以外の案は unexpected_channel で捨てる）
        direction: 管理者が書いた「今回書いてほしい内容」（手動だけ。ログ・pr_runs には書かない）

    Raises:
        _BrandFailed: 予算が無い・呼び出しに失敗・応答が読めない・検査に通った案が 0 件
        _StaleRun: 試行が古くなった

    Returns:
        なし。
    """
    # 1. 資料・入力を作る
    # 変数の内容: materials・payload・refs・numbers・task: 材料・資料・使える記号・書いてよい数字・作業の指定。
    materials = materials_for_brand(ms, brand)
    payload = build_brand_payload(ms, brand, materials)
    refs = visible_refs(payload, materials)
    numbers = allowed_numbers(payload)
    task = build_task(brand, ctx.target.isoformat(), include_article, articles_only=articles_only, direction=direction)
    # 2. 呼び出す
    # 変数の内容: result: 応答。
    result = _call_with_budget(ctx, brand, system_instruction_for(brand), build_user_content(task, payload))
    # 3. 応答を読む（読めなければ、そのブランドは失敗）
    try:
        # 変数の内容: items: 案の候補。
        items = parse_response(result.text)
    except ValueError as e:
        ctx.errors.append(str(e))
        raise _BrandFailed('failed') from None
    # 4. 検査して、通ったものを足し、捨てた理由を数える
    # 変数の内容: ok: 通った案、reasons: 捨てた理由の数。
    ok, reasons = validate_all(items, brand, refs, numbers, task['channels'])
    for k, v in reasons.items():
        ctx.discard_reasons[k] = ctx.discard_reasons.get(k, 0) + v
    # 5. 検査に通った案が 0 件なら、そのブランドは失敗（捨てた理由と数は上で記録済み）。
    #    成功として扱うと、cron が同じ日の再実行を「成功済み」として断ってしまうため
    if not ok:
        ctx.errors.append('no_valid_proposals')
        raise _BrandFailed('failed')
    ctx.proposals.extend(ok)


def _overall_status(brand_results: dict[str, str]) -> str:
    """ブランドごとの結果から、実行の状態を決める。

    Args:
        brand_results: ブランド → 'ok' / 'failed' / 'budget' / 'disabled'

    Returns:
        'succeeded'（全部 ok）/ 'partial'（一部 ok）/ 'failed'（ok が無い）
    """
    # 1. ok の数で決める
    # 変数の内容: ok: 成功したブランドの数。
    ok = sum(1 for v in brand_results.values() if v == 'ok')
    if brand_results and ok == len(brand_results):
        return 'succeeded'
    return 'partial' if ok else 'failed'


def _finish_failed_only(ctx: _RunContext) -> None:
    """提案を保存せず、実行を failed として閉じる（pr_finish_run の保存に失敗したときの最小限の記録）。

    Args:
        ctx: 試行の情報（errors に失敗の要約が入っている）

    Raises:
        Exception: 記録し直しにも失敗したとき（呼び出し側で 500/502 になる）

    Returns:
        なし。
    """
    # 1. 提案は空にし、状態だけ failed で記録する（試行番号の照合は DB 関数の中で行う）
    _rpc('pr_finish_run', {
        'p_run_id': ctx.run_id, 'p_attempt_no': ctx.attempt_no, 'p_status': 'failed',
        'p_stats': ctx.stats(), 'p_proposals': [],
    })


def run_generation(kind: str, target: date, *, request_id: Optional[UUID] = None,
                   brands: Optional[list[str]] = None, include_article: Optional[bool] = None,
                   articles_only: bool = False, direction: Optional[str] = None) -> dict:
    """生成を 1 回実行する（cron・手動の共通）。想定外の例外は要約だけをログに書き、PrInternalError に置き換える。

    同期処理なので、ルートからはスレッドプールで呼ぶ。

    Args:
        kind: 'cron' / 'manual'
        target: 対象日（日本時間）
        request_id: 手動のリクエスト固有 ID（cron は None）
        brands: 手動で選んだブランド（None なら有効な全ブランド。有効でないものは除く）
        include_article: 手動で記事の案も作るか（cron は None で、記事の日の担当ブランドだけが作る）
        articles_only: 手動で記事の案だけを作るか（cron では使わない。True なら include_article は見ない）
        direction: 手動で管理者が書いた「今回書いてほしい内容」（cron では使わない。保存もログ出力もしない）

    Returns:
        _run_generation の結果

    Raises:
        PrSettingsUnavailable: 設定を読めない・行が無い（生成しない）
        PrInternalError: 想定外の失敗（原因の例外は連鎖させない）
    """
    # 1. 本体を呼ぶ。決めた例外はそのまま上げる
    # 変数の内容: summary: 想定外の失敗の要約（無ければ None）。
    summary: Optional[str] = None
    try:
        return _run_generation(kind, target, request_id=request_id, brands=brands, include_article=include_article,
                               articles_only=articles_only, direction=direction)
    except (PrSettingsUnavailable, PrInternalError):
        raise
    except Exception as e:
        # 2. 想定外の失敗は要約だけを持ち出す（例外の原文・トレースバックはログに渡さない）
        summary = error_summary(e)
    # 3. except の外で、原因を連鎖させない例外にして上げる
    logger.error('広報の生成で想定外の失敗がありました: %s', summary)
    raise PrInternalError()


def _run_generation(kind: str, target: date, *, request_id: Optional[UUID] = None,
                    brands: Optional[list[str]] = None, include_article: Optional[bool] = None,
                    articles_only: bool = False, direction: Optional[str] = None) -> dict:
    """生成を 1 回実行する本体（run_generation から呼ぶ）。

    Args:
        kind: 'cron' / 'manual'
        target: 対象日（日本時間）
        request_id: 手動のリクエスト固有 ID（cron は None）
        brands: 手動で選んだブランド（None なら有効な全ブランド。有効でないものは除く）
        include_article: 手動で記事の案も作るか（cron は None で、記事の日の担当ブランドだけが作る）
        articles_only: 手動で記事の案だけを作るか（kind が 'manual' のときだけ効く。cron では常に False 扱い）
        direction: 手動で管理者が書いた「今回書いてほしい内容」（kind が 'manual' のときだけ効く。cron では常に無視）

    Returns:
        {'status', 'run_id', 'target_date', 'proposals_saved', 'discarded_count', 'discard_reasons', 'brand_results'}
        status は 'succeeded' / 'partial' / 'failed' / 'already_done' / 'in_progress' / 'duplicate' / 'limit' / 'stale' / 'no_brands'
    """
    # 1. 設定と対象のブランド（設定を読めなければ PrSettingsUnavailable で止める。既定値の全ブランドでは動かさない）
    # 変数の内容: settings: 設定、targets: 対象のブランド、base: 戻り値の共通部分。
    settings = load_settings_for_generation()
    targets = [b for b in BRAND_KEYS if b in settings['enabled_brands'] and (brands is None or b in brands)]
    base = {'target_date': target.isoformat(), 'run_id': None, 'proposals_saved': 0,
            'discarded_count': 0, 'discard_reasons': {}, 'brand_results': {}}
    if not targets:
        return {**base, 'status': 'no_brands'}
    # 2. 実行枠の確保
    # 変数の内容: claim: 確保の結果。
    claim = _rpc('pr_claim_run', {
        'p_target_date': target.isoformat(), 'p_kind': kind,
        'p_request_id': str(request_id) if request_id else None, 'p_lease_seconds': RUN_LEASE_SECONDS,
    })
    if not isinstance(claim, dict):
        raise RuntimeError('pr_claim_run returned an unexpected value')
    # 変数の内容: result: 確保の結果の種類。
    result = claim.get('result')
    if result != 'claimed':
        # 変数の内容: mapping: 確保の結果 → 戻り値の status。
        mapping = {'done': 'already_done', 'busy': 'in_progress', 'duplicate': 'duplicate', 'limit': 'limit'}
        return {**base, 'status': mapping.get(result, 'in_progress'), 'run_id': claim.get('run_id'),
                'previous_status': claim.get('status')}
    # 変数の内容: ctx: 試行の情報、article_brand: 記事を作るブランド（cron）。
    ctx = _RunContext(run_id=str(claim['run_id']), attempt_no=int(claim['attempt_no']), target=target)
    article_brand = article_brand_for(target, settings['enabled_brands']) if kind == 'cron' else None
    # 変数の内容: only_articles: 記事だけを作るか（手動だけ。cron は記事の日の決まりのまま）。
    only_articles = bool(articles_only) and kind == 'manual'
    # 変数の内容: hint: 管理者の希望（手動だけ。cron では使わない）。
    hint = direction if kind == 'manual' else None
    # 3. 材料 → ブランドごとの生成（1 ブランドの失敗は他を止めない）
    try:
        # 変数の内容: ms: 材料。
        ms = collect_materials(target)
        for brand in targets:
            # 変数の内容: with_article: このブランドで記事の案も作るか（記事だけのときは必ず作る）。
            with_article = only_articles or (bool(include_article) if kind == 'manual' else brand == article_brand)
            try:
                _generate_for_brand(ctx, ms, brand, with_article, articles_only=only_articles, direction=hint)
                ctx.brand_results[brand] = 'ok'
            except _BrandFailed as f:
                ctx.brand_results[brand] = f.result
            except _StaleRun:
                # 古い試行になったら、残りのブランドも進めない（外の except で結果を保存せずに終える）
                raise
            except Exception as e:
                # そのブランドだけの想定外の失敗（DB 関数の例外など）: そのブランドを失敗にして、次のブランドへ進む
                logger.error('広報の生成で想定外の失敗がありました（%s）: %s', brand, error_summary(e))
                ctx.errors.append(error_summary(e))
                ctx.brand_results[brand] = 'failed'
    except _StaleRun:
        # 4a. 別の試行に引き継がれた: 結果は保存しない
        logger.error('広報の生成の試行が古くなったため、結果を保存しませんでした')
        return {**base, 'status': 'stale', 'run_id': ctx.run_id}
    except Exception as e:
        # 4b. ブランドのループの外の想定外の失敗（材料の収集など）: 残りのブランドを失敗にして、実行を failed で閉じる
        logger.error('広報の生成で想定外の失敗がありました: %s', error_summary(e))
        ctx.errors.append(error_summary(e))
        for brand in targets:
            ctx.brand_results.setdefault(brand, 'failed')
    # 5. 提案の保存と実行の記録を 1 つのトランザクションで行う
    # 変数の内容: status: 実行の状態、rows: 保存する提案、saved: 保存できたか。
    status = _overall_status(ctx.brand_results)
    rows = [p.to_row(target.isoformat()) for p in ctx.proposals]
    try:
        saved = _rpc('pr_finish_run', {
            'p_run_id': ctx.run_id, 'p_attempt_no': ctx.attempt_no, 'p_status': status,
            'p_stats': ctx.stats(), 'p_proposals': rows,
        })
    except Exception as e:
        # 5a. 保存に失敗した（提案が DB の制約に合わない・DB の障害など）: 提案を付けずに failed だけを記録し直し、
        #     実行が running のまま残らないようにする。記録し直しも失敗したら例外を上げる
        #     （その場合も、期限（RUN_LEASE_SECONDS）を過ぎれば次の確保で failed になる。037 の pr_claim_run を参照）
        logger.error('広報の生成の結果を保存できませんでした: %s', error_summary(e))
        ctx.errors.append(f'finish_failed:{error_summary(e)}')
        _finish_failed_only(ctx)
        return {**base, 'status': 'failed', 'run_id': ctx.run_id, 'brand_results': ctx.brand_results}
    if saved is not True:
        logger.error('広報の生成の試行が古くなったため、結果を保存しませんでした')
        return {**base, 'status': 'stale', 'run_id': ctx.run_id}
    # 変数の内容: stats: 集計。
    stats = ctx.stats()
    return {
        **base, 'status': status, 'run_id': ctx.run_id, 'proposals_saved': len(rows),
        'discarded_count': stats['discarded_count'], 'discard_reasons': stats['discard_reasons'],
        'brand_results': ctx.brand_results,
    }


# ---------------------------------------------------------------------------
# 記事の下書き化
# ---------------------------------------------------------------------------

def build_article_content(title: str, body: str) -> str:
    """記事の提案の題・本文から、記事の本文（BlockEditor の形の JSON 文字列）を作る。

    本文のテキストを見出し（heading）と段落（text）のブロックに戻し、型・件数・長さ・余分なフィールドを確かめてから、
    配列を 1 度だけ JSON 文字列にする（frontend/src/lib/blocks.ts の serializeBlocks と同じ形）。画像・リンクのブロックは作らない。

    Args:
        title: 記事のタイトル
        body: 「## 見出し」の行と段落を空行で区切ったテキスト

    Returns:
        '[{"type": "heading", "value": "..."}, {"type": "text", "value": "..."}]' の形の文字列

    Raises:
        PrInvalidArticle: タイトルが空・長すぎる、本文が記事の形でない
    """
    # 1. タイトル
    if not title.strip() or len(title) > ARTICLE_TITLE_MAX_CHARS:
        raise PrInvalidArticle()
    # 1-1. 保存用テキスト全体の長さ（編集の上限と同じ EDIT_BODY_MAX_CHARS。見出し記号「## 」と段落の区切りも数える）。
    #      ブロックの値の合計だけで比べると、編集では超える本文が下書き化では通ってしまうため（Codex レビュー 4 回目の指摘 6）
    if len(body) > EDIT_BODY_MAX_CHARS:
        raise PrInvalidArticle()
    # 2. 本文をブロックに戻して確かめる
    # 変数の内容: blocks: ブロック。
    blocks = body_to_blocks(body)
    try:
        check_article_blocks(blocks, min_chars=1, max_chars=EDIT_BODY_MAX_CHARS)
    except Discard:
        raise PrInvalidArticle() from None
    # 3. 1 度だけ JSON 文字列にする
    return json.dumps([{'type': b['type'], 'value': b['value']} for b in blocks], ensure_ascii=False)


def make_article(proposal_id: UUID) -> dict:
    """記事の提案から、非公開の記事（下書き）を作る。同じ提案から 2 回目以降は、前に作った記事を返す。

    記事は DB 関数 pr_make_article で、提案の行ロック・記事の作成・提案への記事 ID の保存を 1 つのトランザクションで行う。
    is_published = false・published_at = NULL で作る。広報の API から記事を公開する経路は無い。

    Args:
        proposal_id: 提案の ID

    Returns:
        {'article_id': 記事の ID, 'created': 今回作ったなら True}

    Raises:
        PrNotFound: 提案が無い
        PrNotArticle: 記事の提案ではない
        PrInvalidState: 却下済みの提案
        PrInvalidArticle: 本文が記事の形でない
        PrConflict: 読んだあとに提案が変わった（別のタブで編集された など）
        PrInternalError: 想定外の失敗（原因の例外は連鎖させない）
    """
    # 1. 本体を呼ぶ。決めた例外はそのまま上げる
    # 変数の内容: summary: 想定外の失敗の要約（無ければ None）。
    summary: Optional[str] = None
    try:
        return _make_article(proposal_id)
    except (PrNotFound, PrNotArticle, PrInvalidState, PrInvalidArticle, PrConflict, PrInternalError):
        raise
    except Exception as e:
        # 2. 想定外の失敗は要約だけを持ち出す
        summary = error_summary(e)
    # 3. except の外で、原因を連鎖させない例外にして上げる
    logger.error('広報の記事の下書き化で想定外の失敗がありました: %s', summary)
    raise PrInternalError()


def _make_article(proposal_id: UUID) -> dict:
    """記事の下書き化の本体（make_article から呼ぶ）。

    読んだときの提案の updated_at（版）を DB 関数に渡し、DB 関数が行ロックを取ったあとに一致を確かめる。
    一致しなければ（読んでから作るまでの間に編集された）、古い題・本文では作らず PrConflict にする。

    Args:
        proposal_id: 提案の ID

    Returns:
        {'article_id': 記事の ID, 'created': 今回作ったなら True}

    Raises:
        PrNotFound・PrNotArticle・PrInvalidState・PrInvalidArticle・PrConflict（make_article と同じ）
        Exception: 想定外の失敗（make_article が PrInternalError に置き換える）
    """
    # 1. 提案を読む（必要な列だけ。updated_at は版の確認に使う）
    # 変数の内容: rows: 読んだ行。
    rows = admin_supabase.table('pr_proposals').select('id, channel, title, body, hashtags, status, article_id, updated_at').eq('id', str(proposal_id)).limit(1).execute().data or []
    if not rows:
        raise PrNotFound()
    # 変数の内容: p: 提案。
    p = rows[0]
    if p.get('channel') != 'article':
        raise PrNotArticle()
    if p.get('article_id'):
        return {'article_id': p['article_id'], 'created': False}
    if p.get('status') == 'rejected':
        raise PrInvalidState()
    # 2. 編集の保存（PATCH）と同じ共通の検査（validate.check_edit_with_notice）を通す。
    #    この機能より前に保存・編集された提案でも、編集と同じ決まりで記事にするため:
    #    - ハッシュタグとしての商標の使用（保存済みのタグ・題と本文に直接書いた #）は 422（日本語の理由）
    #    - 注記（揺れ・重複を含む）を除いた本体で、最低ブロック数・段落の存在・長さを確かめる（注記を本文の代わりにさせない）
    #    - 題とブロックの値に商標の語があれば（見出しをまたぐ語も含む）、正式な注記の段落を末尾に 1 回だけ付ける
    #    - 付けたあとの保存用テキスト全体で、編集と同じ上限（EDIT_BODY_MAX_CHARS・ブロック数）を確かめ、超えたら 422
    #    - 保存済みのタグは、先頭の数個に切らずに全体を共通の検査に渡す（切ってから検査すると、切った先にある商標のタグを
    #      見逃すため。Codex レビュー 5 回目の指摘 5）。記事のタグの数の上限（HASHTAG_COUNT['article']）を超えていれば、
    #      編集と同じく形の誤りとして 422 にする（生成・編集とも上限を超えて保存しないので、通常は起きない）
    #    - 記事に渡すタグは、検査で整えて返されたタグ（先頭の # を除き、重複を除いたもの）を使う
    # 変数の内容: title: 記事のタイトル、saved_tags: 保存済みのタグ（文字列で、空白だけではないもの。
    #   文字列でない値・空のタグは今までどおり除く）、tags: 検査で整えた記事のタグ、body: 注記を整えた本文、
    #   error: 検査のエラーの説明、content: 記事の本文（JSON）。
    title = p.get('title') or ''
    saved_tags = [t for t in (p.get('hashtags') or []) if isinstance(t, str) and t.strip()]
    tags, body, error = check_edit_with_notice('article', title, p.get('body') or '', saved_tags, hashtags_changed=False)
    if error:
        # 2-1. 商標の決まりの理由は日本語のまま画面に返す。それ以外（形・長さ・タグの数）は従来どおりの説明にする
        raise PrInvalidArticle(error if error in ADMIN_TRADEMARK_ERRORS else None)
    tags = tags or []
    content = build_article_content(title, body)
    # 変数の内容: expected: 読んだときの updated_at（版。無ければ確かめようがないので作らない）。
    expected = p.get('updated_at')
    if not isinstance(expected, str) or not expected:
        raise PrConflict()
    # 3. DB 関数で作る（同時に押されても 1 つだけ作られる。行ロックのあとに版が違えば P0005）
    # 変数の内容: code: DB 関数が失敗したときの PostgreSQL のエラーコード（成功なら None）、data: 関数の戻り値。
    code = None
    data = None
    try:
        data = _rpc('pr_make_article', {
            'p_proposal_id': str(proposal_id), 'p_expected_updated_at': expected,
            'p_title': p['title'], 'p_content': content, 'p_tags': tags,
        })
    except Exception as e:
        code = getattr(e, 'code', None)
        if code not in ('P0002', 'P0003', 'P0004', 'P0005'):
            raise
    # 4. 決めたエラーコードは except の外で置き換える（原因の例外を連鎖させない）
    if code == 'P0002':
        raise PrNotFound()
    if code == 'P0003':
        raise PrNotArticle()
    if code == 'P0004':
        raise PrInvalidState()
    if code == 'P0005':
        raise PrConflict()
    if not isinstance(data, dict) or not data.get('article_id'):
        raise RuntimeError('pr_make_article returned an unexpected value')
    return {'article_id': data['article_id'], 'created': bool(data.get('created'))}
