package main

import (
	"bytes"
	"encoding/json"
	"errors"

	"github.com/metacubex/mihomo/config"
	"github.com/metacubex/mihomo/hub/executor"
)

// Android's JSONObject escapes forward slashes. Decode as JSON first and
// re-encode for mihomo's YAML reader, which does not accept that escape.
func normalizeAndroidConfig(data []byte) ([]byte, error) {
	if !json.Valid(data) {
		return nil, errors.New("invalid Android JSON configuration")
	}

	var raw map[string]any
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&raw); err != nil {
		return nil, err
	}
	if raw == nil {
		return nil, errors.New("missing Android configuration object")
	}

	return json.Marshal(raw)
}

func parseAndroidConfig(data []byte) (*config.Config, error) {
	normalized, err := normalizeAndroidConfig(data)
	if err != nil {
		return nil, err
	}
	return executor.ParseWithBytes(normalized)
}
