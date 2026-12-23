"""外部コマンドの起動、出力回収、中断時の後始末を担当する。

並行実行（Vitest・pytest などを別スレッドで同時に流す）に対応するため、
起動中の子プロセスを登録しておき、中断（Ctrl-C）を受けたメインスレッドから
cancel_all_processes() で全部をまとめて止められるようにしている。
"""
import os
import signal
import subprocess
import threading
import time
from pathlib import Path

# _ACTIVE_LOCK: 起動中プロセスの登録簿（_ACTIVE）を複数スレッドから安全に触るための鍵。
_ACTIVE_LOCK = threading.Lock()
# _ACTIVE: いま動いている子プロセス（run_process が起動し、まだ終わっていないもの）の集合。
_ACTIVE: set[subprocess.Popen] = set()
# _CANCELLED: 中断の合図。立っている間は run_process が新しいコマンドを起動しない。
_CANCELLED = threading.Event()


def reset_cancel() -> None:
    """中断の合図を下ろす（テストの実行を始めるときに呼ぶ）。

    Args:
        なし。

    Returns:
        戻り値なし。
    """
    # 1. 前回の実行やテストで立てた合図を消し、新しいコマンドを起動できる状態に戻す。
    _CANCELLED.clear()


def is_cancelled() -> bool:
    """中断の合図が立っているかを返す。

    Args:
        なし。

    Returns:
        中断の合図が立っていれば True。
    """
    # 1. 合図の状態をそのまま返す（DB コンテナの準備待ちなどの長い待ちを打ち切るのに使う）。
    return _CANCELLED.is_set()


def cancel_all_processes() -> None:
    """中断の合図を立て、起動中の子プロセスをすべて止める。

    並行で動かしている各スレッドの子プロセスは、メインスレッドの KeyboardInterrupt を受け取らないため、
    メインスレッドがこの関数で明示的に止める。止められたスレッドの communicate() は戻り、
    各スレッドは自分の後始末（DB コンテナの削除など）を finally で行える。

    Args:
        なし。

    Returns:
        戻り値なし。
    """
    # 1. まず合図を立て、これから起動しようとするコマンドを起動させない。
    _CANCELLED.set()
    # 2. 登録簿の写しを取り、鍵を持たずに 1 つずつ止める（止める処理は最大で数秒待つため）。
    with _ACTIVE_LOCK:
        # processes: 止める対象の子プロセス（この時点で動いているもの）。
        processes = list(_ACTIVE)
    for process in processes:
        # process: 止める子プロセス。すでに終わっていれば _stop_process の中で何もしない。
        if process.poll() is None:
            _stop_process(process)


def _signal_process(process: subprocess.Popen, signal_number: int) -> None:
    """起動したコマンドのプロセス群へ終了シグナルを送る。

    Args:
        process: 専用セッションで起動したコマンド。
        signal_number: POSIX の終了シグナル。

    Returns:
        戻り値なし。
    """
    # 1. POSIXでは専用プロセスグループ全体へ送り、他用途のプロセスには触れない。
    if os.name == "posix":
        try:
            os.killpg(process.pid, signal_number)
        except ProcessLookupError:
            # すでにグループが終了している場合は後続の wait で状態を回収する。
            pass
        return

    # 2. POSIX以外では、Popen が直接起動したプロセスだけを終了する。
    if signal_number == signal.SIGTERM:
        process.terminate()
    else:
        process.kill()


def _process_group_exists(process_group_id: int) -> bool:
    """指定したPOSIXプロセスグループが残っているかを調べる。

    Args:
        process_group_id: 専用セッションのleaderが持つプロセスグループID。

    Returns:
        グループが存在する場合はTrue、終了済みならFalse。
    """
    try:
        # 1. シグナル番号0はプロセスへ影響を与えず、存在と権限だけを確認する。
        os.killpg(process_group_id, 0)
    except ProcessLookupError:
        return False
    return True


def _stop_process(process: subprocess.Popen, grace_seconds: float = 5.0) -> None:
    """割り込み時に起動したプロセスを終了し、親プロセスを回収する。

    Args:
        process: 起動済みの外部コマンド。
        grace_seconds: SIGTERM 後に終了を待つ秒数。

    Returns:
        戻り値なし。
    """
    # 1. SIGTERM送信時点で共通の期限を決め、leaderと子孫で猶予時間を共有する。
    # deadline: SIGTERM後にプロセス群へ与える終了猶予の絶対時刻。
    deadline = time.monotonic() + grace_seconds
    _signal_process(process, signal.SIGTERM)
    try:
        process.wait(timeout=max(0.0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        _signal_process(process, signal.SIGKILL)
        process.wait()
        return

    # 2. leaderが先に終了しても、残存グループを共通期限まで確認する。
    if os.name == "posix":
        while _process_group_exists(process.pid):
            # remaining: 共通の終了猶予期限まで残っている秒数。
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                _signal_process(process, signal.SIGKILL)
                return
            time.sleep(min(0.05, remaining))


def run_process(cmd: list[str], cwd: Path, env: dict[str, str] | None = None) -> tuple[int, str, float]:
    """コマンドを起動し、終了コード・標準出力・経過時間を返す。

    Args:
        cmd: 実行するコマンドと引数。
        cwd: コマンドを実行する作業ディレクトリ。
        env: 子プロセスに渡す環境変数の全体。None なら今の環境変数をそのまま引き継ぐ
            （DB テスト用のコンテナ名を pytest に渡すときに使う）。

    Returns:
        終了コード、標準出力と標準エラーを連結した文字列、経過秒数。
        起動できない場合は終了コード127と診断文を返す。

    Raises:
        KeyboardInterrupt: 子プロセスを終了・回収した後に呼び出し元へ再送出する。
    """
    # start: 起動から終了までの所要時間を測る基準時刻。
    start = time.monotonic()
    # 0. すでに中断の合図が立っていれば、新しいコマンドは起動しない（中断と同じ 130 を返す）。
    if _CANCELLED.is_set():
        return 130, "中断の合図を受けたため、コマンドを起動しませんでした", 0.0
    # popen_kwargs: Popen に渡す引数。env は指定があるときだけ渡す（既定は今の環境変数を引き継ぐ）。
    popen_kwargs: dict = {
        "cwd": cwd,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "start_new_session": os.name == "posix",
    }
    if env is not None:
        popen_kwargs["env"] = env
    try:
        # 1. POSIXではコマンドごとにセッションを分け、中断時の終了範囲を限定する。
        # process: 専用セッションで起動した外部コマンドのプロセス情報。
        process = subprocess.Popen(cmd, **popen_kwargs)
    except OSError as error:
        # 2. 起動失敗もrunnerの結果として記録できるよう、診断文と失敗コードへ変換する。
        # error: 外部コマンドを起動できなかった理由を持つ例外。
        return 127, f"コマンドを起動できませんでした: {error}", time.monotonic() - start

    # 2-1. 起動したプロセスを登録簿に載せ、ほかのスレッドからの中断（cancel_all_processes）で止められるようにする。
    with _ACTIVE_LOCK:
        _ACTIVE.add(process)
    try:
        # 3. 終了まで両方の出力を読み取り、従来と同じ文字列形式で返す。
        # stdout / stderr: 子プロセスから回収する標準出力と標準エラー。
        stdout, stderr = process.communicate()
    except KeyboardInterrupt:
        # 4. 割り込みを再送出する前に、自分が起動したプロセス群だけを終了して回収する。
        _stop_process(process)
        raise
    finally:
        # 5. 終わったプロセスは登録簿から外す（正常終了・中断のどちらでも）。
        with _ACTIVE_LOCK:
            _ACTIVE.discard(process)

    # stdout / stderr: 子プロセスから回収した標準出力・標準エラー。
    # start: 起動前の時刻。差分を返却値の経過秒数にする。
    return process.returncode, (stdout or "") + (stderr or ""), time.monotonic() - start
