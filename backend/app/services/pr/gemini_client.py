"""広報の生成で Gemini を呼ぶ唯一の場所。

テストではこのモジュールの generate を差し替える（本物の Gemini には接続しない）。

決めごと:
- モデルは config.PR_GEMINI_MODEL（環境変数 PR_GEMINI_MODEL で固定できる。別名 '-latest' は使わない）
- 鍵は config.PR_GEMINI_API_KEY だけ（GEMINI_API_KEY には切り替えない。呼び出し側が未設定を 503 にする）
- 出力の最大トークン・構造化出力（JSON Schema）・待ち時間の上限を固定する
- SDK の内部の再試行はしない（HttpRetryOptions(attempts=1)）。再試行は runner.py が 5xx・接続の失敗のときに 1 回だけ行う。
  429（回数制限）は待っても直らないことが多く、すぐ再試行すると予算だけ使うので再試行しない
- 鍵が空なら呼ばない（SDK は空の鍵だと環境変数 GOOGLE_API_KEY / GEMINI_API_KEY＝チャット用の鍵を使ってしまうため）
  （SDK とアプリの再試行が重なると、1 回の生成で何回も課金されうるため）
- ツール（検索・関数呼び出し・URL 取得）は渡さない。AI にできるのは JSON を返すことだけ
- プロンプト・応答の本文・例外の原文・鍵はログに出さない
"""
from dataclasses import dataclass

import httpx
from google import genai
from google.genai import errors as genai_errors
from google.genai import types

from .constants import GEMINI_MAX_OUTPUT_TOKENS, GEMINI_TIMEOUT_MS
from .prompts import RESPONSE_JSON_SCHEMA

# 生成のゆらぎ（低めにして、事実から離れた文を出しにくくする）
_TEMPERATURE = 0.6
# 再試行してよい HTTP ステータス（サーバー側の一時的な失敗だけ。429 の回数制限は再試行しない）
RETRYABLE_STATUS = frozenset({500, 502, 503, 504})
# 再試行してよい通信の失敗（接続できなかった＝要求がサーバーに届いていない可能性が高いもの）。
# 読み取りの待ち時間切れ（ReadTimeout など）は、サーバーで処理されて課金された可能性があり、待ち時間も長くなるので再試行しない
RETRYABLE_TRANSPORT_ERRORS: tuple[type[Exception], ...] = (httpx.ConnectError, httpx.ConnectTimeout)


class GeminiCallError(Exception):
    """Gemini の呼び出しに失敗したことを表す例外（原文は持たない）。

    Attributes:
        retryable: 5xx・接続の失敗など、もう 1 回だけ試してよい失敗なら True（429 は False）
        usage_status: 予算の記録に書く結果（'failed' = 失敗の応答を受け取った、'unknown' = 通信が途中で切れて結果が分からない）
        summary: ログ・記録に残す要約（例外の型名と HTTP ステータスだけ。例 'ServerError(code=503)'）
    """

    def __init__(self, retryable: bool, usage_status: str, summary: str) -> None:
        """例外を作る。

        Args:
            retryable: 再試行してよいか
            usage_status: 'failed' / 'unknown'
            summary: 型名とコードだけの要約

        Returns:
            なし。
        """
        # 1. 原文は親クラスに渡さず、要約だけを持つ
        super().__init__(summary)
        self.retryable = retryable
        self.usage_status = usage_status
        self.summary = summary


@dataclass
class GeminiResult:
    """Gemini の応答のうち、使うものだけ。

    Attributes:
        text: 応答の本文（JSON の文字列のはず。空のこともある）
        input_tokens: 入力のトークン数（応答に無ければ 0）
        output_tokens: 出力のトークン数（考える過程のトークンも含む。応答に無ければ 0）
    """

    text: str
    input_tokens: int
    output_tokens: int


def _config(system_instruction: str, model: str) -> types.GenerateContentConfig:
    """生成の設定を作る（構造化出力・出力上限・再試行なし・ツールなし）。

    Args:
        system_instruction: 固定文のシステム指示
        model: モデル名（gemini-2.5-flash 系は「考える過程」を 0 にして、出力上限と費用を読みやすくする）

    Returns:
        GenerateContentConfig
    """
    # 1. 2.5 Flash 系だけ、考える過程のトークンを 0 にする（他のモデルでは 0 が使えないことがあるので付けない）
    # 変数の内容: thinking: 考える過程の設定（付けないなら None）。
    thinking = types.ThinkingConfig(thinking_budget=0) if model.startswith('gemini-2.5-flash') else None
    return types.GenerateContentConfig(
        system_instruction=system_instruction,
        temperature=_TEMPERATURE,
        max_output_tokens=GEMINI_MAX_OUTPUT_TOKENS,
        response_mime_type='application/json',
        response_json_schema=RESPONSE_JSON_SCHEMA,
        thinking_config=thinking,
        # SDK の内部の再試行を止め、待ち時間の上限を付ける（再試行は runner.py が 1 回だけ行う）
        http_options=types.HttpOptions(timeout=GEMINI_TIMEOUT_MS, retry_options=types.HttpRetryOptions(attempts=1)),
    )


def _tokens(response) -> tuple[int, int]:
    """応答からトークン数を取り出す（無ければ 0）。

    Args:
        response: generate_content の応答

    Returns:
        (入力のトークン数, 出力のトークン数)
    """
    # 1. usage_metadata の数を取り出す。出力には考える過程のトークンも足す
    # 変数の内容: meta: 応答のトークン数の情報。
    meta = getattr(response, 'usage_metadata', None)

    def n(name: str) -> int:
        """整数の項目だけを取り出す。

        Args:
            name: 項目名

        Returns:
            整数（無い・整数でなければ 0）
        """
        # 1. 整数なら返す
        v = getattr(meta, name, None)
        return v if isinstance(v, int) and v >= 0 else 0

    return n('prompt_token_count'), n('candidates_token_count') + n('thoughts_token_count')


def generate(api_key: str, model: str, system_instruction: str, user_content: str) -> GeminiResult:
    """Gemini に 1 回だけ問い合わせ、JSON の応答を返す（再試行はしない）。

    Args:
        api_key: PR_GEMINI_API_KEY の値（空は呼び出し側で弾く）
        model: モデル名
        system_instruction: 固定文のシステム指示
        user_content: 固定文 + task + 区切られた資料の JSON

    Returns:
        GeminiResult

    Raises:
        GeminiCallError: 呼び出しに失敗したとき・鍵が空のとき（原文は持たず、型名とコードだけ）
    """
    # 1. 鍵が空なら呼ばない（SDK が環境変数のチャット用の鍵に切り替えるのを防ぐ。予算の記録上は失敗 1 回）
    if not api_key:
        raise GeminiCallError(False, 'failed', 'NoApiKey')
    # 2. クライアントを作る（SDK の既定の再試行は使わない）
    try:
        # 変数の内容: client: Gemini のクライアント。
        client = genai.Client(api_key=api_key, http_options=types.HttpOptions(retry_options=types.HttpRetryOptions(attempts=1)))
        # 3. 1 回だけ呼ぶ
        # 変数の内容: response: 応答。
        response = client.models.generate_content(
            model=model, contents=user_content, config=_config(system_instruction, model),
        )
    except genai_errors.APIError as e:
        # 4a. HTTP の失敗の応答を受け取った（5xx だけ再試行してよい。429 は再試行しない）
        # 変数の内容: code: HTTP ステータス。
        code = getattr(e, 'code', None)
        raise GeminiCallError(code in RETRYABLE_STATUS, 'failed', f'{type(e).__name__}(code={code})') from None
    except RETRYABLE_TRANSPORT_ERRORS as e:
        # 4b. 接続できなかった（1 回だけ再試行してよい。届いたかは分からないので結果は unknown として 1 回と数える）
        raise GeminiCallError(True, 'unknown', type(e).__name__) from None
    except Exception as e:
        # 4c. 通信の途中で切れた・待ち時間を過ぎたなど、結果が分からない（費用がかかった可能性があるので 1 回と数え、再試行しない）
        raise GeminiCallError(False, 'unknown', type(e).__name__) from None
    # 5. 本文とトークン数を取り出す（安全性の理由などで本文が無いときは空文字）
    try:
        # 変数の内容: text: 応答の本文。
        text = response.text or ''
    except Exception:
        text = ''
    # 変数の内容: input_tokens・output_tokens: トークン数。
    input_tokens, output_tokens = _tokens(response)
    return GeminiResult(text=text, input_tokens=input_tokens, output_tokens=output_tokens)
