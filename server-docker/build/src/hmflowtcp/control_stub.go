//go:build !linux

package hmflowtcp

import "fmt"

func platformErrorKind(error) string { return "unsupported" }
func checkPlatform(algorithm string) error {
	return failure("unsupported", algorithm, fmt.Errorf("explicit TCP congestion selection requires Linux"))
}
func applyPlatform(_ int, algorithm string) error { return checkPlatform(algorithm) }
func readPlatform(int) (string, error) {
	return "", fmt.Errorf("TCP congestion readback requires Linux")
}
