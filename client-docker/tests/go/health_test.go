package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type healthFixture struct {
	t                  *testing.T
	root, config, proc string
	inbounds           []proxyInbound
}

func (f *healthFixture) write(path, content string) {
	f.t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		f.t.Fatal(err)
	}
}

func (f *healthFixture) link(path, target string) {
	f.t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		f.t.Fatal(err)
	}
	_ = os.Remove(path)
	if err := os.Symlink(target, path); err != nil {
		f.t.Fatal(err)
	}
}

func procRow(address string, port int, inode string) string {
	return fmt.Sprintf("0: %s:%04X %s:0000 0A 00000000:00000000 00:00000000 00000000 0 0 %s 1\n",
		address, port, strings.Repeat("0", len(address)), inode)
}

func newHealthFixture(t *testing.T) *healthFixture {
	t.Helper()
	if runtime.GOOS != "linux" {
		t.Skip("健康检查使用 Linux proc")
	}
	f := &healthFixture{t: t, root: t.TempDir(), inbounds: []proxyInbound{
		{Type: "http", Listen: "0.0.0.0", Port: 2079},
		{Type: "socks", Listen: "0.0.0.0", Port: 2080},
	}}
	f.config, f.proc = filepath.Join(f.root, "run/config.json"), filepath.Join(f.root, "proc")
	f.write(f.config, "{}")
	f.write(filepath.Join(f.root, "run/client.pid"), "4242\n")
	core := filepath.Join(f.root, "bin/sing-box")
	f.write(core, "core identity")
	f.link(filepath.Join(f.proc, "4242/exe"), core)
	f.write(filepath.Join(f.proc, "4242/cmdline"), core+"\x00run\x00-c\x00"+f.config+"\x00")
	f.link(filepath.Join(f.proc, "4242/fd/5"), "socket:[1001]")
	f.link(filepath.Join(f.proc, "4242/fd/6"), "socket:[1002]")
	f.write(filepath.Join(f.proc, "4242/net/tcp"), procRow("00000000", 2079, "1001")+procRow("00000000", 2080, "1002"))
	return f
}

func TestHealthRequiresBothOwnedListeners(t *testing.T) {
	for _, test := range []struct {
		name string
		edit func(*healthFixture)
	}{
		{"missing-http", func(f *healthFixture) {
			f.write(filepath.Join(f.proc, "4242/net/tcp"), procRow("00000000", 2080, "1002"))
		}},
		{"missing-socks", func(f *healthFixture) {
			f.write(filepath.Join(f.proc, "4242/net/tcp"), procRow("00000000", 2079, "1001"))
		}},
		{"wrong-address", func(f *healthFixture) { f.inbounds[0].Listen = "127.0.0.1" }},
		{"wrong-port", func(f *healthFixture) { f.inbounds[1].Port = 3080 }},
		{"invalid-address", func(f *healthFixture) { f.inbounds[0].Listen = "proxy.invalid" }},
		{"invalid-port", func(f *healthFixture) { f.inbounds[1].Port = 65536 }},
		{"foreign-socket", func(f *healthFixture) { f.link(filepath.Join(f.proc, "4242/fd/5"), "socket:[9001]") }},
		{"not-listening", func(f *healthFixture) {
			f.write(filepath.Join(f.proc, "4242/net/tcp"), strings.ReplaceAll(procRow("00000000", 2079, "1001"), " 0A ", " 01 "))
		}},
		{"missing-pid", func(f *healthFixture) { os.Remove(filepath.Join(f.root, "run/client.pid")) }},
		{"invalid-pid", func(f *healthFixture) { f.write(filepath.Join(f.root, "run/client.pid"), "../4242") }},
		{"dead-process", func(f *healthFixture) { f.write(filepath.Join(f.root, "run/client.pid"), "4243") }},
		{"wrong-executable", func(f *healthFixture) {
			f.write(filepath.Join(f.root, "other"), "other")
			f.link(filepath.Join(f.proc, "4242/exe"), filepath.Join(f.root, "other"))
		}},
		{"wrong-command", func(f *healthFixture) {
			f.write(filepath.Join(f.proc, "4242/cmdline"), "core\x00check\x00-c\x00"+f.config+"\x00")
		}},
		{"wrong-config", func(f *healthFixture) {
			f.write(filepath.Join(f.proc, "4242/cmdline"), "core\x00run\x00-c\x00/other/config.json\x00")
		}},
		{"missing-fds", func(f *healthFixture) { os.RemoveAll(filepath.Join(f.proc, "4242/fd")) }},
		{"missing-table", func(f *healthFixture) { os.Remove(filepath.Join(f.proc, "4242/net/tcp")) }},
		{"empty-table", func(f *healthFixture) { f.write(filepath.Join(f.proc, "4242/net/tcp"), "") }},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHealthFixture(t)
			if err := health(f.config, f.inbounds, f.proc); err != nil {
				t.Fatal("valid snapshot failed:", err)
			}
			test.edit(f)
			if err := health(f.config, f.inbounds, f.proc); err == nil {
				t.Fatal("invalid process/listener passed health")
			}
		})
	}
}

func TestHealthIPv6AndMappedAddresses(t *testing.T) {
	for _, test := range []struct{ listen, encoded, table string }{
		{"::", "00000000000000000000000000000000", "tcp6"},
		{"::1", "00000000000000000000000001000000", "tcp6"},
		{"2001:db8::1", "B80D0120000000000000000001000000", "tcp6"},
		{"::ffff:127.0.0.1", "0100007F", "tcp"},
		{"::ffff:0.0.0.0", "00000000000000000000000000000000", "tcp6"},
	} {
		t.Run(test.listen, func(t *testing.T) {
			f := newHealthFixture(t)
			os.Remove(filepath.Join(f.proc, "4242/net/tcp"))
			for i := range f.inbounds {
				f.inbounds[i].Listen = test.listen
			}
			f.write(filepath.Join(f.proc, "4242/net", test.table), procRow(test.encoded, 2079, "1001")+procRow(test.encoded, 2080, "1002"))
			if err := health(f.config, f.inbounds, f.proc); err != nil {
				t.Fatal(err)
			}
		})
	}
}

type healthHelperState struct {
	PID         int
	Inbounds    []proxyInbound
	Inodes      []string
	Connections int64
}

// 子进程持有真实的监听 fd，argv 与核心相同；测试统计它接受的连接数。
func TestMain(m *testing.M) {
	if os.Getenv("HM_FLOW_HEALTH_HELPER") == "1" {
		if err := healthHelper(); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		return
	}
	os.Exit(m.Run())
}

func healthHelper() error {
	configPath := os.Args[3]
	state := healthHelperState{PID: os.Getpid()}
	var listeners []*net.TCPListener
	var count atomic.Int64
	for _, kind := range []string{"http", "socks"} {
		listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
		if err != nil {
			return err
		}
		defer listener.Close()
		listeners = append(listeners, listener)
		raw, err := listener.SyscallConn()
		if err != nil {
			return err
		}
		var link string
		var linkErr error
		err = raw.Control(func(fd uintptr) { link, linkErr = os.Readlink(fmt.Sprintf("/proc/self/fd/%d", fd)) })
		if err != nil {
			return err
		}
		if linkErr != nil {
			return linkErr
		}
		state.Inodes = append(state.Inodes, strings.TrimSuffix(strings.TrimPrefix(link, "socket:["), "]"))
		state.Inbounds = append(state.Inbounds, proxyInbound{Type: kind, Listen: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port,
			Users: []proxyUser{{Username: "u", Password: "p"}}})
		go func() {
			for {
				conn, err := listener.Accept()
				if err != nil {
					return
				}
				count.Add(1)
				conn.Close()
			}
		}()
	}
	raw, _ := json.Marshal(checkConfig{Inbounds: state.Inbounds})
	if err := os.WriteFile(configPath, raw, 0600); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(configPath), "client.pid"), []byte(strconv.Itoa(state.PID)+"\n"), 0600); err != nil {
		return err
	}
	encoder := json.NewEncoder(os.Stdout)
	if err := encoder.Encode(state); err != nil {
		return err
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		if scanner.Text() == "close-socks" {
			listeners[1].Close()
		}
		state.Connections = count.Load()
		if err := encoder.Encode(state); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func runPassiveHealthTest(t *testing.T, native bool) {
	f := newHealthFixture(t)
	if native {
		table, err := os.ReadFile("/proc/net/tcp")
		if err != nil || len(strings.TrimSpace(string(table))) == 0 {
			t.Skip("当前内核不提供 TCP proc 表，原生集成需 Linux 环境")
		}
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	f.link(filepath.Join(f.root, "bin/sing-box"), executable)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	child := exec.CommandContext(ctx, executable, "run", "-c", f.config)
	child.Env = append(os.Environ(), "HM_FLOW_HEALTH_HELPER=1")
	child.Stderr = os.Stderr
	stdin, _ := child.StdinPipe()
	stdout, _ := child.StdoutPipe()
	if err = child.Start(); err != nil {
		cancel()
		t.Fatal(err)
	}
	t.Cleanup(func() { stdin.Close(); cancel(); child.Wait() })
	decoder := json.NewDecoder(stdout)
	var state healthHelperState
	if err = decoder.Decode(&state); err != nil {
		t.Fatal(err)
	}
	if native {
		f.proc = "/proc"
	} else {
		os.RemoveAll(filepath.Join(f.proc, "4242"))
		process := filepath.Join(f.proc, strconv.Itoa(state.PID))
		for _, name := range []string{"exe", "cmdline", "fd"} {
			f.link(filepath.Join(process, name), filepath.Join("/proc", strconv.Itoa(state.PID), name))
		}
		f.write(filepath.Join(process, "net/tcp"), procRow("0100007F", state.Inbounds[0].Port, state.Inodes[0])+procRow("0100007F", state.Inbounds[1].Port, state.Inodes[1]))
	}
	for i := 0; i < 3; i++ {
		if err = health(f.config, state.Inbounds, f.proc); err != nil {
			t.Fatal(err)
		}
	}
	if native {
		if err = run([]string{"health", f.config}); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(50 * time.Millisecond)
	fmt.Fprintln(stdin, "status")
	if err = decoder.Decode(&state); err != nil || state.Connections != 0 {
		t.Fatalf("passive health created connections: %+v, %v", state, err)
	}
	fmt.Fprintln(stdin, "close-socks")
	if err = decoder.Decode(&state); err != nil {
		t.Fatal(err)
	}
	if err = health(f.config, state.Inbounds, f.proc); err == nil {
		t.Fatal("closed SOCKS listener passed health")
	}
}

func TestPassiveHealthDoesNotConnect(t *testing.T) { runPassiveHealthTest(t, false) }
func TestNativeProcHealth(t *testing.T)            { runPassiveHealthTest(t, true) }
