package dns

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	D "github.com/miekg/dns"
)

// 每次查询总计最多五秒；混合模式为备用传输预留时间。
const hmflowDNSQueryTimeout = 5 * time.Second
const hmflowDNSPrimaryTimeout = 2 * time.Second

type hmflowDNSDial func(context.Context, string, string) (net.Conn, error)

func hmflowDNSExchange(ctx context.Context, query *D.Msg, mode, address string, dial hmflowDNSDial) (*D.Msg, error) {
	var networks []string
	switch mode {
	case "udp-tcp":
		networks = []string{"udp", "tcp"}
	case "tcp-udp":
		networks = []string{"tcp", "udp"}
	case "udp", "tcp":
		networks = []string{mode}
	default:
		return nil, fmt.Errorf("HMFlow: invalid DNS query mode %q", mode)
	}
	ctx, cancel := context.WithTimeout(ctx, hmflowDNSQueryTimeout)
	defer cancel()
	var failures []error
	for i, network := range networks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		attempt, end := context.WithCancel(ctx)
		if i == 0 && len(networks) > 1 {
			end()
			budget := hmflowDNSPrimaryTimeout
			if deadline, ok := ctx.Deadline(); ok && time.Until(deadline)/2 < budget {
				budget = time.Until(deadline) / 2
			}
			attempt, end = context.WithTimeout(ctx, budget)
		}
		msg, err := hmflowDNSAttempt(attempt, query, network, address, dial)
		end()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err == nil {
			return msg, nil
		}
		failures = append(failures, fmt.Errorf("%s: %w", network, err))
	}
	return nil, fmt.Errorf("HMFlow: DNS query failed (%s): %w", mode, errors.Join(failures...))
}

func hmflowDNSAttempt(ctx context.Context, query *D.Msg, network, address string, dial hmflowDNSDial) (*D.Msg, error) {
	conn, err := dial(ctx, network, address)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	// 关闭 socket 使取消、首选超时和进程退出及时中断读写。
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	timeout := hmflowDNSQueryTimeout
	if deadline, ok := ctx.Deadline(); ok {
		timeout = time.Until(deadline)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	client := &D.Client{UDPSize: 4096, Timeout: timeout}
	msg, _, err := client.ExchangeWithConn(query.Copy(), &D.Conn{Conn: conn, UDPSize: 4096})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	if msg == nil {
		return nil, errors.New("empty DNS response")
	}
	// 仅 UDP 模式不自动重试 TCP，也不接受不完整响应。
	if msg.Truncated {
		return nil, errors.New("truncated DNS response")
	}
	if msg.Rcode != D.RcodeSuccess && msg.Rcode != D.RcodeNameError {
		return nil, fmt.Errorf("DNS response code %s", D.RcodeToString[msg.Rcode])
	}
	return msg, nil
}
