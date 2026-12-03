package vmess

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	stdtls "crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net"
	"testing"
	"time"

	"github.com/metacubex/tls"
)

func fixture(t *testing.T, expired bool) ([]byte, stdtls.Certificate, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	end := time.Now().Add(time.Hour)
	if expired {
		end = time.Now().Add(-time.Hour)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "server.example"}, DNSNames: []string{"server.example"}, NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: end, KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(cert.RawSubjectPublicKeyInfo)
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), stdtls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, base64.StdEncoding.EncodeToString(sum[:])
}
func handshake(t *testing.T, server stdtls.Certificate, config *tls.Config) error {
	t.Helper()
	a, b := net.Pipe()
	a.SetDeadline(time.Now().Add(3 * time.Second))
	b.SetDeadline(time.Now().Add(3 * time.Second))
	defer a.Close()
	defer b.Close()
	go func() {
		connection := stdtls.Server(a, &stdtls.Config{Certificates: []stdtls.Certificate{server}})
		_ = connection.Handshake()
		a.Close()
	}()
	return tls.Client(b, config).HandshakeContext(context.Background())
}
func TestHMFlowCertificateTrust(t *testing.T) {
	root, server, _ := fixture(t, false)
	cfg := TLSConfig{Host: "server.example", HMRootPEM: string(root), HMMinTLS: true}
	actual, err := cfg.ToStdConfig()
	if err != nil {
		t.Fatal(err)
	}
	if actual.MinVersion != tls.VersionTLS13 || actual.InsecureSkipVerify {
		t.Fatal("certificate trust weakened")
	}
	if err = handshake(t, server, actual); err != nil {
		t.Fatal(err)
	}
	cfg.Host = "wrong.example"
	actual, err = cfg.ToStdConfig()
	if err != nil {
		t.Fatal(err)
	}
	if handshake(t, server, actual) == nil {
		t.Fatal("wrong name accepted")
	}
	_, other, _ := fixture(t, false)
	cfg.Host = "server.example"
	actual, _ = cfg.ToStdConfig()
	if handshake(t, other, actual) == nil {
		t.Fatal("untrusted certificate accepted")
	}
}
func TestHMFlowSPKIOnly(t *testing.T) {
	_, server, pin := fixture(t, true)
	cfg := TLSConfig{Host: "different.example", HMSPKI: pin, HMMinTLS: true}
	actual, err := cfg.ToStdConfig()
	if err != nil {
		t.Fatal(err)
	}
	if handshake(t, server, actual) != nil {
		t.Fatal("matching SPKI should replace name and lifetime checks")
	}
	cfg.HMSPKI = base64.StdEncoding.EncodeToString(make([]byte, 32))
	actual, _ = cfg.ToStdConfig()
	if handshake(t, server, actual) == nil {
		t.Fatal("wrong SPKI accepted")
	}
	cfg.HMSPKI = "invalid"
	if _, err = cfg.ToStdConfig(); err == nil {
		t.Fatal("invalid pin accepted")
	}
	cfg.HMRootPEM = "bad certificate"
	cfg.HMSPKI = ""
	if _, err = cfg.ToStdConfig(); err == nil {
		t.Fatal("bad certificate accepted")
	}
}
