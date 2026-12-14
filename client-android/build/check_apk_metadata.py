"""按版本清单校验 aapt2 dump badging 输出。"""
import json
from pathlib import Path
import re
import sys


def check(badging, versions):
    package_lines = re.findall(r"^package:[ \t]*(.*)$", badging, re.MULTILINE)
    package_fields = {'name': [], 'versionName': [], 'versionCode': []}
    for line in package_lines:
        for field, value in re.findall(r"(?:^|[ \t])(name|versionName|versionCode)='([^']*)'", line):
            package_fields[field].append(value)

    min_sdks = re.findall(r"^(?:minSdkVersion|sdkVersion):[ \t]*'([^']*)'[ \t]*$", badging, re.MULTILINE)
    target_sdks = re.findall(r"^targetSdkVersion:[ \t]*'([^']*)'[ \t]*$", badging, re.MULTILINE)
    fields = (
        ('applicationId', versions['applicationId'], package_fields['name']),
        ('versionName', versions['project'], package_fields['versionName']),
        ('versionCode', versions['versionCode'], package_fields['versionCode']),
        ('minSdkVersion', versions['minSdk'], min_sdks),
        ('targetSdkVersion', versions['targetSdk'], target_sdks),
    )
    errors = []
    for field, expected, values in fields:
        if not values:
            errors.append(f'{field} 期望值 {expected!s}，实际字段缺失')
        elif any(value != str(expected) for value in values):
            actual = '、'.join(repr(value) for value in dict.fromkeys(values))
            errors.append(f'{field} 期望值 {expected!s}，实际值 {actual}')
    if errors:
        raise ValueError('\n'.join(errors))


if __name__ == '__main__':
    versions = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8'))
    badging = Path(sys.argv[2]).read_text(encoding='utf-8')
    try:
        check(badging, versions)
    except ValueError as error:
        raise SystemExit(f'APK 元数据校验失败\n{error}') from None
