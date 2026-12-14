"""将构建代理转换为 SDK Manager 和 Gradle 共用的 JVM 系统属性。"""
from urllib.parse import urlsplit, unquote


def arguments(env):
    args = []
    for scheme in ('http', 'https'):
        raw = env.get(scheme + '_proxy', env.get(scheme.upper() + '_PROXY', ''))
        if not raw:
            continue
        value = urlsplit(raw if '://' in raw else 'http://' + raw)
        if value.scheme != 'http' or not value.hostname:
            raise ValueError('构建代理须为 http:// 地址')
        for key, content in [('Host', value.hostname), ('Port', str(value.port or 80)), ('User', unquote(value.username or '')), ('Password', unquote(value.password or ''))]:
            if content:
                args.append('-D' + scheme + '.proxy' + key + '=' + content)
    bypass = env.get('no_proxy', env.get('NO_PROXY', ''))
    hosts = []
    for host in bypass.split(','):
        host = host.strip()
        if not host or '/' in host:
            continue
        hosts.append('*' + host if host.startswith('.') else host)
    if hosts:
        args += ['-Dhttp.nonProxyHosts=' + '|'.join(hosts), '-Dhttps.nonProxyHosts=' + '|'.join(hosts)]
    return args
