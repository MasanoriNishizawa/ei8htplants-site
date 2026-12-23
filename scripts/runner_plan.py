"""選択結果とrunner関数から、順序付きsuite実行計画を作る。

並行にするとき（parallel=True）の並び:
    1. tsc → 本番ビルド → テストランナー（unittest）を順番に（ビルドは CPU を多く使い、型の誤りを先に知りたいため）
    2. Vitest を単独で（CPU を多く使うので、ほかと重ねない。重ねると 2.4 倍遅くなった実績がある）
    3. pytest（バックエンド）と pytest（分析ダッシュボード）だけを並行に（どちらも CPU より待ち時間が多く軽い）。
       DB テスト用の一時コンテナは pytest（バックエンド）の終了時に必ず削除され、グループが終わるまで次へ進まないため、
       Playwright の前にはコンテナも残らない
    4. Playwright を最後に単独で（CPU の取り合いで画面テストが不安定になった実績があるため、ほかと重ねない）
直列（parallel=False、--serial）のときは、従来どおり Vitest → Playwright → pytest → 分析の順に 1 つずつ流す。
"""
from dataclasses import dataclass
from typing import Callable

try:
    from .runner_execution import SuiteSpec
    from .runner_selection import TestSelection
except ImportError:
    from runner_execution import SuiteSpec
    from runner_selection import TestSelection


@dataclass(frozen=True)
class SuiteRunners:
    """suite計画へ渡す実行関数をまとめる。

    Attributes:
        tsc: TypeScript型チェックを実行する関数。
        build: 本番ビルドを実行する関数。
        runner_tests: テストランナー自身の回帰テストを実行する関数。
        vitest: Vitestを対象ファイル指定付きで実行する関数。
        playwright: Playwrightを対象ファイル指定付きで実行する関数。
        pytest: Backend pytestを対象ファイル指定付きで実行する関数。
        analytics: Analytics pytestを実行する関数。
    """

    tsc: Callable[[], dict]
    build: Callable[[], dict]
    runner_tests: Callable[[], dict]
    vitest: Callable[[list[str] | None], dict]
    playwright: Callable[[list[str] | None], dict]
    pytest: Callable[[list[str] | None], dict]
    analytics: Callable[[], dict]


def build_suite_plan(
    selection: TestSelection,
    *,
    vitest_targets: list[str] | None,
    e2e_targets: list[str] | None,
    pytest_targets: list[str] | None,
    runners: SuiteRunners,
    parallel: bool = False,
) -> list[SuiteSpec]:
    """選択された実行関数と対象を束ね、実行の順（と並行グループ）に並べる。

    Args:
        selection: CLI選択モジュールが返したsuite実行可否。
        vitest_targets: Vitestに渡す対象ファイル。
        e2e_targets: Playwrightに渡す対象ファイル。
        pytest_targets: Backend pytestに渡す対象ファイル。
        runners: 各suiteの実処理を行う関数群。
        parallel: True なら Vitest を単独、pytest・分析だけを並行グループにし、Playwright を最後に回す。
            False なら従来どおりの順に 1 つずつ流す。

    Returns:
        実行順に並べたsuite仕様の一覧。
    """
    # 1. 型チェック・本番build・runner回帰テストは、部分実行でも先頭で必ず実行する。
    # suites: 必須suiteを既定の実行順で保持し、選択suiteを後ろへ追加する計画。
    suites = [
        SuiteSpec("TypeScript チェック（tsc）", "TypeScript チェック中…", runners.tsc),
        SuiteSpec("本番ビルド（tsc -b ＋ vite build）", "本番ビルドを確認中…", runners.build),
        SuiteSpec("テストランナー（unittest）", "テストランナーの回帰テスト中…", runners.runner_tests),
    ]

    # 2. 並行にするときは、Vitest は単独、pytest・分析だけを同じ並行グループに入れ、Playwright を最後に置く。
    if parallel:
        # group: 並行グループの名前（同じ名前の連続したsuiteが同時に流れる）。
        group = "unit"
        if selection.run_vitest:
            suites.append(SuiteSpec(
                "フロントのロジック（Vitest）", "Vitest（フロントロジック）を実行中…",
                lambda: runners.vitest(vitest_targets),
            ))
        if selection.run_pytest:
            suites.append(SuiteSpec(
                "バックエンド（pytest）", "pytest（バックエンド）を実行中…",
                lambda: runners.pytest(pytest_targets), parallel_group=group, label="pytest（バックエンド）",
            ))
        if selection.run_analytics:
            suites.append(SuiteSpec(
                "分析ダッシュボード（pytest）", "pytest（分析ダッシュボード）を実行中…",
                runners.analytics, parallel_group=group, label="pytest（分析ダッシュボード）",
            ))
        if selection.run_playwright:
            suites.append(SuiteSpec(
                "画面テスト（Playwright）", "Playwright（画面テスト）を実行中…",
                lambda: runners.playwright(e2e_targets), label="Playwright",
            ))
        return suites

    # 3. 直列のときは、選択されたsuiteだけを既存順序で追加し、対象引数は実行関数へ固定する。
    # lambdaの引数を束ねることで、suite実行時に指定済みの対象一覧を渡す。
    if selection.run_vitest:
        suites.append(SuiteSpec(
            "フロントのロジック（Vitest）", "Vitest（フロントロジック）を実行中…",
            lambda: runners.vitest(vitest_targets),
        ))
    if selection.run_playwright:
        suites.append(SuiteSpec(
            "画面テスト（Playwright）", "Playwright（画面テスト）を実行中…",
            lambda: runners.playwright(e2e_targets),
        ))
    if selection.run_pytest:
        suites.append(SuiteSpec(
            "バックエンド（pytest）", "pytest（バックエンド）を実行中…",
            lambda: runners.pytest(pytest_targets),
        ))
    if selection.run_analytics:
        suites.append(SuiteSpec(
            "分析ダッシュボード（pytest）", "pytest（分析ダッシュボード）を実行中…",
            runners.analytics,
        ))

    return suites
