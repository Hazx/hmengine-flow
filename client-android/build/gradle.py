"""运行应用构建，并在失败时输出对应变体的完整 Lint 报告。"""
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from proxy import arguments


GRADLE_TIMEOUT = '30m'
INIT_SCRIPT = Path(__file__).with_name('gradle-progress.init.gradle').resolve()


def print_lint_report(variant, root=None):
    root = Path.cwd() if root is None else Path(root)
    candidates = [
        root / 'app/build/reports' / ('lint-results-' + variant + '.txt'),
        root / 'app/build/intermediates/lint_intermediate_text_report' / variant /
        ('lintReport' + variant.title()) / ('lint-results-' + variant + '.txt'),
    ]
    for path in candidates:
        try:
            report = path.read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        print('\nAndroid Lint 完整文本报告：' + str(path.relative_to(root)), flush=True)
        print(report, end='' if report.endswith('\n') else '\n', flush=True)
        break


def run_gradle(variant, jobs, offline):
    command = [
        'timeout', '--kill-after=15s', GRADLE_TIMEOUT,
        'gradle', '--no-daemon', '--console=plain', '--max-workers=' + jobs,
        '--init-script', str(INIT_SCRIPT),
    ]
    if offline:
        command.append('--offline')
    command.extend(arguments(os.environ))
    command.extend(['testDebugUnitTest', 'lint' + variant.title(), 'assemble' + variant.title()])

    with TemporaryDirectory(prefix='hmflow-gradle-') as directory:
        stage_file = Path(directory) / 'last-stage'
        env = {**os.environ, 'HMFLOW_GRADLE_STAGE_FILE': str(stage_file)}
        # 不打印含代理认证信息的命令行。
        status = subprocess.run(command, env=env).returncode
        if status:
            print_lint_report(variant)
            if status == 124:
                try:
                    stage = stage_file.read_text(encoding='utf-8').strip()
                except FileNotFoundError:
                    stage = '启动 Gradle'
                print(f'Gradle 构建超时（{GRADLE_TIMEOUT}），最后阶段：{stage or "启动 Gradle"}', file=sys.stderr)
                raise SystemExit(status)
            raise SystemExit('Gradle 构建失败，退出码 ' + str(status))


if __name__ == '__main__':
    variant, jobs, offline = sys.argv[1:]
    if (variant not in ('debug', 'release') or not jobs.isdigit() or int(jobs) < 1
            or offline not in ('true', 'false')):
        raise SystemExit('构建参数无效')
    run_gradle(variant, jobs, offline == 'true')
