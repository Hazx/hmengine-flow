// flow-check 只读检查本地代理监听，或经 HTTP 入口验证完整远端链路。
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type proxyUser struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type proxyInbound struct {
	Type   string      `json:"type"`
	Listen string      `json:"listen"`
	Port   int         `json:"listen_port"`
	Users  []proxyUser `json:"users"`
}

type checkConfig struct {
	Inbounds []proxyInbound `json:"inbounds"`
}

func localAddress(in proxyInbound) string {
	host := in.Listen
	switch host {
	case "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	return net.JoinHostPort(host, strconv.Itoa(in.Port))
}

// procRoot 由调用方固定为 /proc；测试可传入隔离快照，不增加运行时配置项。
func health(configPath string, inbounds []proxyInbound, procRoot string) error {
	configPath, err := filepath.Abs(configPath)
	if err != nil {
		return errors.New("客户端配置路径无效")
	}
	pidData, err := os.ReadFile(filepath.Join(filepath.Dir(configPath), "client.pid"))
	if err != nil {
		return errors.New("无法读取客户端核心进程记录")
	}
	pidText := strings.TrimSpace(string(pidData))
	pid, err := strconv.Atoi(pidText)
	if err != nil || pid < 1 || strconv.Itoa(pid) != pidText {
		return errors.New("客户端核心进程记录无效")
	}
	process := filepath.Join(procRoot, pidText)
	core, coreErr := os.Stat(filepath.Join(filepath.Dir(configPath), "../bin/sing-box"))
	executable, exeErr := os.Stat(filepath.Join(process, "exe"))
	if coreErr != nil || exeErr != nil || !os.SameFile(core, executable) {
		return errors.New("客户端核心进程不存在或身份不匹配")
	}
	command, err := os.ReadFile(filepath.Join(process, "cmdline"))
	arguments := bytes.Split(bytes.TrimSuffix(command, []byte{0}), []byte{0})
	if err != nil || !bytes.HasSuffix(command, []byte{0}) || len(arguments) != 4 ||
		string(arguments[1]) != "run" || string(arguments[2]) != "-c" || string(arguments[3]) != configPath {
		return errors.New("客户端核心进程启动参数不匹配")
	}
	fds, err := os.ReadDir(filepath.Join(process, "fd"))
	if err != nil {
		return errors.New("无法读取客户端核心 socket")
	}
	owned := make(map[string]bool)
	for _, fd := range fds {
		link, err := os.Readlink(filepath.Join(process, "fd", fd.Name()))
		if err == nil && strings.HasPrefix(link, "socket:[") && strings.HasSuffix(link, "]") {
			owned[strings.TrimSuffix(strings.TrimPrefix(link, "socket:["), "]")] = true
		}
	}
	listeners, err := readListeners(process, owned)
	if err != nil {
		return err
	}
	for _, in := range inbounds {
		address, err := netip.ParseAddr(in.Listen)
		if err != nil || in.Port < 1 || in.Port > 65535 {
			return errors.New("本地代理监听配置无效")
		}
		endpoint := netip.AddrPortFrom(address.Unmap(), uint16(in.Port))
		if listeners[endpoint] {
			continue
		}
		// Go 在双栈 Linux 上可用 IPv6 通配 socket 承载映射的 IPv4 通配地址。
		if address.Is4In6() && address.Unmap().IsUnspecified() &&
			listeners[netip.AddrPortFrom(netip.IPv6Unspecified(), uint16(in.Port))] {
			continue
		}
		return fmt.Errorf("%s 入口未由客户端核心在配置地址和端口上监听", in.Type)
	}
	return nil
}

func readListeners(process string, owned map[string]bool) (map[netip.AddrPort]bool, error) {
	listeners := make(map[netip.AddrPort]bool)
	for _, table := range []string{"tcp", "tcp6"} {
		file, err := os.Open(filepath.Join(process, "net", table))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, errors.New("无法读取客户端 TCP 监听表")
		}
		scanner := bufio.NewScanner(file)
		for scanner.Scan() {
			fields := strings.Fields(scanner.Text())
			if len(fields) < 10 || fields[3] != "0A" || !owned[fields[9]] {
				continue
			}
			if endpoint, ok := procEndpoint(fields[1]); ok {
				listeners[endpoint] = true
			}
		}
		err = scanner.Err()
		file.Close()
		if err != nil {
			return nil, errors.New("客户端 TCP 监听表读取失败")
		}
	}
	return listeners, nil
}

func procEndpoint(text string) (netip.AddrPort, bool) {
	address, portText, ok := strings.Cut(text, ":")
	if !ok || (len(address) != 8 && len(address) != 32) {
		return netip.AddrPort{}, false
	}
	var raw [16]byte
	for offset := 0; offset < len(address); offset += 8 {
		word, err := strconv.ParseUint(address[offset:offset+8], 16, 32)
		if err != nil {
			return netip.AddrPort{}, false
		}
		binary.NativeEndian.PutUint32(raw[offset/2:], uint32(word))
	}
	port, err := strconv.ParseUint(portText, 16, 16)
	if err != nil || port == 0 {
		return netip.AddrPort{}, false
	}
	ip, ok := netip.AddrFromSlice(raw[:len(address)/2])
	return netip.AddrPortFrom(ip.Unmap(), uint16(port)), ok
}

func probe(in proxyInbound, target string) error {
	u, err := url.Parse(target)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
		return errors.New("探测地址必须为不带认证信息的 HTTP 或 HTTPS URL")
	}
	proxyURL := &url.URL{Scheme: "http", Host: localAddress(in)}
	if len(in.Users) > 0 {
		user := in.Users[0]
		proxyURL.User = url.UserPassword(user.Username, user.Password)
	}
	transport := &http.Transport{
		Proxy:               http.ProxyURL(proxyURL),
		DialContext:         (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
		TLSHandshakeTimeout: 10 * time.Second,
		DisableKeepAlives:   true,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	request, err := http.NewRequestWithContext(context.Background(), http.MethodHead, target, nil)
	if err != nil {
		return errors.New("探测请求创建失败")
	}
	response, err := client.Do(request)
	if err != nil {
		return errors.New("远端链路探测失败；请检查客户端日志、服务端认证、证书及上游代理")
	}
	defer response.Body.Close()
	if response.StatusCode == 407 || response.StatusCode >= 500 {
		return errors.New("远端链路返回代理认证或服务错误")
	}
	fmt.Printf("远端链路探测收到 HTTP %d。\n", response.StatusCode)
	return nil
}

func run(args []string) error {
	if len(args) < 2 || len(args) > 3 || (args[0] != "health" && args[0] != "probe") ||
		(args[0] == "health" && len(args) != 2) {
		return errors.New("用法：flow-check health 配置文件 | flow-check probe 配置文件 [URL]")
	}
	data, err := os.ReadFile(args[1])
	if err != nil {
		return errors.New("无法读取客户端运行配置")
	}
	var config checkConfig
	if json.Unmarshal(data, &config) != nil {
		return errors.New("客户端运行配置无效")
	}
	var httpIn, socksIn *proxyInbound
	for i := range config.Inbounds {
		in := &config.Inbounds[i]
		if in.Type == "http" {
			httpIn = in
		}
		if in.Type == "socks" {
			socksIn = in
		}
	}
	if httpIn == nil || socksIn == nil {
		return errors.New("客户端须同时配置 HTTP 和 SOCKS5 入口")
	}
	if args[0] == "health" {
		if httpIn.Port == socksIn.Port {
			return errors.New("HTTP 和 SOCKS5 入口端口不能相同")
		}
		return health(args[1], []proxyInbound{*httpIn, *socksIn}, "/proc")
	}
	target := "https://example.com/"
	if len(args) == 3 {
		target = args[2]
	}
	return probe(*httpIn, target)
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
