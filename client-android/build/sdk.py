"""为 SDK Manager 继承构建代理，不回显带认证信息的 JVM 参数。"""
import os
import shlex
import subprocess
import sys
from proxy import arguments

env = dict(os.environ)
env['SDKMANAGER_OPTS'] = shlex.join(arguments(env))
raise SystemExit(subprocess.run([os.path.join(env['ANDROID_HOME'], 'cmdline-tools/latest/bin/sdkmanager')] + sys.argv[1:], env=env).returncode)
