"""运行应用构建，并在失败时输出对应变体的完整 Lint 报告。"""
import os
import subprocess
import sys
from proxy import arguments
from pathlib import Path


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


if __name__ == '__main__':
    variant, jobs = sys.argv[1:]
    if variant not in ('debug', 'release') or not jobs.isdigit() or int(jobs) < 1:
        raise SystemExit('构建参数无效')
    command = ['gradle', '--no-daemon', '--console=plain', '--max-workers=' + jobs] + arguments(os.environ)
    # 不打印含代理认证信息的命令行。
    status = subprocess.run(command + ['testDebugUnitTest', 'lint' + variant.title(), 'assemble' + variant.title()]).returncode
    if status:
        print_lint_report(variant)
        raise SystemExit('Gradle 构建失败，退出码 ' + str(status))
