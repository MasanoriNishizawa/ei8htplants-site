"""Google アナリティクス 4（GA4）のデータを Data API で読み出すモジュール（読み取り専用）。

- 接続には Google Cloud のサービスアカウントの鍵（JSON）を使う
- 設定は環境変数で渡す。ローカルではリポジトリ直下の .env、Streamlit Community Cloud では Secrets に書く
    GA_PROPERTY_ID=123456789                         … GA4 の「プロパティ ID」（数字。測定 ID の G-… ではない）
    鍵は次のどちらかで渡す（両方あれば GA_CREDENTIALS_JSON を優先する）
    GA_CREDENTIALS=/Users/…/ga-service-account.json   … 鍵ファイルの場所（ローカル向け。リポジトリの外に置くこと）
    GA_CREDENTIALS_JSON={"type": "service_account", …} … 鍵ファイルの中身そのもの（ファイルを置けない Community Cloud 向け）
- 鍵の中身は画面にもログにも出さない。エラーメッセージにも中身は含めない
- 鍵の中身は st.cache_data の引数に渡さない（キャッシュのキーに秘密が入らないよう、
  キャッシュ関数には「どこから鍵を読むか」の目印だけを渡し、中身は通信の直前に環境変数から読む）
- 権限は読み取り専用（analytics.readonly）だけを要求する
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path

import pandas as pd
import streamlit as st
from dotenv import load_dotenv

from .data import ENV_PATH

# GA の設定（GA_PROPERTY_ID など）を os.getenv で読む前に、リポジトリ直下の .env を読み込んでおく。
# すでに環境変数にある値（Community Cloud の Secrets など）は上書きしない。.env が無ければ何もしない
load_dotenv(ENV_PATH)

# GA のレポートを取り直すまでのキャッシュ時間（秒）。GA の集計は数時間遅れて反映されるので、
# Supabase のデータ（lib/data.py の CACHE_TTL）より長い1時間にして、API の呼び出し回数を減らす
GA_CACHE_TTL = 60 * 60

# 1回のレポートで取る行数の既定値（Data API の limit）
DEFAULT_REPORT_LIMIT = 1000

# 読み取り専用の権限
SCOPES = ["https://www.googleapis.com/auth/analytics.readonly"]

# 鍵の中身（JSON 文字列）を入れる環境変数の名前
CREDENTIALS_JSON_ENV = "GA_CREDENTIALS_JSON"

# 鍵を GA_CREDENTIALS_JSON から読むことを表す目印。鍵ファイルの場所の代わりに run_report へ渡す
# （ファイルの場所としては使わない書き方にして、取り違えないようにしている）
JSON_CREDENTIALS_REF = "env:GA_CREDENTIALS_JSON"

# サービスアカウントの鍵に必ず入っている項目（google-auth が接続に使うもの）
REQUIRED_KEY_FIELDS = ("client_email", "private_key", "token_uri")


class CredentialsError(ValueError):
    """GA_CREDENTIALS_JSON の中身が鍵として読めないときの例外。メッセージに鍵の中身は含めない。"""


@dataclass
class GaConfig:
    """GA への接続設定。

    Attributes:
        property_id: GA4 のプロパティ ID（数字）
        credentials_path: サービスアカウントの鍵ファイルの場所。鍵を GA_CREDENTIALS_JSON で渡すときは None
    """

    property_id: str
    credentials_path: Path | None = None

    @property
    def credentials_ref(self) -> str:
        """run_report に渡す「鍵をどこから読むか」の目印（秘密の値は含まない）。

        Returns:
            鍵ファイルの場所、または JSON_CREDENTIALS_REF
        """
        return str(self.credentials_path) if self.credentials_path is not None else JSON_CREDENTIALS_REF


def parse_credentials_json(text: str) -> dict:
    """GA_CREDENTIALS_JSON の文字列を、サービスアカウントの鍵の辞書にする。

    Secrets（TOML）で三重のダブルクォートを使うと、private_key の「\\n」が本物の改行に変わってしまうため、
    文字列の中の改行も受け付ける（json.loads の strict=False）。本物の改行も PEM の区切りとしてそのまま使える。

    Args:
        text: 鍵ファイルの中身（JSON 文字列）

    Returns:
        鍵の辞書（service_account.Credentials.from_service_account_info に渡せる形）

    Raises:
        CredentialsError: JSON として読めない・オブジェクトでない・種類が違う・必要な項目が無いとき
            （メッセージに鍵の中身は含めない）
    """
    # 1. JSON として読む。読めないときは位置だけを伝える（中身は出さない。元の例外もつなげない）
    try:
        # 変数の内容: info: JSON から読み取ったサービスアカウント設定。
        info = json.loads(text, strict=False)
    except json.JSONDecodeError as e:
        # e: 認証情報JSONを解析できなかった理由を持つ例外。
        raise CredentialsError(
            f"{CREDENTIALS_JSON_ENV} を JSON として読めません（{e.lineno} 行 {e.colno} 文字目付近）。"
            "鍵ファイルの中身をそのまま貼り付けてください（Secrets では ''' で囲む）。"
        ) from None
    # 2. 鍵ファイルは { … } のオブジェクトのはず
    if not isinstance(info, dict):
        raise CredentialsError(f"{CREDENTIALS_JSON_ENV} の中身がサービスアカウントの鍵の形（{{ … }}）ではありません。")
    # 3. 種類と必要な項目があるか（足りない項目の名前だけを伝える）
    if info.get("type", "service_account") != "service_account":
        raise CredentialsError(f"{CREDENTIALS_JSON_ENV} はサービスアカウントの鍵ではありません（type が service_account でない）。")
    # 変数の内容: missing: 設定に不足している必須項目名。
    missing = [k for k in REQUIRED_KEY_FIELDS if not info.get(k)]
    if missing:
        raise CredentialsError(f"{CREDENTIALS_JSON_ENV} に必要な項目がありません: {', '.join(missing)}")
    return info


def ga_config() -> tuple[GaConfig | None, str | None]:
    """環境変数（ローカルでは .env、公開時は Secrets）から GA の接続設定を読み、足りないものがあれば理由を返す。

    Returns:
        (設定, None) または (None, 足りないものの説明)
    """
    # 1. プロパティ ID は数字だけ（測定 ID「G-…」と取り違えやすいので確認する）
    # pid: 環境変数から読み込んだGA4プロパティID。
    pid = os.getenv("GA_PROPERTY_ID", "").strip()
    # 変数の内容: cred: サービスアカウント鍵ファイルの場所。
    cred = os.getenv("GA_CREDENTIALS", "").strip()
    # 変数の内容: cred_json: 環境変数に設定された鍵 JSON。
    cred_json = os.getenv(CREDENTIALS_JSON_ENV, "").strip()
    if not pid:
        return None, "GA_PROPERTY_ID が設定されていません（ローカルは .env、公開時は Secrets に入れてください）。"
    if pid.upper().startswith("G-"):
        return None, "GA_PROPERTY_ID に測定 ID（G-…）が入っています。数字の「プロパティ ID」を入れてください。"
    if not pid.isdigit():
        return None, "GA_PROPERTY_ID は数字だけで入れてください。"
    # 2. 鍵の中身（GA_CREDENTIALS_JSON）があればそちらを優先し、鍵として読めるかだけ確かめる
    if cred_json:
        try:
            parse_credentials_json(cred_json)
        except CredentialsError as e:
            # e: GA接続に必要な認証情報の検証エラー。
            return None, str(e)
        return GaConfig(property_id=pid), None
    # 3. 鍵ファイルの場所（GA_CREDENTIALS）があり、ファイルが実在するか
    if not cred:
        return None, (
            "GA の鍵が設定されていません。GA_CREDENTIALS（鍵ファイルの場所）または "
            "GA_CREDENTIALS_JSON（鍵の中身）を設定してください。"
        )
    # 変数の内容: path: 展開後の鍵ファイルのパス。
    path = Path(cred).expanduser()
    if not path.is_file():
        return None, "GA_CREDENTIALS に書いた場所に鍵ファイルが見つかりません。"
    return GaConfig(property_id=pid, credentials_path=path), None


def load_credentials(credentials_ref: str):
    """「鍵をどこから読むか」の目印から、読み取り専用の権限を持つ認証情報を作る。

    鍵の中身はここで初めて環境変数から読む（キャッシュ関数の引数には入れない）。

    Args:
        credentials_ref: GaConfig.credentials_ref の値（鍵ファイルの場所、または JSON_CREDENTIALS_REF）

    Returns:
        google.oauth2.service_account.Credentials

    Raises:
        CredentialsError: GA_CREDENTIALS_JSON が鍵として読めないとき
    """
    from google.oauth2 import service_account

    # 1. GA_CREDENTIALS_JSON 方式なら、環境変数の中身を辞書にして使う
    if credentials_ref == JSON_CREDENTIALS_REF:
        # 変数の内容: info: JSON から読み取ったサービスアカウント設定。
        info = parse_credentials_json(os.getenv(CREDENTIALS_JSON_ENV, ""))
        return service_account.Credentials.from_service_account_info(info, scopes=SCOPES)
    # 2. それ以外は鍵ファイルの場所として読む
    return service_account.Credentials.from_service_account_file(credentials_ref, scopes=SCOPES)


def _client(credentials_ref: str):
    """Data API のクライアントを作る（読み取り専用の権限で）。

    Args:
        credentials_ref: GaConfig.credentials_ref の値

    Returns:
        BetaAnalyticsDataClient
    """
    from google.analytics.data_v1beta import BetaAnalyticsDataClient

    return BetaAnalyticsDataClient(credentials=load_credentials(credentials_ref))


def response_to_frame(response, dimensions: list[str], metrics: list[str]) -> pd.DataFrame:
    """Data API の応答を DataFrame にする。

    Args:
        response: RunReportResponse（rows[].dimension_values / metric_values を持つもの）
        dimensions: 取得したディメンション名（列名になる）
        metrics: 取得した指標名（列名になる。数値に変換する）

    Returns:
        1行1組み合わせの表。date ディメンションは日付型にする
    """
    # 1. 行ごとにディメンションと指標の値を取り出す
    # rows: GA応答の各行をディメンション名・指標値の辞書へ変換した一覧。
    rows = [
        [d.value for d in r.dimension_values] + [m.value for m in r.metric_values]
        for r in response.rows
    ]
    # 変数の内容: df: GA 応答のディメンション・指標を列にした DataFrame。
    df = pd.DataFrame(rows, columns=dimensions + metrics)
    # 2. 指標は数値、日付は日付型にする
    for m in metrics:
        df[m] = pd.to_numeric(df[m], errors="coerce").fillna(0)
    if "date" in df.columns:
        df["date"] = pd.to_datetime(df["date"], format="%Y%m%d", errors="coerce")
    return df


@st.cache_data(ttl=GA_CACHE_TTL, show_spinner="Google アナリティクスのデータを読み込んでいます…")
def run_report(
    property_id: str,
    credentials_ref: str,
    dimensions: tuple[str, ...],
    metrics: tuple[str, ...],
    start: str,
    end: str = "today",
    order_by_metric: str | None = None,
    limit: int = DEFAULT_REPORT_LIMIT,
    event_names: tuple[str, ...] | None = None,
    currency_code: str | None = None,
) -> pd.DataFrame:
    """GA4 のレポートを1つ取得する（キャッシュあり）。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印（GaConfig.credentials_ref）。
            キャッシュのキーになるため、鍵の中身ではなく場所・目印だけを渡す
        dimensions: ディメンション名（例: ("pagePath",)）
        metrics: 指標名（例: ("screenPageViews",)）
        start: 開始日（"28daysAgo" や "2026-10-01"）
        end: 終了日
        order_by_metric: 多い順に並べる指標名（None なら並べ替えない）
        limit: 最大行数
        event_names: 指定すると、このイベント名（eventName）の行だけを GA 側で絞って取る（タプルにするのはキャッシュのキーにするため）
        currency_code: 金額の指標を換算する通貨（"JPY" など）。None なら GA の既定

    Returns:
        response_to_frame の結果
    """
    from google.analytics.data_v1beta.types import (
        DateRange, Dimension, Filter, FilterExpression, Metric, OrderBy, RunReportRequest,
    )

    # 1. 取得する項目・期間・並び順・行数を指定したリクエストを作る
    # request: 取得期間・項目・順序・件数を指定したGA4レポート要求。
    request = RunReportRequest(
        property=f"properties/{property_id}",
        dimensions=[Dimension(name=d) for d in dimensions],
        metrics=[Metric(name=m) for m in metrics],
        date_ranges=[DateRange(start_date=start, end_date=end)],
        order_bys=[OrderBy(metric=OrderBy.MetricOrderBy(metric_name=order_by_metric), desc=True)]
        if order_by_metric
        else [],
        limit=limit,
    )
    # 1-2. イベント名の絞り込み（GA 側で絞るので、行数の上限で必要な行が抜けない）
    if event_names:
        request.dimension_filter = FilterExpression(
            filter=Filter(
                field_name="eventName",
                in_list_filter=Filter.InListFilter(values=list(event_names)),
            )
        )
    # 1-3. 金額の通貨
    if currency_code:
        request.currency_code = currency_code
    # 2. 読み取り専用の権限で送り、応答を表にする
    # response: GA4 Data APIから返されたレポート応答。
    response = _client(credentials_ref).run_report(request)
    return response_to_frame(response, list(dimensions), list(metrics))


def label_paths(paths: pd.Series, events: pd.DataFrame, products: pd.DataFrame) -> pd.Series:
    """URL のパスを、わかりやすい名前に置き換える（イベント・商品の詳細ページは名前にする）。

    Args:
        paths: pagePath の列（例: "/events/xxxx"）
        events: events テーブル（id, name）
        products: products テーブル（id, name）

    Returns:
        表示用の名前の列（置き換えられないパスはそのまま）
    """
    # 1. よく見られる固定ページの名前
    # fixed: GAの固定ページパスを画面表示用の名称へ置き換える対応表。
    fixed = {
        "/": "トップ", "/events": "イベント一覧", "/gallery": "ギャラリー", "/concept": "コンセプト",
        "/contact": "お問い合わせ", "/stockists": "取扱店", "/collaborations": "コラボ", "/media": "メディア",
        "/ei8htplants": "ei8ht plants", "/habitatoides": "Habitat Oides", "/habitatoides/workshop": "WS（Habitat Oides）",
        "/hue": "HUE", "/workshop": "ワークショップ", "/reserve": "WS 予約", "/cancel": "予約キャンセル", "/shop": "ショップ", "/journal": "ジャーナル",
        "/checkout": "購入手続き", "/order/complete": "注文完了", "/chat": "AI チャット", "/legal": "特定商取引法",
        "/privacy": "プライバシーポリシー",
    }
    # イベント詳細の URL は slug があれば slug、なければ ID なので両方で引けるようにする
    # event_names: イベントのslugとIDを表示名へ引く対応表。
    event_names: dict[str, str] = {}
    if not events.empty:
        event_names.update(zip(events["id"].astype(str), events["name"]))
        if "slug" in events.columns:
            event_names.update({str(k): v for k, v in zip(events["slug"], events["name"]) if isinstance(k, str) and k})
    # 変数の内容: product_names: 商品 ID から商品名を引く対応表。
    product_names = dict(zip(products["id"].astype(str), products["name"])) if not products.empty else {}

    def one(path: str) -> str:
        """1つのパスを表示用の名前にする。

        Args:
            path: pagePath の値

        Returns:
            表示用の名前（置き換えられないときはクエリを外したパス）
        """
        # 2. クエリは外して判定する
        # p: クエリと末尾スラッシュを除いた正規化済みページパス。
        p = path.split("?")[0].rstrip("/") or "/"
        if p in fixed:
            return fixed[p]
        # 3. 詳細ページは ID から名前を引く
        # prefix / names / kind: 詳細ページのURL接頭辞、名前対応表、表示対象の種類。
        for prefix, names, kind in (("/events/", event_names, "イベント"), ("/shop/", product_names, "商品")):
            if p.startswith(prefix):
                # 変数の内容: key: 詳細ページのパスから切り出したイベントまたは商品識別子。
                key = p[len(prefix):]
                return f"{kind}：{names[key].strip()}" if key in names else p
        return p

    return paths.map(one)


# 計測しているサイトのホスト名と、画面に出すサイト名。公式サイトは名前を付けず、ブランド専用ドメインだけ頭に付ける
SITE_BY_HOST: dict[str, str] = {
    "ei8htplants.com": "", "www.ei8htplants.com": "",
    "habitatoides.com": "Habitat Oides", "www.habitatoides.com": "Habitat Oides",
    "huebyei8htplants.com": "HUE", "www.huebyei8htplants.com": "HUE",
}

# 公式サイトのページのパスの先頭に付く印（2026 年に付けた。以前のデータには無いので、あってもなくても同じページとして数える）
OFFICIAL_PREFIX = "/official"


def normalize_page(hosts: pd.Series, paths: pd.Series) -> tuple[pd.Series, pd.Series]:
    """ホスト名とパスから、サイト名と「公式の印を外したパス」を作る。

    1. ホスト名からサイト名を引く（公式サイトは空文字、ブランド専用ドメインはブランド名、知らないホストはホスト名そのもの）
    2. 公式サイトのホストのときだけ、パスの先頭の /official を外す（/official/reserve → /reserve。/official だけなら /）
    3. ブランド専用ドメインのパスは、そのまま（/workshop など）

    Args:
        hosts: hostName の列
        paths: pagePath の列

    Returns:
        (サイト名の列, 正規化したパスの列)
    """
    # 1. ホスト名 → サイト名
    # sites: 各行のサイト名（公式は空文字）。
    sites = hosts.map(lambda h: SITE_BY_HOST.get(h, h))

    def strip(host: str, path: str) -> str:
        """公式サイトのパスから先頭の /official を外す。

        Args:
            host: hostName の値
            path: pagePath の値

        Returns:
            外した後のパス（公式以外のホスト、印の無いパスはそのまま）
        """
        # 2. 公式サイトのホストだけ、先頭の印を外す（/officialx のような別のパスは外さない）
        if SITE_BY_HOST.get(host) != "":
            return path
        head, sep, query = path.partition("?")
        if head == OFFICIAL_PREFIX or head.startswith(OFFICIAL_PREFIX + "/"):
            head = head[len(OFFICIAL_PREFIX):] or "/"
        return head + sep + query

    return sites, pd.Series([strip(h, p) for h, p in zip(hosts, paths)], index=paths.index)


def label_pages(hosts: pd.Series, paths: pd.Series, events: pd.DataFrame, products: pd.DataFrame) -> pd.Series:
    """ホスト名とパスから、サイトごとに区別した表示名を作る（公式の「トップ」とブランドのトップを混ぜない）。

    Args:
        hosts: hostName の列
        paths: pagePath の列
        events: events テーブル（id, name）
        products: products テーブル（id, name）

    Returns:
        表示用の名前の列。公式サイトは「トップ」、ブランド専用ドメインは「Habitat Oides：トップ」のように頭にサイト名を付ける
    """
    # 1. サイト名と、公式の印を外したパスを作る
    sites, norm = normalize_page(hosts, paths)
    # 2. パスを表示名にする（イベント・商品の詳細は名前に置き換える）
    names = label_paths(norm, events, products)
    # 3. 公式以外のサイトには頭にサイト名を付ける
    return pd.Series([f"{site}：{name}" if site else name for site, name in zip(sites, names)], index=paths.index)


# ======================================================================== 購入の流れ（e コマースイベント）

# 購入の流れの段階（公開ショップが GA4 に送るイベント名, 画面に出す日本語名）。前の段階から順に並べる
FUNNEL_STAGES: tuple[tuple[str, str], ...] = (
    ("view_item_list", "商品一覧を見た"),
    ("view_item", "商品ページを見た"),
    ("add_to_cart", "カートに入れた"),
    ("begin_checkout", "購入手続きを始めた"),
    ("purchase", "購入した"),
)

# イベント別・参照元別のレポートで取る最大行数（イベントの種類は少ないので、既定の行数で足りる）
FUNNEL_REPORT_LIMIT = 1000

# 購入の売上を取るときの通貨（ショップは円）
REVENUE_CURRENCY = "JPY"

# 参照元別のレポートで絞り込むイベント名（商品ページを見た・購入した）。GA 側で絞る
SOURCE_EVENTS: tuple[str, ...] = ("view_item", "purchase")

# 参照元別のレポートで取る最大行数（参照元 × 2 イベント。参照元が多くても抜けないよう十分大きくする）
SOURCE_REPORT_LIMIT = 10000


def fetch_event_counts(
    property_id: str, credentials_ref: str, start: str, end: str = "today"
) -> pd.DataFrame:
    """期間内の購入の流れのイベントごとに「人数」と「回数」を取る（読み取りのみ）。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印（GaConfig.credentials_ref）
        start: 開始日（"28daysAgo" や "2026-12-20"）
        end: 終了日

    Returns:
        FUNNEL_STAGES の全イベントを1行ずつ持つ表（列: eventName, totalUsers, eventCount）。
        GA に1件も無いイベントは 0 の行で補う。

    Raises:
        GA に接続できないときなど run_report の例外をそのまま送る（呼び出し側で受け止める）
    """
    # 1. イベント名ごとの人数（totalUsers）と回数（eventCount）を取る
    # df: GA から取った、全イベントの人数・回数の表。
    df = run_report(
        property_id, credentials_ref, ("eventName",), ("totalUsers", "eventCount"), start, end,
        None, FUNNEL_REPORT_LIMIT,
    )
    # 2. 購入の流れのイベントだけに絞り、1件も無かったイベントは 0 で補って段階の順に並べる
    # names: 段階の順に並べたイベント名。
    names = [name for name, _ in FUNNEL_STAGES]
    # counts: イベント名を行名にした人数・回数の表（同じ名前が複数あっても合算する）。
    counts = df[df["eventName"].isin(names)].groupby("eventName")[["totalUsers", "eventCount"]].sum()
    counts = counts.reindex(names, fill_value=0).fillna(0)
    return counts.rename_axis("eventName").reset_index()


def fetch_source_funnel(
    property_id: str, credentials_ref: str, start: str, end: str = "today"
) -> pd.DataFrame:
    """参照元（sessionSource）ごとの、商品ページを見た人数と購入した人数を取る（読み取りのみ）。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印
        start: 開始日
        end: 終了日

    Returns:
        列 sessionSource・view_item・purchase（各人数 totalUsers）の表。購入した人数の多い順
        （同数なら商品ページを見た人数の多い順）。該当が無ければ空の表（列は保つ）。

    Raises:
        run_report の例外をそのまま送る
    """
    # 1. 参照元とイベント名の組み合わせごとの人数を取る
    # df: 参照元×イベント名ごとの人数の表。
    df = run_report(
        property_id, credentials_ref, ("sessionSource", "eventName"), ("totalUsers",), start, end,
        "totalUsers", SOURCE_REPORT_LIMIT, SOURCE_EVENTS,
    )
    # 2. 参照元を行・イベントを列にする（イベントの絞り込みは GA 側で済んでいる）
    # table: 参照元ごとに view_item・purchase の人数を横に並べた表。
    table = df.pivot_table(index="sessionSource", columns="eventName", values="totalUsers", aggfunc="sum",
                           fill_value=0)
    table = table.reindex(columns=["view_item", "purchase"], fill_value=0)
    table = table.sort_values(["purchase", "view_item"], ascending=False).reset_index()
    table.columns.name = None
    return table


def fetch_purchase_revenue(
    property_id: str, credentials_ref: str, start: str, end: str = "today"
) -> float:
    """期間内の購入の売上の合計（purchaseRevenue。purchase イベントの value の合計）を取る。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印
        start: 開始日
        end: 終了日

    Returns:
        売上の合計（円）。データが無ければ 0.0

    Raises:
        run_report の例外をそのまま送る
    """
    # 1. ディメンション無しで期間全体の合計を1行で取る
    # df: 期間全体の購入の売上の表。
    df = run_report(property_id, credentials_ref, (), ("purchaseRevenue",), start, end, None, 1,
                    None, REVENUE_CURRENCY)
    # 2. 行が無い（購入ゼロ）ときは 0 にする
    return float(df["purchaseRevenue"].iloc[0]) if len(df) else 0.0


# ======================================================================== 商品ごとの数字（閲覧・カート・購入・お気に入り）

# 商品ごとに取る項目別の指標（GA4 の「アイテム」単位の指標。数量の合計で数える）
#   itemsViewed: 商品ページを見た回数（view_item の数量。商品ページは1回の表示で数量1）
#   itemsAddedToCart: カートに入れた数量（add_to_cart）
#   itemsCheckedOut: 購入手続きに進んだ数量（begin_checkout）
#   itemsPurchased: 購入された数量（purchase）
#   itemRevenue: その商品の購入金額の合計（円）
ITEM_METRICS: tuple[str, ...] = ("itemsViewed", "itemsAddedToCart", "itemsCheckedOut", "itemsPurchased", "itemRevenue")

# 商品ごとのレポートのディメンション（商品 ID と、送ったときの商品名）
ITEM_DIMENSIONS: tuple[str, ...] = ("itemId", "itemName")

# 商品ごとのレポートで取る最大行数（商品 × 商品名の組み合わせ。名前を変えた商品は複数行になる）
ITEM_REPORT_LIMIT = 10000

# お気に入りの付け外しで公開ショップが送るイベント名（付けた・外した）
FAVORITE_ADD_EVENT = "add_to_wishlist"
FAVORITE_REMOVE_EVENT = "remove_from_wishlist"

# お気に入りのイベントに付けた商品 ID のパラメータを、GA で読むときの名前。
# GA の管理画面で「イベントスコープのカスタム ディメンション（パラメータ名 product_id）」を登録して初めて読める
FAVORITE_PRODUCT_DIMENSION = "customEvent:product_id"


def fetch_item_metrics(
    property_id: str, credentials_ref: str, start: str, end: str = "today"
) -> pd.DataFrame:
    """商品ごとの閲覧・カート・購入手続き・購入の数量と購入金額を取る（読み取りのみ）。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印
        start: 開始日
        end: 終了日

    Returns:
        列 itemId・itemName・ITEM_METRICS の表（商品 ID ごとに1行。名前を変えた商品は合算し、
        商品名は最も閲覧の多かった名前を使う）。データが無ければ空の表（列は保つ）

    Raises:
        run_report の例外をそのまま送る
    """
    # 1. 商品 ID・商品名ごとの数量を取る（金額は円で換算する）
    # df: 商品 ID × 商品名ごとの指標の表。
    df = run_report(
        property_id, credentials_ref, ITEM_DIMENSIONS, ITEM_METRICS, start, end,
        "itemsViewed", ITEM_REPORT_LIMIT, None, REVENUE_CURRENCY,
    )
    if df.empty:
        return pd.DataFrame(columns=[*ITEM_DIMENSIONS, *ITEM_METRICS])
    # 2. GA が商品 ID を持たない行（"(not set)"）は除く
    df = df[df["itemId"].astype(str).str.strip().ne("") & df["itemId"].ne("(not set)")]
    # 3. 商品 ID ごとに合算する。商品名は、閲覧の多い順に並べた先頭（最も見られた名前）を使う
    # names: 商品 ID → 代表の商品名。
    names = df.sort_values("itemsViewed", ascending=False).drop_duplicates("itemId").set_index("itemId")["itemName"]
    # sums: 商品 ID ごとの指標の合計。
    sums = df.groupby("itemId")[list(ITEM_METRICS)].sum()
    sums.insert(0, "itemName", names.reindex(sums.index))
    return sums.reset_index()


def fetch_favorite_counts(
    property_id: str, credentials_ref: str, start: str, end: str = "today"
) -> pd.DataFrame:
    """商品ごとの、お気に入りに付けた回数と外した回数を取る（読み取りのみ）。

    GA の管理画面でカスタム ディメンション product_id を登録していないと、GA がエラーを返す
    （呼び出し側で受け止めて、登録の手順を出す）。

    Args:
        property_id: プロパティ ID
        credentials_ref: 鍵をどこから読むかの目印
        start: 開始日
        end: 終了日

    Returns:
        列 product_id・added・removed の表（商品 ID ごとに1行）。データが無ければ空の表（列は保つ）

    Raises:
        run_report の例外をそのまま送る（カスタム ディメンション未登録のときも）
    """
    # 1. 商品 ID のパラメータ × イベント名ごとの回数を、お気に入りの2つのイベントに絞って取る
    # df: 商品 ID × イベント名ごとの回数の表。
    df = run_report(
        property_id, credentials_ref, (FAVORITE_PRODUCT_DIMENSION, "eventName"), ("eventCount",), start, end,
        "eventCount", ITEM_REPORT_LIMIT, (FAVORITE_ADD_EVENT, FAVORITE_REMOVE_EVENT),
    )
    # columns: 返す表の列。
    columns = ["product_id", "added", "removed"]
    if df.empty:
        return pd.DataFrame(columns=columns)
    # 2. 商品 ID の無い行（登録前に送られたイベントなど "(not set)"）は除く
    df = df.rename(columns={FAVORITE_PRODUCT_DIMENSION: "product_id"})
    df = df[df["product_id"].astype(str).str.strip().ne("") & df["product_id"].ne("(not set)")]
    # 3. 商品 ID を行、付けた・外したを列にする
    # table: 商品 ID ごとの付けた回数・外した回数。
    table = df.pivot_table(index="product_id", columns="eventName", values="eventCount", aggfunc="sum", fill_value=0)
    table = table.reindex(columns=[FAVORITE_ADD_EVENT, FAVORITE_REMOVE_EVENT], fill_value=0)
    table = table.rename(columns={FAVORITE_ADD_EVENT: "added", FAVORITE_REMOVE_EVENT: "removed"}).reset_index()
    table.columns.name = None
    return table[columns]
