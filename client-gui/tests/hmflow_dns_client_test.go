package dns

import (
	"context"
	"errors"
	"net"
	"reflect"
	"strings"
	"testing"

	"github.com/metacubex/mihomo/component/resolver"
	C "github.com/metacubex/mihomo/constant"
	D "github.com/miekg/dns"
)

// 文件级测试使用轻量拨号器，编译实际 client.go 并验证补丁注册及出站绑定。
type dnsClient interface {
	Address() string
	ExchangeContext(context.Context, *D.Msg) (*D.Msg, error)
	ResetConnection()
}

type dnsDialer struct {
	proxy string
	calls []string
}

func newDNSDialer(_ resolver.Resolver, _ C.ProxyAdapter, name string) *dnsDialer {
	return &dnsDialer{proxy: name}
}

func (d *dnsDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	d.calls = append(d.calls, network)
	if d.proxy == "UPSTREAM" && network == "udp" {
		return nil, errors.New("proxy adapter [UPSTREAM] UDP is not supported")
	}
	return (&net.Dialer{}).DialContext(ctx, network, address)
}

func TestHMFlowDNSClientRegistration(t *testing.T) {
	f := hmflowDNSFixture(t, func(_ string, q *D.Msg) *D.Msg { return hmflowDNSAnswer(q) })
	for _, mode := range []string{"udp-tcp", "tcp-udp", "udp", "tcp"} {
		c := newClient(f.address, nil, "", map[string]string{"hmflow-dns": mode}, nil, "UPSTREAM")
		if c.hmflowMode != mode || c.dialer.proxy != "UPSTREAM" {
			t.Fatal("lost mode or outbound")
		}
		_, err := c.ExchangeContext(context.Background(), hmflowDNSQuestion())
		if mode == "udp" {
			if err == nil || !strings.Contains(err.Error(), "UDP is not supported") {
				t.Fatal(err)
			}
		} else if err != nil {
			t.Fatal(err)
		}
		want := []string{"tcp"}
		if mode == "udp" {
			want = []string{"udp"}
		} else if mode == "udp-tcp" {
			want = []string{"udp", "tcp"}
		}
		if !reflect.DeepEqual(c.dialer.calls, want) {
			t.Fatalf("%s: %v", mode, c.dialer.calls)
		}
	}
}

func TestHMFlowDNSClientLegacyUnchanged(t *testing.T) {
	f := hmflowDNSFixture(t, func(network string, q *D.Msg) *D.Msg {
		m := hmflowDNSAnswer(q)
		m.Truncated = network == "udp"
		return m
	})
	c := newClient(f.address, nil, "", nil, nil, "")
	if c.hmflowMode != "" {
		t.Fatal("changed clients without mode parameter")
	}
	if _, err := c.ExchangeContext(context.Background(), hmflowDNSQuestion()); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(c.dialer.calls, []string{"udp", "tcp"}) {
		t.Fatal(c.dialer.calls)
	}
}
