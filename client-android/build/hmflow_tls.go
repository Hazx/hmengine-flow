package vmess

import (
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"errors"

	"github.com/metacubex/tls"
)

// SPKI 模式只验证叶证书公钥，不执行证书链、名称及有效期验证。
func hmflowTLS(result *tls.Config, err error, cfg *TLSConfig) (*tls.Config, error) {
	if err != nil {
		return nil, err
	}
	if cfg.HMMinTLS {
		result.MinVersion = tls.VersionTLS13
	}
	if cfg.HMRootPEM != "" {
		if cfg.HMSPKI != "" {
			return nil, errors.New("HMFlow: conflicting TLS trust modes")
		}
		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM([]byte(cfg.HMRootPEM)) {
			return nil, errors.New("HMFlow: invalid certificate")
		}
		result.RootCAs = roots
		result.InsecureSkipVerify = false
		result.VerifyConnection = nil
	}
	if cfg.HMSPKI != "" {
		expected, decodeErr := base64.StdEncoding.DecodeString(cfg.HMSPKI)
		if decodeErr != nil || len(expected) != sha256.Size {
			return nil, errors.New("HMFlow: invalid SPKI SHA256")
		}
		result.InsecureSkipVerify = true
		result.VerifyConnection = func(state tls.ConnectionState) error {
			if len(state.PeerCertificates) == 0 {
				return errors.New("HMFlow: missing peer certificate")
			}
			actual := sha256.Sum256(state.PeerCertificates[0].RawSubjectPublicKeyInfo)
			if subtle.ConstantTimeCompare(actual[:], expected) != 1 {
				return errors.New("HMFlow: SPKI mismatch")
			}
			return nil
		}
	}
	return result, nil
}
