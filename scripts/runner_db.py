"""本物の PostgreSQL を使う DB テスト用に、使い捨ての docker コンテナを用意して片付ける。

背景:
    backend/tests の一部（members/test_points_v2_postgres.py・test_venue_points_postgres.py・
    test_venue_use_postgres.py・test_free_points_postgres.py、orders/test_pickup_code_postgres.py・
    test_fulfillment_postgres.py）は、環境変数でコンテナ名を受け取り、
    `docker exec <名前> psql ...` で SQL を流して本物の DB 関数を確かめる。環境変数が無ければスキップされる。

テストが前提にしているコンテナの形（テストのコードから読み取ったもの）:
    - イメージは postgres:15-alpine（docker inspect の Config.Image がこの文字列であること）
    - ネットワークは none（HostConfig.NetworkMode が none。外に一切つながらない）
    - POSTGRES_HOST_AUTH_METHOD=trust（psql -U postgres でパスワードなしに入る）
    - コンテナ名は固定（テストが assert で確かめる）
        * ポイント系 5 ファイル（会員のポイント 4 つと、注文の引換番号 1 つ）: claude-points-test-041（環境変数 POINTS_V2_TEST_CONTAINER）。DB はファイルごとに分けて作り直す
        * 発送日（040）:        codex-fulfillment-test-040（環境変数 FULFILLMENT_TEST_CONTAINER）。
                                postgres DB に直接ロールと表を作るので、毎回まっさらなコンテナが要る
    - Supabase の役割（anon など）や auth スキーマの代用品は、テスト自身が SQL で作る（コンテナ側の準備は不要）

安全のための約束:
    - 名前が固定なので、同じ名前のコンテナが既にあれば（別の実行や手作業のもの）起動に失敗する。そのときは触らずにスキップする
    - 自分が起動したコンテナには、実行ごとに一意のラベル（LABEL_KEY=トークン）を付け、
      後始末はコンテナ ID と、このラベルでの絞り込みでだけ行う。ほかのコンテナ（botanark・supabase 系など）は決して消さない
    - ポートは公開しない（テストは docker exec で使うため。--network none なので外からも中からもつながらない）
    - イメージは取りに行かない（--pull never）。ローカルに無ければスキップ
    - docker が無い・動かないときは警告してスキップ（失敗扱いにはしない）。ログに「DB テストは省略」と残す
"""
from __future__ import annotations

import os
import subprocess
import time
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterator

# IMAGE: テストが inspect で確かめるイメージ名（タグまで一致が必要）。
IMAGE = "postgres:15-alpine"
# LABEL_KEY: 自分が起動したコンテナに付けるラベルの名前。値は実行ごとのトークン。
LABEL_KEY = "ei8htplants.run-tests.token"
# READY_TIMEOUT: コンテナの PostgreSQL が受け付けられるようになるまで待つ上限（秒）。
READY_TIMEOUT = 90.0
# POLL_INTERVAL: 準備完了を確かめる間隔（秒）。
POLL_INTERVAL = 0.5


@dataclass(frozen=True)
class DbContainerSpec:
    """DB テストが使うコンテナ 1 つ分の決まりごと。

    Attributes:
        name: テストが assert で確かめる固定のコンテナ名。
        env_var: コンテナ名を pytest に渡す環境変数の名前。
        files: このコンテナを使うテストファイル（backend/ から見たパス）。
    """

    name: str
    env_var: str
    files: tuple[str, ...]


# SPECS: DB テストの一覧。新しい *_postgres.py を足したら、ここにも足す。
SPECS: tuple[DbContainerSpec, ...] = (
    DbContainerSpec(
        name="claude-points-test-041",
        env_var="POINTS_V2_TEST_CONTAINER",
        files=(
            "tests/members/test_points_v2_postgres.py",
            "tests/members/test_venue_points_postgres.py",
            "tests/members/test_venue_use_postgres.py",
            "tests/members/test_free_points_postgres.py",
            "tests/orders/test_pickup_code_postgres.py",
        ),
    ),
    DbContainerSpec(
        name="codex-fulfillment-test-040",
        env_var="FULFILLMENT_TEST_CONTAINER",
        files=("tests/orders/test_fulfillment_postgres.py",),
    ),
)


@dataclass
class DbSetup:
    """コンテナの準備の結果（pytest に渡す環境変数と、省略の理由）。

    Attributes:
        env: pytest に追加で渡す環境変数（環境変数名 → コンテナ名）。準備できたコンテナの分だけ入る。
        skip_reason: 省略した DB テストがあればその説明（ログの「省略理由」に出す）。無ければ None。
        started_ids: 自分が起動したコンテナの ID（後始末の対象）。
    """

    env: dict[str, str] = field(default_factory=dict)
    skip_reason: str | None = None
    started_ids: list[str] = field(default_factory=list)


# CommandRunner: docker コマンドを動かす関数の型（引数, 制限時間秒）→（終了コード, 出力）。
CommandRunner = Callable[[list[str], float], tuple[int, str]]


def run_docker(args: list[str], timeout: float) -> tuple[int, str]:
    """docker コマンドを動かし、終了コードと出力（標準出力＋標準エラー）を返す。

    Ctrl-C は端末の前面のプロセスグループ全体に届くため、docker の CLI は別のセッションで起動して、
    コンテナの作成や削除の途中で CLI だけが殺されないようにする。

    Args:
        args: docker に続く引数（例: ["ps", "-a"]）。
        timeout: 待つ上限（秒）。

    Returns:
        (終了コード, 出力)。docker が無ければ 127、時間切れなら 124。
    """
    try:
        # 1. 別セッションで docker を動かし、出力をまとめて受け取る。
        # completed: docker コマンドの実行結果。
        completed = subprocess.run(
            ["docker", *args], capture_output=True, text=True, timeout=timeout,
            start_new_session=os.name == "posix",
        )
    except FileNotFoundError:
        # 2. docker コマンドそのものが無い環境。
        return 127, "docker コマンドが見つかりません"
    except subprocess.TimeoutExpired:
        # 3. デーモンが応答しないなど、時間内に終わらなかったとき。
        return 124, f"docker {' '.join(args[:2])} が {timeout:.0f} 秒以内に終わりませんでした"
    return completed.returncode, (completed.stdout or "") + (completed.stderr or "")


def _normalize(path: str, base: Path) -> Path:
    """pytest の対象指定（ファイル・フォルダ・ノード ID）を、比べられる絶対パスにそろえる。

    Args:
        path: backend/ から見た対象（例: tests/members、tests/x.py::test_y）。
        base: backend/ の絶対パス。

    Returns:
        正規化した絶対パス。
    """
    # 1. 「::」以降（テスト関数の指定）を外し、backend/ を起点に絶対パスへ直す。
    return (base / path.split("::", 1)[0]).resolve()


def needed_specs(targets: list[str] | None, backend: Path) -> list[DbContainerSpec]:
    """今回の pytest の対象に DB テストが含まれるコンテナだけを選ぶ。

    Args:
        targets: pytest に渡す対象（backend/ から見たパス）。None なら全部を流す。
        backend: backend/ の絶対パス。

    Returns:
        起動が必要なコンテナの決まりごとの一覧（SPECS の順）。
    """
    # 1. 全部を流すときは、すべての DB テストが対象になる。
    if targets is None:
        return list(SPECS)
    # 2. 対象のどれかが、DB テストのファイルそのもの、またはそれを含むフォルダなら必要とする。
    # target_paths: 対象指定を絶対パスにそろえたもの。
    target_paths = [_normalize(t, backend) for t in targets]
    # chosen: 起動が必要と判断したコンテナ。
    chosen: list[DbContainerSpec] = []
    for spec in SPECS:
        # spec: 調べるコンテナ。files のどれかが対象に含まれるかを見る。
        for file in spec.files:
            # file_path: DB テストファイルの絶対パス。
            file_path = (backend / file).resolve()
            if any(file_path == t or t in file_path.parents for t in target_paths):
                chosen.append(spec)
                break
    return chosen


def _wait_ready(
    container_id: str,
    run_cmd: CommandRunner,
    cancelled: Callable[[], bool],
    sleep: Callable[[float], None],
    monotonic: Callable[[], float],
    timeout: float = READY_TIMEOUT,
) -> str | None:
    """コンテナの PostgreSQL が本番の受け付けを始めるまで待つ。

    postgres の公式イメージは、初期化のあいだ一時的なサーバーを UNIX ソケットだけで動かし、
    そのあと本来のサーバーに入れ替える。初期化中に SQL を流すと入れ替えで切れるので、
    一時サーバーが聞かない TCP（コンテナ内の 127.0.0.1）で応答するまで待つ。

    Args:
        container_id: 待つコンテナの ID。
        run_cmd: docker コマンドを動かす関数。
        cancelled: 中断の合図が立っているかを返す関数（立ったら待ちを打ち切る）。
        sleep: 待つ関数（テストで差し替える）。
        monotonic: 時刻を返す関数（テストで差し替える）。
        timeout: 待つ上限（秒）。

    Returns:
        準備できたら None。できなかったら理由の文字列。
    """
    # deadline: 待ちを打ち切る時刻。
    deadline = monotonic() + timeout
    while True:
        # 1. 中断の合図が立っていれば、すぐにやめる（後始末は呼び出し元の finally が行う）。
        if cancelled():
            return "中断の合図を受けたため準備を打ち切りました"
        # 2. TCP 経由で SELECT 1 が通れば準備完了。
        # code: psql の終了コード。0 なら受け付けている。
        code, _ = run_cmd(
            ["exec", container_id, "psql", "-h", "127.0.0.1", "-U", "postgres", "-X", "-q", "-A", "-t",
             "-c", "SELECT 1"],
            15.0,
        )
        if code == 0:
            return None
        # 3. 上限を過ぎたら諦める。そうでなければ少し待ってもう一度。
        if monotonic() >= deadline:
            return f"{timeout:.0f} 秒待っても PostgreSQL が準備できませんでした"
        sleep(POLL_INTERVAL)


def cleanup(
    token: str,
    started_ids: list[str],
    run_cmd: CommandRunner = run_docker,
    print_fn: Callable[[str], None] = print,
) -> list[str]:
    """自分が起動したコンテナだけを削除する（ID と、実行ごとのラベルでの絞り込み）。

    docker run が途中で止められて ID を受け取れなかったコンテナも、ラベルで見つけて消す。
    ラベルのトークンは実行ごとに一意なので、ほかのコンテナには決して当たらない。

    Args:
        token: この実行のラベルの値。
        started_ids: docker run が返したコンテナ ID。
        run_cmd: docker コマンドを動かす関数。
        print_fn: 進捗を出す関数。

    Returns:
        削除できなかったコンテナ ID の一覧（空なら全部消せた）。
    """
    # 1. ラベルで、この実行が作ったコンテナを探す（ID の取りこぼしを拾う）。
    # ids: 削除する対象（重複なし・起動順）。
    ids = list(dict.fromkeys(started_ids))
    # interrupted: 後始末の途中で Ctrl-C を受けたか（最後まで消してから、もう一度投げ直す）。
    interrupted = False
    try:
        code, out = run_cmd(["ps", "-aq", "--no-trunc", "--filter", f"label={LABEL_KEY}={token}"], 30.0)
        if code == 0:
            ids += [line.strip() for line in out.splitlines() if line.strip() and line.strip() not in ids]
    except KeyboardInterrupt:
        interrupted = True
    # 2. 1 つずつ強制削除する（-v で、匿名ボリュームが作られていてもいっしょに消す）。
    # failed: 削除に失敗した ID。
    failed: list[str] = []
    for container_id in ids:
        # container_id: 削除するコンテナ。ID の前方一致ではなく、docker が返した値そのものを使う。
        # 2 回まで試す（1 回目の途中で Ctrl-C を受けても、もう一度だけ消しにいく）。
        removed = False
        for _ in range(2):
            try:
                code, out = run_cmd(["rm", "-f", "-v", container_id], 60.0)
            except KeyboardInterrupt:
                interrupted = True
                continue
            # 「No such container」は、すでに消えているので成功とみなす。
            if code == 0 or "No such container" in out:
                removed = True
                break
        if not removed:
            failed.append(container_id)
    # 3. 結果を知らせる。消せなかったものは、手で消すコマンドを示す。
    if ids and not failed:
        print_fn(f"DB テスト用の一時コンテナを削除しました（{len(ids)} 個）")
    for container_id in failed:
        print_fn(f"警告: 一時コンテナを削除できませんでした。手で docker rm -f -v {container_id[:12]} を実行してください")
    if interrupted:
        raise KeyboardInterrupt
    return failed


@contextmanager
def db_test_containers(
    targets: list[str] | None,
    backend: Path,
    *,
    enabled: bool = True,
    run_cmd: CommandRunner = run_docker,
    cancelled: Callable[[], bool] = lambda: False,
    print_fn: Callable[[str], None] = print,
    sleep: Callable[[float], None] = time.sleep,
    monotonic: Callable[[], float] = time.monotonic,
    token: str | None = None,
) -> Iterator[DbSetup]:
    """DB テストに要るコンテナを起動して準備を待ち、終わったら（失敗・中断でも）必ず削除する。

    使い方:
        with db_test_containers(targets, backend) as setup:
            run pytest（env に setup.env を足す）
        → setup.skip_reason があれば、ログの省略理由に書く

    Args:
        targets: pytest に渡す対象（backend/ から見たパス）。None なら全部。
        backend: backend/ の絶対パス。
        enabled: False なら起動しない（--no-db のとき）。
        run_cmd: docker コマンドを動かす関数（テストで差し替える）。
        cancelled: 中断の合図が立っているかを返す関数。
        print_fn: 進捗を出す関数。
        sleep / monotonic: 準備待ちに使う関数（テストで差し替える）。
        token: ラベルの値。None なら「PID-乱数」で作る。

    Yields:
        pytest に渡す環境変数と省略理由をまとめた DbSetup。
    """
    # setup: 呼び出し元に渡す準備の結果。
    setup = DbSetup()
    # specs: 今回の対象に含まれる DB テストのコンテナ。
    specs = needed_specs(targets, backend)
    # 1. 対象に DB テストが無ければ、何もせずに渡す（コンテナも起動しない）。
    if not specs:
        yield setup
        return
    # token: この実行のコンテナに付ける一意のラベルの値。
    token = token or f"{os.getpid()}-{uuid.uuid4().hex[:8]}"
    # problems: 省略した理由（コンテナごと、または全体）。
    problems: list[str] = []
    # launch_attempted: docker run を一度でも呼んだか（後始末が要るかの判断に使う）。
    launch_attempted = False
    try:
        # 2. 起動しない指定・docker が使えない・イメージが無い、のいずれかなら全部を省略する。
        if not enabled:
            problems.append("--no-db の指定")
        else:
            code, out = run_cmd(["info", "--format", "{{.ServerVersion}}"], 20.0)
            if code != 0:
                problems.append(f"docker が使えない（{out.strip().splitlines()[-1] if out.strip() else code}）")
            else:
                code, _ = run_cmd(["image", "inspect", IMAGE, "--format", "{{.Id}}"], 30.0)
                if code != 0:
                    problems.append(f"イメージ {IMAGE} がローカルに無い（docker pull {IMAGE} で用意できる）")
        if not problems:
            # 3. コンテナを起動する（準備待ちはあとでまとめて行い、起動の待ち時間を重ねる）。
            print_fn(f"DB テスト用の一時コンテナを起動中…（{'・'.join(s.name for s in specs)}）")
            # launched: 起動できたコンテナ（決まりごと, ID）。
            launched: list[tuple[DbContainerSpec, str]] = []
            for spec in specs:
                # spec: 起動するコンテナ。名前・ネットワーク・イメージはテストの assert に合わせる。
                if cancelled():
                    problems.append("中断の合図")
                    break
                launch_attempted = True
                code, out = run_cmd(
                    ["run", "-d", "--name", spec.name, "--network", "none",
                     "--label", f"{LABEL_KEY}={token}",
                     "--tmpfs", "/var/lib/postgresql/data",
                     "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
                     "--pull", "never", IMAGE],
                    120.0,
                )
                if code != 0:
                    # 同じ名前のコンテナが既にある（別の実行・手作業のもの）なら、触らずにこのコンテナの分を省略する。
                    reason = (
                        f"同じ名前のコンテナ {spec.name} が既にある（自分で作ったものではないので触らない）"
                        if "already in use" in out or "Conflict" in out
                        else f"{spec.name} を起動できない（{out.strip().splitlines()[-1] if out.strip() else code}）"
                    )
                    problems.append(reason)
                    continue
                # container_id: docker run が返したコンテナ ID（出力の最後の行）。
                container_id = out.strip().splitlines()[-1].strip()
                setup.started_ids.append(container_id)
                launched.append((spec, container_id))
            # 4. 起動したコンテナごとに準備完了を待ち、できたものだけ環境変数に入れる。
            # wait_started: 準備待ちの所要時間を出すための開始時刻。
            wait_started = monotonic()
            for spec, container_id in launched:
                error = _wait_ready(container_id, run_cmd, cancelled, sleep, monotonic)
                if error:
                    problems.append(f"{spec.name}: {error}")
                    continue
                setup.env[spec.env_var] = spec.name
            if setup.env:
                print_fn(f"DB テスト用の一時コンテナの準備ができました（{monotonic() - wait_started:.0f} 秒）")
        # 5. 省略したものがあれば、ログに残す文を作って警告する。
        if problems:
            # skipped_files: 環境変数を渡せず、スキップのままになる DB テストのファイル。
            skipped_files = [f for s in specs if s.env_var not in setup.env for f in s.files]
            setup.skip_reason = (
                "DB テストは省略（" + "・".join(problems) + "）: "
                + "、".join(f"`{f}`" for f in skipped_files)
            )
            print_fn("警告: " + setup.skip_reason)
        yield setup
    finally:
        # 6. 失敗・中断でも、docker run を一度でも呼んだなら、自分が起動したコンテナを必ず消す
        #    （ID を受け取れなかったものもラベルで探して消す）。docker が無いなど起動の前に止まったときは呼ばない。
        if launch_attempted:
            cleanup(token, setup.started_ids, run_cmd, print_fn)
