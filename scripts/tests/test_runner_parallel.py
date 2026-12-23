"""並行グループの実行（scripts/runner_execution.py・runner_plan.py）と、子プロセスの一括中断（runner_process.py）の回帰テスト。"""
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scripts import run_tests, runner_plan, runner_process
from scripts.runner_execution import SuiteSpec, execute_suites
from scripts.runner_selection import select_tests


def _ok(name, **extra):
    """成功した結果dictを作る。

    Args:
        name: suite名。
        **extra: 上書きする項目（failed など）。

    Returns:
        ログに使える形の結果dict。
    """
    # 1. 成功の既定値に、指定した項目を重ねる。
    result = {"name": name, "code": 0, "sec": 0.1, "passed": 1, "failed": 0, "skipped": 0, "xfail": 0,
              "failed_names": [], "tail": []}
    result.update(extra)
    return result


class TestParallelGroup(unittest.TestCase):
    """同じ並行グループのsuiteが同時に流れ、結果が定義の順に集まることを確かめる。"""

    def test_同じグループのsuiteは同時に動き結果は定義の順に並ぶ(self):
        """3 つが同時に待ち合わせ（Barrier）できれば並行。終わる順が逆でも結果は定義の順。"""
        # barrier: 3 つのsuiteがそろうまで待つ。直列なら 1 つ目が待ちきれずに BrokenBarrierError になる。
        barrier = threading.Barrier(3, timeout=5)
        # finish_order: 終わった順の記録。

        finish_order: list[str] = []

        def runner(name, delay):
            """待ち合わせのあと、delay 秒待ってから成功を返す。"""
            def run():
                barrier.wait()
                time.sleep(delay)
                finish_order.append(name)
                return _ok(name)
            return run

        suites = [
            SuiteSpec("A", "A中", runner("A", 0.3), parallel_group="g", label="A"),
            SuiteSpec("B", "B中", runner("B", 0.15), parallel_group="g", label="B"),
            SuiteSpec("C", "C中", runner("C", 0.0), parallel_group="g", label="C"),
        ]
        progress: list[str] = []
        status: list[str] = []
        execution = execute_suites(suites, [], print_progress=progress.append, print_status=status.append)

        # 1. 全部成功し（待ち合わせできた＝同時に動いた）、結果は定義の順、終わった順は逆。
        self.assertEqual([r["name"] for r in execution.results], ["A", "B", "C"])
        self.assertTrue(all(r["code"] == 0 for r in execution.results), execution.results)
        self.assertEqual(finish_order, ["C", "B", "A"])
        self.assertFalse(execution.interrupted)
        # 2. 開始は「〜を並行で実行中」、完了は suite ごとに判定と時間、最後にグループの終わりを出す。
        self.assertEqual(progress, ["A・B・C を並行で実行中…"])
        self.assertEqual([m.split("（")[0] for m in status[:3]], ["完了: C", "完了: B", "完了: A"])
        self.assertTrue(all("成功" in m and "秒" in m for m in status[:3]))
        self.assertTrue(status[-1].startswith("並行グループが終わりました"))

    def test_単独のsuiteはグループが終わってから流れる(self):
        """並行グループのあとの単独suite（Playwright 役）は、グループの全部が終わってから始まる。"""
        # events: 開始・終了の記録。
        events: list[str] = []
        lock = threading.Lock()

        def runner(name, delay):
            """開始と終了を記録する。"""
            def run():
                with lock:
                    events.append(f"start:{name}")
                time.sleep(delay)
                with lock:
                    events.append(f"end:{name}")
                return _ok(name)
            return run

        suites = [
            SuiteSpec("先", "先中", runner("先", 0.0)),
            SuiteSpec("V", "V中", runner("V", 0.2), parallel_group="g"),
            SuiteSpec("P", "P中", runner("P", 0.1), parallel_group="g"),
            SuiteSpec("E2E", "E2E中", runner("E2E", 0.0)),
        ]
        execution = execute_suites(suites, [], print_progress=lambda m: None, print_status=lambda m: None)

        # 1. 先 → （V と P が重なる）→ E2E の順。E2E は V・P の両方が終わってから始まる。
        self.assertEqual(events[:2], ["start:先", "end:先"])
        self.assertLess(events.index("start:P"), events.index("end:V"), "V と P は重なって動く")
        self.assertGreater(events.index("start:E2E"), max(events.index("end:V"), events.index("end:P")))
        self.assertEqual([r["name"] for r in execution.results], ["先", "V", "P", "E2E"])

    def test_グループの1つが失敗や例外でもほかの結果は失わない(self):
        """失敗の結果はそのまま、runner の例外はそのsuiteの失敗として記録し、残りは成功のまま集まる。"""
        def boom():
            """runner の不具合を模擬する。"""
            raise ValueError("壊れた")

        suites = [
            SuiteSpec("落ちる", "中", lambda: _ok("落ちる", code=1, failed=2, failed_names=["t1", "t2"]), parallel_group="g"),
            SuiteSpec("例外", "中", boom, parallel_group="g"),
            SuiteSpec("通る", "中", lambda: _ok("通る"), parallel_group="g"),
            SuiteSpec("後続", "中", lambda: _ok("後続")),
        ]
        execution = execute_suites(suites, [], print_progress=lambda m: None, print_status=lambda m: None)

        names = [r["name"] for r in execution.results]
        self.assertEqual(names, ["落ちる", "例外", "通る", "後続"], "失敗があっても後続は流れる")
        self.assertEqual(execution.results[0]["failed_names"], ["t1", "t2"])
        self.assertEqual(execution.results[1]["code"], 1)
        self.assertIn("ValueError: 壊れた", execution.results[1]["failed_names"][0])
        self.assertEqual(execution.results[2]["code"], 0)
        self.assertFalse(execution.interrupted)

    def test_グループ中の中断で実行中のsuiteを止め後続を未実行として記録する(self):
        """1 つが中断を受けたら on_interrupt を呼び、止まるのを待って中断の結果を残し、後続は呼ばない。"""
        # stopped: on_interrupt（子プロセスを止める役）が呼ばれた合図。長いsuiteはこれを待って終わる。
        stopped = threading.Event()

        def interrupt():
            """少し待ってから中断を受けたことにする。"""
            time.sleep(0.1)
            raise KeyboardInterrupt

        def long_running():
            """止められるまで動き続ける（止められたら、止められたときの結果を返す）。"""
            stopped.wait(5)
            return _ok("長い", code=-15)

        later = Mock(return_value=_ok("後続"))
        suites = [
            SuiteSpec("すぐ終わる", "中", lambda: _ok("すぐ終わる"), parallel_group="g"),
            SuiteSpec("中断", "中", interrupt, parallel_group="g"),
            SuiteSpec("長い", "中", long_running, parallel_group="g"),
            SuiteSpec("後続", "中", later),
        ]
        execution = execute_suites(
            suites, [("前から省略", "省略（関連なし）")],
            print_progress=lambda m: None, print_status=lambda m: None, on_interrupt=stopped.set,
        )

        # 1. 中断になり、止める役が呼ばれ、後続は呼ばれない。
        self.assertTrue(execution.interrupted)
        self.assertTrue(stopped.is_set())
        later.assert_not_called()
        # 2. 中断の前に終わったものは本来の結果、終わっていなかったものは中断（130・開始済み）。
        by_name = {r["name"]: r for r in execution.results}
        self.assertEqual(by_name["すぐ終わる"]["code"], 0)
        for name in ("中断", "長い"):
            self.assertEqual(by_name[name]["code"], 130)
            self.assertTrue(by_name[name]["interrupted"])
            self.assertTrue(by_name[name]["started"])
        self.assertEqual(execution.skipped_suites, [("前から省略", "省略（関連なし）"), ("後続", "⏹ 中断により未実行")])


class TestParallelPlan(unittest.TestCase):
    """並行の計画（parallel=True）の並びを確かめる。"""

    def test_並行の計画は直列の3つ次にVitest単独そしてpytestと分析を並行し最後にPlaywright(self):
        """tsc・ビルド・unittest・Vitest は単独、pytest・分析だけ同じグループ、Playwright は最後に単独。"""
        selection = select_tests(None, None, None, False, False)
        runners = runner_plan.SuiteRunners(*(Mock(return_value={}) for _ in range(7)))
        plan = runner_plan.build_suite_plan(
            selection, vitest_targets=None, e2e_targets=None, pytest_targets=None, runners=runners, parallel=True,
        )
        self.assertEqual(
            [(s.name, s.parallel_group) for s in plan],
            [
                ("TypeScript チェック（tsc）", None),
                ("本番ビルド（tsc -b ＋ vite build）", None),
                ("テストランナー（unittest）", None),
                ("フロントのロジック（Vitest）", None),
                ("バックエンド（pytest）", "unit"),
                ("分析ダッシュボード（pytest）", "unit"),
                ("画面テスト（Playwright）", None),
            ],
        )

    def test_並行の計画でも選ばなかったsuiteは入らない(self):
        """pytest だけを選んだときは、グループは pytest 1 つだけ（並行にはならない）。"""
        selection = select_tests(None, None, ["tests/x.py"], False, False)
        runners = runner_plan.SuiteRunners(*(Mock(return_value={}) for _ in range(7)))
        plan = runner_plan.build_suite_plan(
            selection, vitest_targets=None, e2e_targets=None, pytest_targets=["tests/x.py"], runners=runners, parallel=True,
        )
        self.assertEqual([s.name for s in plan][3:], ["バックエンド（pytest）"])
        plan[3].runner()
        runners.pytest.assert_called_once_with(["tests/x.py"])


class TestMainParallel(unittest.TestCase):
    """main の既定（並行）で、結果の集約・終了コード・中断の後始末を確かめる。"""

    def _patches(self, temp_dir, argv, **runners):
        """main を動かすための差し替えをまとめる。

        Args:
            temp_dir: ログを書く一時フォルダ。
            argv: コマンドライン引数。
            **runners: run_tsc などの差し替え（指定が無ければ成功を返す）。

        Returns:
            patch の一覧。
        """
        # 1. 指定のないrunnerは成功を返すように差し替える。
        defaults = {
            "run_tsc": Mock(return_value=_ok("TypeScript チェック（tsc）")),
            "run_build": Mock(return_value=_ok("本番ビルド（tsc -b ＋ vite build）")),
            "run_runner_tests": Mock(return_value=_ok("テストランナー（unittest）")),
            "run_vitest": Mock(return_value=_ok("フロントのロジック（Vitest）")),
            "run_playwright": Mock(return_value=_ok("画面テスト（Playwright）")),
            "run_pytest": Mock(return_value=_ok("バックエンド（pytest）")),
            "run_analytics": Mock(return_value=_ok("分析ダッシュボード（pytest）")),
        }
        defaults.update(runners)
        return [
            patch.object(run_tests, "LOG", Path(temp_dir) / "log.md"),
            patch.object(run_tests, "ROOT", Path(temp_dir)),
            patch.object(run_tests, "git_info", return_value="`t`"),
            patch.object(sys, "argv", argv),
            *(patch.object(run_tests, name, mock) for name, mock in defaults.items()),
        ]

    def _run_main(self, argv, **runners):
        """差し替えた状態で main を動かし、(終了コード, ログ) を返す。"""
        with tempfile.TemporaryDirectory() as temp_dir:
            patches = self._patches(temp_dir, argv, **runners)
            for p in patches:
                p.start()
            try:
                code = run_tests.main()
            finally:
                for p in reversed(patches):
                    p.stop()
            log = (Path(temp_dir) / "log.md").read_text(encoding="utf-8")
        return code, log

    def test_並行グループの1つが失敗すると終了コード1で全部の行と失敗名がログに残る(self):
        """pytest だけ失敗しても、Vitest・分析・Playwright の行も残り、終了コードは 1。"""
        failing = Mock(return_value=_ok("バックエンド（pytest）", code=1, failed=1, failed_names=["tests/a.py::test_x"]))
        code, log = self._run_main(["run_tests.py", "--note", "並行"], run_pytest=failing)
        self.assertEqual(code, 1)
        for name in ("フロントのロジック（Vitest）", "バックエンド（pytest）", "分析ダッシュボード（pytest）", "画面テスト（Playwright）"):
            self.assertIn(f"| {name} |", log)
        self.assertIn("- バックエンド（pytest）：`tests/a.py::test_x`", log)
        self.assertIn("❌ 失敗あり", log)
        # 表の並びは実行の順（Playwright が最後）。
        self.assertLess(log.index("| 分析ダッシュボード（pytest） |"), log.index("| 画面テスト（Playwright） |"))

    def test_全部成功なら終了コード0(self):
        """並行でも全部成功なら 0 と「全部成功」。"""
        code, log = self._run_main(["run_tests.py"])
        self.assertEqual(code, 0)
        self.assertIn("✅ 全部成功", log)

    def test_並行グループの中断で130を返し子プロセスを止め合図は終わったら下ろす(self):
        """pytest（並行グループ内）が中断を受けたら、cancel_all_processes が呼ばれ、Playwright は未実行、終了後は合図が下りている。"""
        playwright = Mock(return_value=_ok("画面テスト（Playwright）"))
        with patch.object(run_tests, "cancel_all_processes", wraps=runner_process.cancel_all_processes) as cancel:
            code, log = self._run_main(
                ["run_tests.py"], run_pytest=Mock(side_effect=KeyboardInterrupt), run_playwright=playwright,
            )
        self.assertEqual(code, 130)
        cancel.assert_called()
        playwright.assert_not_called()
        self.assertIn("| 画面テスト（Playwright） | ⏹ 中断により未実行 |", log)
        self.assertFalse(runner_process.is_cancelled(), "main の終わりで中断の合図を下ろす")


class TestElapsedTime(unittest.TestCase):
    """ログの「かかった時間」が、並行のときに実時間になることを確かめる。"""

    def test_実時間を渡すとかかった時間は合計ではなく実時間になる(self):
        """2 つの枠が 100 秒ずつでも、実時間 120 秒を渡せば 120 秒と記録する。渡さなければ従来どおり合計 200 秒。"""
        from scripts.runner_log import make_entry
        results = [_ok("A", sec=100), _ok("B", sec=100)]
        self.assertIn("**かかった時間**：120 秒", make_entry(results, "", [], git_revision="`t`", elapsed=120))
        self.assertIn("**かかった時間**：200 秒", make_entry(results, "", [], git_revision="`t`"))


class TestProcessCancel(unittest.TestCase):
    """別スレッドで動く子プロセスを、メインスレッドから一括で止められることを確かめる。"""

    def tearDown(self):
        """ほかのテストに中断の合図を残さない。"""
        runner_process.reset_cancel()

    def test_cancel_all_processesで別スレッドの子プロセスが止まり以後は起動しない(self):
        """30 秒眠る子プロセスを別スレッドで動かし、cancel で数秒以内に戻る。合図の間は新しく起動しない。"""
        # outcome: 別スレッドの run_process の戻り値。
        outcome: list = []
        thread = threading.Thread(
            target=lambda: outcome.append(runner_process.run_process(
                [sys.executable, "-c", "import time; time.sleep(30)"], Path("."))),
        )
        thread.start()
        # 1. 起動して登録簿に載るまで待つ。
        deadline = time.monotonic() + 5
        while not runner_process._ACTIVE and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(runner_process._ACTIVE, "起動中の子プロセスが登録される")
        # 2. 止める。スレッドはすぐに戻り、終了コードは 0 以外、登録簿は空になる。
        started = time.monotonic()
        runner_process.cancel_all_processes()
        thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertLess(time.monotonic() - started, 8)
        self.assertNotEqual(outcome[0][0], 0)
        self.assertFalse(runner_process._ACTIVE)
        # 3. 合図が立っている間は新しいコマンドを起動しない。下ろせばまた起動できる。
        self.assertEqual(runner_process.run_process([sys.executable, "-c", "print(1)"], Path("."))[0], 130)
        runner_process.reset_cancel()
        self.assertEqual(runner_process.run_process([sys.executable, "-c", "print(1)"], Path("."))[0], 0)

    def test_envを指定すると子プロセスに渡る(self):
        """run_process の env が子プロセスの環境変数になる（DB テストのコンテナ名の受け渡し）。"""
        code, out, _ = runner_process.run_process(
            [sys.executable, "-c", "import os; print(os.environ.get('POINTS_V2_TEST_CONTAINER'))"],
            Path("."), {"POINTS_V2_TEST_CONTAINER": "claude-points-test-041", "PATH": "/usr/bin:/bin"},
        )
        self.assertEqual((code, out.strip()), (0, "claude-points-test-041"))


if __name__ == "__main__":
    unittest.main()
