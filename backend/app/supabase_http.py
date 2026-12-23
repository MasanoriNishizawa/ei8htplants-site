"""Supabase への通信を切れにくくするための httpx の部品と、それを使う Supabase クライアントを作るモジュール。

背景（本番で起きたこと）:
    Render の本番で、Supabase への問い合わせがときどき httpx.RemoteProtocolError で失敗し、
    admin_users の確認・ポイントの設定・概要などの読み取りが 503 になった。もう一度送ると通る。

原因の見立て（supabase==2.16.0 / postgrest==1.1.1 / storage3==0.12.1 / gotrue==2.12.4 /
httpx==0.28.1 / httpcore==1.0.9 のソースで確認）:
    1. postgrest・storage3・gotrue は、何も指定しないと httpx.Client(http2=True) を自分で作り、
       プロセスが終わるまで使い回す。
    2. httpcore の HTTP/2 の接続は「使っていない間に相手が接続を閉じたか」を確かめず、
       時間（keepalive_expiry）だけで期限切れを決める（httpcore/_sync/http2.py の has_expired）。
       相手（Supabase の前段）や途中の機器が接続を閉じたり GOAWAY を送ったりした後でも、
       その接続に要求を流してしまい、RemoteProtocolError になる。HTTP/2 は 1 本の接続に
       複数の要求を載せるので、同時に送った要求がまとめて失敗する（本番のログで、設定と概要が
       同時に 503 になっているのと合う）。
    3. HTTP/1.1 の接続は、使っていない接続のソケットが読める状態（= 相手が閉じた）なら
       再利用しない（httpcore/_sync/http11.py の has_expired）。そのため HTTP/1.1 にするだけで、
       閉じられた接続を使い回す失敗の多くを防げる。

このモジュールの対策:
    1. HTTP/2 をやめて HTTP/1.1 にする（上の 3 の確認が効くようにする）。
    2. 使っていない接続を持っておく時間（keepalive_expiry）を短めに明示する。
    3. 接続の確立（TCP・TLS）の失敗は httpcore の retries で 1 回だけやり直す。
       この段階では要求をまだ送っていないので、POST などの書き込みでも二重にならない。
    4. 読み取り（GET・HEAD）だけ、接続系の例外で 1 回だけやり直す。書き込み・rpc（POST・PATCH・
       PUT・DELETE）は、相手が実行済みかもしれないので自動ではやり直さない（二重実行を防ぐ）。

なぜ ClientOptions(httpx_client=...) を使わないか:
    supabase 2.16.0 では、ClientOptions.httpx_client に渡した 1 つの httpx.Client を
    postgrest・storage・auth で共有し、しかも postgrest と storage はそのクライアントの
    base_url と headers を自分の値に書き換える（postgrest/_sync/client.py の create_session、
    storage3/_sync/client.py の _create_session）。1 つを共有すると、後から作った方の base_url で
    もう片方の要求が別の URL に飛ぶ。そこで、Supabase のクライアントを継承し、postgrest・storage・
    auth それぞれに専用の httpx.Client を作って渡す。

テストでは supabase パッケージ全体がモックに差し替えられる（tests/conftest.py）ので、
このモジュールは先頭で httpx だけを読み込み、supabase・postgrest は関数の中で読み込む。
"""
from __future__ import annotations

import logging
import time
from typing import Callable, Optional, Union

import httpx

logger = logging.getLogger(__name__)

# 定数の内容: 使っていない接続を持っておく秒数。httpx の既定（5 秒）と同じ値をはっきり書いておく。
# HTTP/1.1 では、これより短い間でも相手が閉じた接続は再利用前に捨てられる（ソケットの確認がある）。
KEEPALIVE_EXPIRY_SECONDS: float = 5.0

# 定数の内容: 接続の確立（TCP・TLS）に失敗したときに、httpcore が自動でやり直す回数。
# 要求を送る前の失敗だけが対象なので、書き込みでも二重実行にならない。
CONNECT_RETRIES: int = 1

# 定数の内容: 読み取りの要求を、接続系の例外でやり直す回数（1 回だけ）。
READ_RETRY_ATTEMPTS: int = 1

# 定数の内容: 読み取りをやり直す前に待つ秒数。相手の切断処理が落ち着くのを短く待つ。
READ_RETRY_DELAY_SECONDS: float = 0.2

# 定数の内容: 自動でやり直してよい HTTP メソッド（同じ要求を 2 回送っても結果が変わらない読み取りだけ）。
# PostgREST の select は GET、rpc は既定で POST なので、rpc はやり直さない。
RETRYABLE_METHODS: frozenset[str] = frozenset({'GET', 'HEAD'})

# 定数の内容: 読み取りでやり直す例外の種類（接続が切れた・読めない・つながらない・接続の空き待ちが切れた）。
# ReadTimeout はここに入れない（相手が重い処理をしている最中かもしれず、やり直すと負荷が倍になるため）。
RETRYABLE_EXCEPTIONS: tuple[type[Exception], ...] = (
    httpx.RemoteProtocolError,
    httpx.ReadError,
    httpx.WriteError,
    httpx.ConnectError,
    httpx.ConnectTimeout,
    httpx.PoolTimeout,
)

# 定数の内容: 各部品の要求の時間切れ（秒）。今までの既定値と同じにする（動きを変えない）。
#   postgrest: postgrest.constants.DEFAULT_POSTGREST_CLIENT_TIMEOUT（120 秒）
#   storage:   storage3.constants.DEFAULT_TIMEOUT（20 秒）
#   auth:      gotrue が自分で作る httpx.Client の既定（httpx の既定の 5 秒）
POSTGREST_TIMEOUT_SECONDS: float = 120.0
STORAGE_TIMEOUT_SECONDS: float = 20.0
AUTH_TIMEOUT_SECONDS: float = 5.0


class RetryReadsTransport(httpx.BaseTransport):
    """読み取り（GET・HEAD）の要求だけ、接続系の例外で 1 回やり直す httpx の transport。

    中にもう 1 つの transport（本番では HTTP/1.1 の httpx.HTTPTransport、テストでは
    httpx.MockTransport）を持ち、要求をそこへ渡す。

    読み取りのときは、応答の本文もこの中で読み切ってから返す。本文を読んでいる途中で
    接続が切れた場合もやり直せるようにするため（PostgREST の応答は小さいので問題にならない）。
    書き込みのときは、受け取った応答をそのまま返し、例外もそのまま上に伝える。
    """

    def __init__(
        self,
        inner: httpx.BaseTransport,
        *,
        attempts: int = READ_RETRY_ATTEMPTS,
        delay_seconds: float = READ_RETRY_DELAY_SECONDS,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        """transport を作る。

        Args:
            inner: 実際に要求を送る transport。
            attempts: 読み取りをやり直す回数（既定 1 回）。
            delay_seconds: やり直す前に待つ秒数。
            sleep: 待つための関数（テストで待ち時間をなくすために差し替える）。

        Returns:
            なし。
        """
        # 変数の内容: 実際に要求を送る transport
        self._inner = inner
        # 変数の内容: 読み取りをやり直す回数
        self._attempts = attempts
        # 変数の内容: やり直す前に待つ秒数
        self._delay_seconds = delay_seconds
        # 変数の内容: 待つための関数
        self._sleep = sleep

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        """要求を送り、読み取りなら接続系の例外で 1 回だけやり直す。

        Args:
            request: 送る要求。

        Returns:
            相手からの応答。読み取りのときは本文を読み切った応答。

        Raises:
            httpx.TransportError の仲間: 書き込みの要求で接続系の失敗が起きたとき（やり直さない）、
                または読み取りでやり直しても失敗したとき。
        """
        # 1. 書き込み・rpc（POST など）は、やり直さずにそのまま送る（二重実行を防ぐ）
        if request.method.upper() not in RETRYABLE_METHODS:
            return self._inner.handle_request(request)

        # 2. 読み取りは、接続系の例外が出たら短く待って決まった回数だけやり直す
        # 変数の内容: これまでにやり直した回数
        retried = 0
        while True:
            try:
                return self._send_and_read(request)
            except RETRYABLE_EXCEPTIONS as e:
                if retried >= self._attempts:
                    # 2-1. やり直しても失敗したら、元の例外をそのまま上へ伝える（呼び出し側が 503 などにする）
                    raise
                retried += 1
                # 2-2. URL の問い合わせ部分（メールアドレスなどの値が入りうる）はログに出さず、パスだけ出す
                logger.warning(
                    'Supabase への読み取りが接続の切断で失敗したため、もう一度送ります（%s %s: %s）',
                    request.method,
                    request.url.path,
                    type(e).__name__,
                )
                self._sleep(self._delay_seconds)

    def _send_and_read(self, request: httpx.Request) -> httpx.Response:
        """要求を送り、応答の本文（圧縮されたままの生のバイト列）を読み切った応答を返す。

        Args:
            request: 送る要求（読み取りの要求）。

        Returns:
            本文を読み切った応答。content-encoding の解凍は httpx.Client 側に任せるので、
            ここでは生のバイト列のまま入れ直す。
        """
        # 1. 中の transport に要求を渡す
        response = self._inner.handle_request(request)
        # 2. 本文を生のバイト列のまま読み切り、元の接続を閉じる（途中で切れたらここで例外になり、やり直しの対象になる）
        try:
            raw = b''.join(response.stream)  # type: ignore[arg-type]
        finally:
            response.close()
        # 3. 読み切った本文で応答を作り直して返す
        return httpx.Response(
            status_code=response.status_code,
            headers=response.headers,
            stream=httpx.ByteStream(raw),
            extensions=response.extensions,
        )

    def close(self) -> None:
        """中の transport を閉じる。

        Returns:
            なし。
        """
        self._inner.close()


def build_transport(inner: Optional[httpx.BaseTransport] = None) -> RetryReadsTransport:
    """Supabase 用の transport（HTTP/1.1・接続確立のやり直し・読み取りのやり直し）を作る。

    Args:
        inner: 実際に要求を送る transport。省略すると HTTP/1.1 の httpx.HTTPTransport を作る
            （テストでは httpx.MockTransport を渡す）。

    Returns:
        読み取りのやり直しを組み込んだ transport。
    """
    # 1. 中の transport を用意する（HTTP/2 は使わない・接続の確立だけ 1 回やり直す・使っていない接続は短く持つ）
    if inner is None:
        inner = httpx.HTTPTransport(
            http1=True,
            http2=False,
            retries=CONNECT_RETRIES,
            limits=httpx.Limits(
                max_connections=100,
                max_keepalive_connections=20,
                keepalive_expiry=KEEPALIVE_EXPIRY_SECONDS,
            ),
        )
    # 2. 読み取りのやり直しで包んで返す
    return RetryReadsTransport(inner)


def build_http_client(
    *,
    timeout: Union[float, httpx.Timeout],
    base_url: str = '',
    headers: Optional[dict[str, str]] = None,
    inner_transport: Optional[httpx.BaseTransport] = None,
    client_class: type[httpx.Client] = httpx.Client,
) -> httpx.Client:
    """Supabase の 1 つの部品（postgrest・storage・auth のどれか）専用の httpx.Client を作る。

    Args:
        timeout: 要求の時間切れ（秒、または httpx.Timeout）。
        base_url: 相対パスの要求の土台にする URL（postgrest・storage は自分でも上書きする）。
        headers: すべての要求に付けるヘッダー。
        inner_transport: 実際に要求を送る transport（テスト用。省略すると本番用を作る）。
        client_class: 作る httpx.Client の型。auth には gotrue の SyncClient（終了時に aclose() を
            呼ばれるため、それを持つ子クラス）を渡す。

    Returns:
        HTTP/1.1 で、読み取りのやり直しが組み込まれた httpx.Client。
        リダイレクトは、今までの postgrest・storage・gotrue の既定に合わせてたどる。
    """
    return client_class(
        base_url=base_url,
        headers=headers or {},
        timeout=timeout,
        follow_redirects=True,
        transport=build_transport(inner_transport),
    )


def create_resilient_client(supabase_url: str, supabase_key: str):
    """postgrest・storage・auth に、それぞれ専用の切れにくい httpx.Client を持たせた Supabase クライアントを作る。

    supabase.Client（SyncClient）を継承し、部品を作る 3 つのメソッド
    （_init_postgrest_client・_init_storage_client・_init_supabase_auth_client）だけを差し替える。
    postgrest・storage は最初に使ったとき（と、ログイン状態が変わったとき）に作り直されるが、
    そのたびにこのメソッドが呼ばれるので、常に切れにくい httpx.Client が使われる。

    注意: 差し替えるメソッドは supabase-py の内部のもの。supabase の版を上げたら、
    tests/security/test_supabase_http.py の「部品の作り方の確認」が通ることを確かめる。

    Args:
        supabase_url: Supabase のプロジェクトの URL。
        supabase_key: API キー（anon キーまたは service_role キー）。値はログに出さない。

    Returns:
        supabase.Client と同じ使い方ができるクライアント。
    """
    # 1. supabase の部品は関数の中で読み込む（テストでは supabase パッケージがモックになっているため）
    from supabase import Client, SupabaseAuthClient, SupabaseStorageClient

    class _ResilientClient(Client):  # type: ignore[misc, valid-type]
        """部品ごとに専用の切れにくい httpx.Client を渡す Supabase クライアント。"""

        @staticmethod
        def _init_postgrest_client(
            rest_url,
            headers,
            schema,
            timeout=POSTGREST_TIMEOUT_SECONDS,
            verify=True,
            proxy=None,
            http_client=None,
        ):
            """PostgREST（表の読み書き・rpc）のクライアントを、専用の httpx.Client 付きで作る。

            Args:
                rest_url: PostgREST の URL（…/rest/v1）。
                headers: apiKey・Authorization などのヘッダー。
                schema: 使う DB のスキーマ名。
                timeout: 時間切れ（ClientOptions.postgrest_client_timeout。既定 120 秒）。
                verify, proxy, http_client: 元のメソッドとの互換のための引数（使わない）。

            Returns:
                postgrest.SyncPostgrestClient。
            """
            from postgrest import SyncPostgrestClient

            # 1. 専用の httpx.Client を作って渡す（base_url と headers は postgrest が自分でも設定する）
            client = build_http_client(timeout=timeout, base_url=rest_url, headers=dict(headers))
            return SyncPostgrestClient(rest_url, headers=headers, schema=schema, http_client=client)

        @staticmethod
        def _init_storage_client(
            storage_url,
            headers,
            storage_client_timeout=STORAGE_TIMEOUT_SECONDS,
            verify=True,
            proxy=None,
            http_client=None,
        ):
            """Storage（画像のアップロードなど）のクライアントを、専用の httpx.Client 付きで作る。

            Args:
                storage_url: Storage の URL（…/storage/v1）。
                headers: apiKey・Authorization などのヘッダー。
                storage_client_timeout: 時間切れ（既定 20 秒）。
                verify, proxy, http_client: 元のメソッドとの互換のための引数（使わない）。

            Returns:
                storage3 の SyncStorageClient。
            """
            # 1. 専用の httpx.Client を作って渡す（postgrest とは別のものにして base_url の上書きを避ける）
            client = build_http_client(
                timeout=storage_client_timeout, base_url=storage_url, headers=dict(headers),
            )
            return SupabaseStorageClient(url=storage_url, headers=headers, http_client=client)

        @staticmethod
        def _init_supabase_auth_client(auth_url, client_options, verify=True, proxy=None):
            """認証（auth.get_user・auth.admin.*）のクライアントを、専用の httpx.Client 付きで作る。

            gotrue は要求ごとに完全な URL を組み立てるので、base_url は使わない。

            Args:
                auth_url: 認証の URL（…/auth/v1）。
                client_options: Supabase の ClientOptions（自動更新・保存先・ヘッダーなど）。
                verify, proxy: 元のメソッドとの互換のための引数（使わない）。

            Returns:
                SupabaseAuthClient（gotrue の同期クライアント）。
            """
            from gotrue.http_clients import SyncClient as GoTrueSyncClient

            # 1. 専用の httpx.Client を作って渡す（今までと同じ 5 秒の時間切れ。gotrue は終了時に
            #    aclose() を呼ぶので、それを持つ gotrue の SyncClient で作る）
            client = build_http_client(timeout=AUTH_TIMEOUT_SECONDS, client_class=GoTrueSyncClient)
            return SupabaseAuthClient(
                url=auth_url,
                auto_refresh_token=client_options.auto_refresh_token,
                persist_session=client_options.persist_session,
                storage=client_options.storage,
                headers=client_options.headers,
                flow_type=client_options.flow_type,
                http_client=client,
            )

    # 2. 差し替えたクライアントを作って返す（作るときに通信はしない）
    #    キーワード引数で渡す。テストでは Client が MagicMock の型になっており、位置引数で渡すと
    #    最初の引数（URL の文字列）が spec と解釈されて .table などが使えないモックになるため。
    return _ResilientClient(supabase_url=supabase_url, supabase_key=supabase_key)
