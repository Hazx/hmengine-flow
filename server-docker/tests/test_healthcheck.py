#!/usr/bin/env python3
"""Linux/WSL 健康检查回归：proc 快照、真实 TLS 监听与原生 proc 集成。"""
from contextlib import contextmanager
import ipaddress
import json
import os
from pathlib import Path
import select
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

SERVER = Path(__file__).resolve().parents[1]
TLS_HELPER = r'''
import json, os, socket, ssl, sys
cert, key, events = sys.argv[1:4]
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
listener = socket.socket()
listener.bind(('127.0.0.1', 0))
listener.listen(10)
print(json.dumps(dict(pid=os.getpid(), port=listener.getsockname()[1],
                     inode=os.readlink('/proc/self/fd/' + str(listener.fileno())))))
while True:
    conn, _ = listener.accept()
    with open(events, 'a') as out:
        out.write('accept\n')
    conn.settimeout(1)
    try:
        with context.wrap_socket(conn, server_side=True):
            pass
    except ssl.SSLEOFError:
        with open(events, 'a') as out:
            out.write('TLS EOF\n')
    except (OSError, ssl.SSLError):
        pass
    finally:
        conn.close()
'''


class HealthcheckTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        for tool in ('bash', 'jq', 'openssl'):
            if not shutil.which(tool):
                raise unittest.SkipTest(f'缺少验证工具：{tool}')
        if not Path('/proc/self/fd').is_dir():
            raise unittest.SkipTest('需要 Linux /proc')
        cls.source = (SERVER / 'build/IDR-healthcheck-sh').read_text()

    def setUp(self):
        self.area = tempfile.TemporaryDirectory(prefix='flow-health-')
        self.addCleanup(self.area.cleanup)
        self.root = Path(self.area.name)
        self.flow = self.root / 'flow_server'
        (self.flow / 'run').mkdir(parents=True)
        (self.flow / 'bin').mkdir()
        self.core = self.flow / 'bin/sing-box'
        self.core.write_text('test core identity')
        self.config = self.flow / 'run/config.json'
        self.pid_file = self.flow / 'run/server.pid'
        self.pid_file.write_text('4242\n')
        self.proc = self.root / 'proc'
        self.process = self.proc / '4242'
        (self.process / 'fd').mkdir(parents=True)
        (self.process / 'net').mkdir()
        (self.process / 'exe').symlink_to(self.core)
        self.cmdline('run', '-c', str(self.config))
        (self.process / 'fd/5').symlink_to('socket:[1001]')
        self.script = self.root / 'healthcheck.sh'
        self.write_script()
        self.configure()
        self.table('0.0.0.0')

    def write_script(self, proc=None, core=None):
        text = self.source.replace('/flow_server', str(self.flow))
        text = text.replace('core=' + str(self.core), 'core=' + shlex.quote(str(core or self.core)))
        text = text.replace('proc_root=/proc', 'proc_root=' + shlex.quote(str(proc or self.proc)))
        self.script.write_text(text)

    def cmdline(self, *args):
        (self.process / 'cmdline').write_bytes(
            b'\0'.join(os.fsencode(arg) for arg in (str(self.core), *args)) + b'\0')

    def configure(self, listen='0.0.0.0', port=8443):
        self.config.write_text(json.dumps({'inbounds': [{'listen': listen, 'listen_port': port}]}))

    def table(self, address, port=8443, inode=1001, state='0A'):
        parsed = ipaddress.ip_address(address)
        if isinstance(parsed, ipaddress.IPv6Address) and parsed.ipv4_mapped:
            parsed = parsed.ipv4_mapped
        packed = parsed.packed
        encoded = b''.join(packed[i:i + 4][::-1] for i in range(0, len(packed), 4)).hex().upper()
        name = 'tcp6' if len(packed) == 16 else 'tcp'
        row = (f'0: {encoded}:{port:04X} {"0" * len(encoded)}:0000 {state} '
               f'00000000:00000000 00:00000000 00000000 0 0 {inode} 1 0\n')
        (self.process / 'net' / name).write_text('sl local_address rem_address st tx_queue\n' + row)

    def check(self, healthy):
        result = subprocess.run(['bash', str(self.script)], text=True, capture_output=True, timeout=5)
        self.assertEqual(result.returncode == 0, healthy, result.stderr)

    def test_ipv4_and_ipv6_addresses(self):
        for address in ('0.0.0.0', '127.0.0.1', '192.0.2.38', '::', '::1',
                        '2001:db8::1', '2001:DB8:1:2:3:4:5:6', '::ffff:192.0.2.38',
                        '0:0:0:0:0:ffff:c000:226', '::ffff:0.0.0.0'):
            with self.subTest(address=address):
                self.configure(address)
                self.table(address)
                self.check(True)

    def test_mapped_wildcard_dual_stack(self):
        self.configure('::ffff:0.0.0.0')
        (self.process / 'net/tcp').unlink()
        self.table('::')
        self.check(True)

    def test_port_address_state_and_socket_ownership(self):
        cases = [dict(port=8444), dict(address='127.0.0.1'),
                 dict(state='01'), dict(state='06'), dict(inode=1002)]
        for changes in cases:
            with self.subTest(changes=changes):
                values = dict(address='0.0.0.0')
                values.update(changes)
                self.table(**values)
                self.check(False)

    def test_missing_or_invalid_pid(self):
        for value in ('', '0', '-1', 'other', '4243', '4242 4243'):
            with self.subTest(value=value):
                self.pid_file.write_text(value)
                self.check(False)
        self.pid_file.unlink()
        self.check(False)

    def test_other_executable(self):
        other = self.root / 'other-core'
        other.write_text('other')
        (self.process / 'exe').unlink()
        (self.process / 'exe').symlink_to(other)
        self.check(False)

    def test_wrong_process_arguments(self):
        for args in (('check', '-c', str(self.config)), ('run', '-c', '/other/config.json'),
                     ('run',), (), ('run', '-c', str(self.config), 'extra')):
            with self.subTest(args=args):
                self.cmdline(*args)
                self.check(False)

    def test_missing_socket_or_proc_table(self):
        (self.process / 'net/tcp').unlink()
        self.check(False)
        (self.process / 'net/tcp').write_text('')
        self.check(False)
        self.table('0.0.0.0')
        (self.process / 'fd/5').unlink()
        self.check(False)

    def test_invalid_configuration(self):
        for address in ('hostname', '256.0.0.1', '01.0.0.1', ':1', '1:', ':::1',
                        '1::2::3', '1::2:', ':1::2', '2001:db8:1:2:3:4:5:6:7', '::ffff:999.0.0.1'):
            with self.subTest(address=address):
                self.configure(address)
                self.check(False)
        for port in (0, 65536, 1.5, '8443', None):
            with self.subTest(port=port):
                self.configure(port=port)
                self.check(False)
        self.config.write_text('{')
        self.check(False)
        self.config.unlink()
        self.check(False)

    @contextmanager
    def tls_listener(self):
        cert, key = self.root / 'cert.pem', self.root / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt',
                        'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj',
                        '/CN=localhost', '-keyout', str(key), '-out', str(cert)],
                       check=True, capture_output=True)
        events = self.root / 'events.log'
        process = subprocess.Popen([sys.executable, '-u', '-c', TLS_HELPER, str(cert), str(key),
                                    str(events), 'run', '-c', str(self.config)],
                                   text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            self.assertTrue(select.select([process.stdout], [], [], 5)[0], 'TLS helper 启动超时')
            info = json.loads(process.stdout.readline())
            self.pid_file.write_text(str(info['pid']))
            self.configure('127.0.0.1', info['port'])
            yield info, events
        finally:
            process.terminate()
            process.communicate(timeout=5)

    def test_passive_checks_do_not_trigger_tls_eof(self):
        with self.tls_listener() as (info, events):
            # 实际进程的 exe/cmdline/fd；网络表使用同一 socket inode 的 proc 快照。
            self.process = self.proc / str(info['pid'])
            self.process.mkdir()
            for name in ('exe', 'cmdline', 'fd'):
                (self.process / name).symlink_to(f'/proc/{info["pid"]}/{name}')
            (self.process / 'net').mkdir()
            self.table('127.0.0.1', info['port'], int(info['inode'][8:-1]))
            self.write_script(core=sys.executable)
            # 对照旧探测方式：只连接 TCP 随后关闭，真实 TLS 服务记录 EOF。
            with socket.create_connection(('127.0.0.1', info['port']), timeout=2):
                pass
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                if events.exists() and 'TLS EOF' in events.read_text():
                    break
                time.sleep(0.02)
            self.assertEqual(events.read_text(), 'accept\nTLS EOF\n')
            for _ in range(3):
                self.check(True)
            time.sleep(0.05)
            self.assertEqual(events.read_text(), 'accept\nTLS EOF\n')

    def test_native_proc_listener(self):
        if not Path('/proc/net/tcp').read_text().strip():
            self.skipTest('当前内核不提供 /proc/net/tcp 内容，原生 proc 集成需 Linux 环境')
        with self.tls_listener() as (info, events):
            self.write_script(proc=Path('/proc'), core=sys.executable)
            self.check(True)
            self.assertFalse(events.exists())
        self.check(False)


if __name__ == '__main__':
    unittest.main(verbosity=2)
