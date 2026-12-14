package main

import "testing"

func TestStaleCancellationCannotAffectNewEngine(t *testing.T) {
	engine.Lock()
	oldToken, oldCancel := engine.token, engine.cancel
	cancelled := false
	engine.token = 42
	engine.cancel = func() { cancelled = true }
	engine.Unlock()
	t.Cleanup(func() { engine.Lock(); engine.token, engine.cancel = oldToken, oldCancel; engine.Unlock() })
	HMCancel(41)
	if cancelled {
		t.Fatal("stale cancellation affected the new engine")
	}
	if HMStop(41) != 0 || engine.cancel == nil {
		t.Fatal("stale stop affected the new engine")
	}
	HMCancel(42)
	if !cancelled {
		t.Fatal("current cancellation was ignored")
	}
}
