// flow-check 检查本地代理协议，或经 HTTP 入口验证完整远端链路。
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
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

func health(in proxyInbound) error {
	conn, err := net.DialTimeout("tcp", localAddress(in), time.Second)
	if err != nil {
		return errors.New("本地代理端口无法连接")
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(time.Second))
	switch in.Type {
	case "http":
		// 缺少绝对目标 URL 的请求仅验证本地 HTTP 解析，不访问远端。
		_, err = io.WriteString(conn, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
		if err != nil {
			return errors.New("HTTP 入口写入失败")
		}
		response, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			return errors.New("HTTP 入口没有返回有效响应")
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusBadRequest && response.StatusCode != http.StatusProxyAuthRequired {
			return errors.New("HTTP 入口返回非预期响应")
		}
	case "socks":
		method := byte(0)
		if len(in.Users) > 0 {
			method = 2
		}
		if _, err = conn.Write([]byte{5, 1, method}); err != nil {
			return errors.New("SOCKS5 入口写入失败")
		}
		var response [2]byte
		if _, err = io.ReadFull(conn, response[:]); err != nil || response != [2]byte{5, method} {
			return errors.New("SOCKS5 入口协商失败")
		}
	default:
		return errors.New("未知代理入口类型")
	}
	return nil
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
		if err = health(*httpIn); err != nil {
			return err
		}
		return health(*socksIn)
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
