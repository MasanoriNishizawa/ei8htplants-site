"""選択済みテストsuiteの実行（順番に、または一部を並行に）と中断後の記録を担当する。

並行の決まり:
    SuiteSpec.parallel_group に同じ値を持つ「連続した」suite は、1 つのグループとして別スレッドで同時に流す。
    グループの結果は、終わった順ではなく定義の順に並べて返す（ログの表の並びが毎回同じになるように）。
    parallel_group が None の suite は、これまでどおり 1 つずつ流す。
"""
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
import time
from typing import Callable


@dataclass(frozen=True)
class SuiteSpec:
    """実行するsuiteの表示情報と呼び出し関数をまとめる。

    Attributes:
        name: 実行ログに表示するsuite名。
        progress: 実行開始時に標準出力へ出す進捗文。
        runner: suiteを実行して結果dictを返す引数なし関数。
        parallel_group: 並行に流すグループの名前。None なら単独で順番に流す。
        label: 並行のときの進捗に出す短い名前（例: Vitest）。空なら name を使う。
    """

    name: str
    progress: str
    runner: Callable[[], dict]
    parallel_group: str | None = None
    label: str = ""


@dataclass
class ExecutionResult:
    """suite実行後の結果・省略内容・中断状態をまとめる。

    Attributes:
        results: 実行完了または中断したsuiteの結果。
        skipped_suites: 初期選択で省略したsuiteと中断後に未実行のsuite。
        interrupted: suite実行中にKeyboardInterruptを受けたか。
    """

    results: list[dict]
    skipped_suites: list[tuple[str, str]]
    interrupted: bool


def _print_progress(message: str) -> None:
    """進捗文を改行後すぐ表示する。

    Args:
        message: 実行開始を知らせる文字列。

    Returns:
        戻り値なし。
    """
    # 1. 進捗を表示し、バッファに残さず端末へすぐ反映する。
    print(message, flush=True)


def _judge(result: dict) -> str:
    """完了の進捗に出す短い判定（成功・失敗・省略あり）を返す。

    Args:
        result: suiteの結果dict。

    Returns:
        「成功」「失敗」「省略あり」のいずれか。
    """
    # 1. 終了コードと失敗件数で失敗を、スキップ件数で省略ありを判定する。
    if result.get("code", 0) != 0 or result.get("failed", 0):
        return "失敗"
    if result.get("skipped", 0):
        return "省略あり"
    return "成功"


def _interrupted_result(name: str, sec: float, started: bool) -> dict:
    """中断したsuiteの結果dict（終了コード 130）を作る。

    Args:
        name: suite名。
        sec: 中断までにかかった秒数。
        started: suiteが開始していたか（進捗表示中の中断なら False）。

    Returns:
        ログの「中断」表示に使う結果dict。
    """
    # 1. 開始前と実行中で、ログに出す説明を分ける。
    return {
        "name": name, "code": 130, "sec": sec,
        "passed": 0, "failed": 0, "skipped": 0, "xfail": 0,
        "failed_names": [],
        "tail": ["実行中に割り込みを受けました"] if started else ["進捗表示中に割り込みを受け、suiteは開始されませんでした"],
        "interrupted": True, "started": started,
    }


def _timed(runner: Callable[[], dict]) -> tuple[dict, float]:
    """suiteのrunnerを呼び、結果と所要時間を返す（並行グループの各スレッドで動かす）。

    Args:
        runner: suiteを実行して結果dictを返す関数。

    Returns:
        (結果dict, 所要秒数)。
    """
    # 1. 開始時刻を取り、runnerを呼んで、経過時間といっしょに返す。
    # started: このsuiteの開始時刻。
    started = time.monotonic()
    return runner(), time.monotonic() - started


def _run_parallel_group(
    group: list[SuiteSpec],
    print_progress: Callable[[str], None],
    print_status: Callable[[str], None],
    on_interrupt: Callable[[], None],
) -> tuple[list[dict], bool]:
    """1 つの並行グループを別スレッドで同時に流し、定義の順に結果を返す。

    中断（メインスレッドへの Ctrl-C、またはrunnerが投げた KeyboardInterrupt）を受けたら、
    on_interrupt（起動中の子プロセスを全部止める）を呼び、全スレッドが後始末を終えるまで待つ。
    中断の前に終わっていたsuiteは本来の結果を、終わっていなかったsuiteは中断の結果を残す。

    Args:
        group: 同時に流すsuite（定義の順）。
        print_progress: 開始の進捗を出す関数。
        print_status: 完了の進捗を出す関数。
        on_interrupt: 中断を受けたときに呼ぶ関数。

    Returns:
        (定義の順の結果dict, 中断したか)。
    """
    # labels: 進捗に出す短い名前を「・」でつないだもの。
    labels = "・".join(s.label or s.name for s in group)
    # group_started: グループ全体の所要時間を測る開始時刻。
    group_started = time.monotonic()
    print_progress(f"{labels} を並行で実行中…")
    # finished: 中断の前に終わったsuiteの結果（定義の位置 → 結果dict）。
    finished: dict[int, dict] = {}
    # interrupted: 中断を受けたか。
    interrupted = False
    # pool: suiteの数だけスレッドを持つ実行器（各suiteは子プロセスを待つだけなので CPU は食わない）。
    pool = ThreadPoolExecutor(max_workers=len(group), thread_name_prefix="suite")
    # futures: 実行中の処理 → 定義の位置。
    futures: dict[Future, int] = {pool.submit(_timed, suite.runner): i for i, suite in enumerate(group)}
    # pending: まだ終わっていない処理。
    pending = set(futures)
    try:
        # 1. 少しずつ待ち（Ctrl-C を受け取れるように時間を区切る）、終わったものから結果を受け取る。
        while pending and not interrupted:
            done, pending = wait(pending, timeout=0.2, return_when=FIRST_COMPLETED)
            for future in done:
                # future: 終わった処理。index: そのsuiteの定義の位置。
                index = futures[future]
                suite = group[index]
                try:
                    result, sec = future.result()
                except KeyboardInterrupt:
                    # runnerの中で割り込みを受けた（テストでの模擬など）。グループ全体を中断にする。
                    interrupted = True
                    continue
                except Exception as error:  # noqa: BLE001 — 1 つのsuiteの不具合でほかのsuiteの結果を失わないため
                    # runnerそのものの例外は、そのsuiteの失敗として記録する。
                    result = {
                        "name": suite.name, "code": 1, "sec": time.monotonic() - group_started,
                        "passed": 0, "failed": 1, "skipped": 0, "xfail": 0,
                        "failed_names": [f"runner の例外: {type(error).__name__}: {error}"], "tail": [],
                    }
                    sec = result["sec"]
                finished[index] = result
                print_status(f"完了: {suite.label or suite.name}（{_judge(result)}・{sec:.0f} 秒）")
    except KeyboardInterrupt:
        # 2. メインスレッドで Ctrl-C を受けた。
        interrupted = True
    if interrupted:
        # 3. 起動中の子プロセスを止め、各スレッドが後始末（DB コンテナの削除など）を終えるまで待つ。
        print_status("中断を受けたため、並行で実行中のテストを止めています…")
        on_interrupt()
    while True:
        try:
            pool.shutdown(wait=True)
            break
        except KeyboardInterrupt:
            # 後始末の待ちの最中にもう一度 Ctrl-C を受けても、止める操作をやり直して待ち続ける。
            interrupted = True
            on_interrupt()
    # 4. 定義の順に結果を並べる。終わっていなかったsuiteは中断の結果にする。
    # elapsed: グループの開始からの経過秒数（中断したsuiteの時間として使う）。
    elapsed = time.monotonic() - group_started
    results = [finished[i] if i in finished else _interrupted_result(s.name, elapsed, True) for i, s in enumerate(group)]
    print_status(f"並行グループが終わりました（{labels}・{elapsed:.0f} 秒）")
    return results, interrupted


def _groups(suites: list[SuiteSpec]) -> list[list[SuiteSpec]]:
    """suiteを「単独」と「連続した同じ並行グループ」の塊に分ける。

    Args:
        suites: 実行順に並べたsuite仕様。

    Returns:
        塊の一覧。単独のsuiteは要素 1 つの塊になる。
    """
    # chunks: 分けた塊。
    chunks: list[list[SuiteSpec]] = []
    for suite in suites:
        # suite: 振り分けるsuite。直前の塊と同じグループ名なら、その塊に足す。
        if suite.parallel_group is not None and chunks and chunks[-1][-1].parallel_group == suite.parallel_group:
            chunks[-1].append(suite)
        else:
            chunks.append([suite])
    return chunks


def execute_suites(
    suites: list[SuiteSpec],
    initially_skipped: list[tuple[str, str]],
    print_progress: Callable[[str], None] = _print_progress,
    print_status: Callable[[str], None] = _print_progress,
    on_interrupt: Callable[[], None] = lambda: None,
) -> ExecutionResult:
    """suiteを順番に（並行グループは同時に）実行し、中断した位置と後続の未実行を返す。

    Args:
        suites: 実行順に並べたsuite仕様。
        initially_skipped: CLIの選択により最初から省略したsuiteと理由。
        print_progress: suite開始時に進捗文を出す関数。
        print_status: suite完了時（所要時間・判定）の進捗を出す関数。
        on_interrupt: 並行グループで中断を受けたときに、起動中の子プロセスを止める関数。

    Returns:
        実行結果、省略suiteの一覧、中断の有無をまとめた値。
    """
    results: list[dict] = []  # 完了または中断したsuiteの結果を順番に保持する。
    skipped_suites = list(initially_skipped)  # CLI由来の省略記録を保ったまま追加する。
    interrupted = False  # KeyboardInterruptを受け取った実行かどうか。

    # 0. 並行グループ（2 つ以上の連続したsuite）は同時に流し、中断なら後続を未実行として記録する。
    # chunks: 単独のsuiteと並行グループに分けた塊。
    chunks = _groups(suites)
    # position: 次に流すsuiteの、suites の中での位置。
    position = 0
    for chunk in chunks:
        if len(chunk) >= 2:
            try:
                group_results, group_interrupted = _run_parallel_group(chunk, print_progress, print_status, on_interrupt)
            except KeyboardInterrupt:
                # 開始の進捗を出している最中の中断。まだどれも始まっていない。
                group_results = [_interrupted_result(chunk[0].name, 0.0, False)]
                group_interrupted = True
                skipped_suites.extend((pending.name, "⏹ 中断により未実行") for pending in chunk[1:])
            results.extend(group_results)
            position += len(chunk)
            if group_interrupted:
                interrupted = True
                skipped_suites.extend((pending.name, "⏹ 中断により未実行") for pending in suites[position:])
                break
            continue
        # 単独のsuiteは、これまでと同じ順次実行の処理で流す。
        serial = _execute_serial(chunk, suites[position + 1:], print_progress, print_status)
        results.extend(serial.results)
        position += 1
        if serial.interrupted:
            interrupted = True
            skipped_suites.extend(serial.skipped_suites)
            break

    return ExecutionResult(
        results=results,
        skipped_suites=skipped_suites,
        interrupted=interrupted,
    )


def _execute_serial(
    chunk: list[SuiteSpec],
    later: list[SuiteSpec],
    print_progress: Callable[[str], None],
    print_status: Callable[[str], None],
) -> ExecutionResult:
    """単独のsuite（1 つ）を流し、中断なら後続を未実行として返す（従来の順次実行と同じ動き）。

    Args:
        chunk: 流すsuite（要素 1 つ）。
        later: このsuiteより後ろのsuite（中断したら未実行として記録する）。
        print_progress: 開始の進捗を出す関数。
        print_status: 完了の進捗を出す関数。

    Returns:
        このsuiteの結果と、中断したときの未実行の一覧。
    """
    results: list[dict] = []  # このsuiteの結果。
    skipped_suites: list[tuple[str, str]] = []  # 中断したときの後続の未実行。
    interrupted = False  # KeyboardInterruptを受け取ったか。
    # suites: このsuiteと後続を並べたもの（中断時の未実行の記録に使う）。
    suites = chunk + later

    # 1. 指定された順でsuiteを実行し、失敗結果があっても次のsuiteへ進む。
    # index: 中断後に未実行となるsuiteの位置。suite: 現在の実行仕様。
    for index, suite in enumerate(chunk):
        # index: 中断した場合に未実行として記録する後続suiteの開始位置。
        # suite: 現在実行するsuite名・進捗文・runner関数をまとめた仕様。
        # suite_started: このsuiteの実行時間と割り込み位置を記録する開始時刻。
        suite_started = time.monotonic()
        try:
            print_progress(suite.progress)
        except KeyboardInterrupt:
            # 2. 進捗表示中の中断はrunner開始前なので、未開始だったことを明示して残す。
            # interrupted: 呼び出しを中断して未実行suiteを記録する状態。
            interrupted = True
            results.append({
                "name": suite.name, "code": 130, "sec": time.monotonic() - suite_started,
                "passed": 0, "failed": 0, "skipped": 0, "xfail": 0,
                "failed_names": [], "tail": ["進捗表示中に割り込みを受け、suiteは開始されませんでした"],
                "interrupted": True, "started": False,
            })
            skipped_suites.extend(
                (pending.name, "⏹ 中断により未実行") for pending in suites[index + 1:]
            )
            break

        try:
            # 3. suite固有のrunnerを呼び出し、返された集計結果を順番に追加する。
            # result: このsuiteの結果dict。
            result = suite.runner()
            results.append(result)
            if isinstance(result, dict):
                print_status(
                    f"完了: {suite.label or suite.name}（{_judge(result)}・{time.monotonic() - suite_started:.0f} 秒）"
                )
        except KeyboardInterrupt:
            # 4. 実行開始後の中断を記録し、後続suiteは呼び出さない。
            # interrupted: 呼び出しを中断して未実行suiteを記録する状態。
            interrupted = True
            results.append({
                "name": suite.name, "code": 130, "sec": time.monotonic() - suite_started,
                "passed": 0, "failed": 0, "skipped": 0, "xfail": 0,
                "failed_names": [], "tail": ["実行中に割り込みを受けました"],
                "interrupted": True, "started": True,
            })
            skipped_suites.extend(
                (pending.name, "⏹ 中断により未実行") for pending in suites[index + 1:]
            )
            break

    return ExecutionResult(
        results=results,
        skipped_suites=skipped_suites,
        interrupted=interrupted,
    )
