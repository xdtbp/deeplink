package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func drainChatEvents() []dsChatEvent {
	dsChatEventMu.Lock()
	defer dsChatEventMu.Unlock()
	out := append([]dsChatEvent(nil), dsChatEventBacklog[dsChatEventHead:]...)
	dsChatEventBacklog = nil
	dsChatEventHead = 0
	return out
}

func TestApplyPatchStreaming(t *testing.T) {
	drainChatEvents()
	state := &dsChatStreamState{requestID: "r1", toolsSeen: map[string]bool{}}
	dsApplyPatch(state, map[string]any{
		"v": map[string]any{
			"response": map[string]any{
				"fragments": []any{
					map[string]any{"type": "THINK", "content": "思考"},
					map[string]any{"type": "RESPONSE", "content": "你"},
				},
				"accumulated_token_usage": json.Number("3"),
			},
		},
	})
	events := drainChatEvents()
	if len(events) != 2 || events[0].event != "delta" || events[0].a != "THINK" || events[0].b != "思考" {
		t.Fatalf("initial fragments events = %#v", events)
	}
	if events[1].a != "RESPONSE" || events[1].b != "你" {
		t.Fatalf("initial response event = %#v", events[1])
	}
	if state.usage != 3 || state.receivedCount != 2 {
		t.Fatalf("state usage=%d received=%d", state.usage, state.receivedCount)
	}

	dsApplyPatch(state, map[string]any{"p": "response/fragments/-1/content", "o": "APPEND", "v": "好"})
	events = drainChatEvents()
	if len(events) != 1 || events[0].b != "好" {
		t.Fatalf("append events = %#v", events)
	}
	dsApplyPatch(state, map[string]any{"p": "response/fragments/-1/content", "o": "APPEND", "v": "！"})
	events = drainChatEvents()
	if len(events) != 1 || events[0].b != "！" {
		t.Fatalf("append events = %#v", events)
	}

	dsApplyPatch(state, map[string]any{
		"p": "response/fragments",
		"v": []any{map[string]any{"type": "SEARCH", "id": "q1", "queries": []any{"x"}, "results": []any{map[string]any{"url": "https://example.com"}}}},
	})
	dsApplyPatch(state, map[string]any{
		"p": "response/fragments",
		"v": []any{map[string]any{"type": "SEARCH", "id": "q1", "queries": []any{"x"}, "results": []any{map[string]any{"url": "https://example.com"}}}},
	})
	events = drainChatEvents()
	if len(events) != 1 || events[0].event != "search" || !strings.Contains(events[0].a, `"SEARCH"`) {
		t.Fatalf("tool events = %#v", events)
	}

	dsApplyPatch(state, map[string]any{"p": "response/usage_breakdown", "v": map[string]any{"total": 3}})
	dsApplyPatch(state, map[string]any{"o": "BATCH", "v": []any{
		map[string]any{"p": "accumulated_token_usage", "v": json.Number("8")},
		map[string]any{"p": "quasi_status", "v": "FINISHED"},
	}})
	if !state.finished || state.usage != 8 || state.usageBreakdown == nil {
		t.Fatalf("final state finished=%v usage=%d breakdown=%v", state.finished, state.usage, state.usageBreakdown)
	}
}

func TestApplyPatchSearchBatchStreamsResponse(t *testing.T) {
	drainChatEvents()
	state := &dsChatStreamState{requestID: "r3", toolsSeen: map[string]bool{}}
	dsApplyPatch(state, map[string]any{
		"v": map[string]any{
			"response": map[string]any{
				"fragments": []any{
					map[string]any{"id": "2", "type": "SEARCH", "content": "", "queries": []any{}, "results": []any{}},
				},
			},
		},
	})
	if events := drainChatEvents(); len(events) != 0 {
		t.Fatalf("empty search fragment should not emit events: %#v", events)
	}

	dsApplyPatch(state, map[string]any{
		"p": "response/fragments/-1",
		"o": "BATCH",
		"v": []any{
			map[string]any{"p": "queries", "v": []any{"今日热点"}},
			map[string]any{"p": "results", "v": []any{map[string]any{"url": "https://example.com", "title": "热点"}}},
		},
	})
	events := drainChatEvents()
	if len(events) != 1 || events[0].event != "search" || !strings.Contains(events[0].a, "https://example.com") {
		t.Fatalf("search results should emit once: %#v", events)
	}

	dsApplyPatch(state, map[string]any{
		"p": "response",
		"o": "BATCH",
		"v": []any{
			map[string]any{
				"p": "fragments",
				"v": []any{
					map[string]any{"id": "2", "type": "SEARCH", "status": "FINISHED", "content": "搜索到 15 个网页", "queries": []any{"今日热点"}, "results": []any{map[string]any{"url": "https://example.com"}}},
					map[string]any{"id": "3", "type": "RESPONSE", "content": ""},
				},
			},
		},
	})
	if events := drainChatEvents(); len(events) != 0 {
		t.Fatalf("fragment snapshot should not duplicate search or emit empty response: %#v", events)
	}
	if len(state.fragments) != 2 || state.fragments[1].kind != "RESPONSE" {
		t.Fatalf("fragments after BATCH snapshot = %#v", state.fragments)
	}

	dsApplyPatch(state, map[string]any{"p": "response/fragments/-1/content", "o": "APPEND", "v": "（"})
	events = drainChatEvents()
	if len(events) != 1 || events[0].a != "RESPONSE" || events[0].b != "（" {
		t.Fatalf("append delta = %#v", events)
	}
	dsApplyPatch(state, map[string]any{"v": "2026"})
	events = drainChatEvents()
	if len(events) != 1 || events[0].a != "RESPONSE" || events[0].b != "2026" {
		t.Fatalf("bare delta 1 = %#v", events)
	}
	dsApplyPatch(state, map[string]any{"v": "年热点"})
	events = drainChatEvents()
	if len(events) != 1 || events[0].a != "RESPONSE" || events[0].b != "年热点" {
		t.Fatalf("bare delta 2 = %#v", events)
	}

	dsApplyPatch(state, map[string]any{
		"p": "response",
		"o": "BATCH",
		"v": []any{
			map[string]any{"p": "accumulated_token_usage", "v": json.Number("697")},
			map[string]any{"p": "quasi_status", "v": "FINISHED"},
			map[string]any{"p": "usage_breakdown", "v": map[string]any{"total": 697}},
		},
	})
	if !state.finished || state.usage != 697 || state.usageBreakdown == nil {
		t.Fatalf("final BATCH state finished=%v usage=%d breakdown=%v", state.finished, state.usage, state.usageBreakdown)
	}
}

func TestSSEHintError(t *testing.T) {
	state := &dsChatStreamState{requestID: "r2", toolsSeen: map[string]bool{}}
	event := "hint"
	err := dsHandleSSELine(state, &event, `data: {"type":"error","content":"regenerate limit reached"}`+"\n")
	if err == nil || !strings.Contains(err.Error(), "过于频繁") {
		t.Fatalf("err = %v", err)
	}
}
