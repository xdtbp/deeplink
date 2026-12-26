package main

import (
	"strconv"
	"strings"
	"sync"
	"time"
)

func dsLocalePreloadScript(tag string) string {
	return `(function(){
  try {
    window.__dsClientLocale = ` + strconv.Quote(tag) + `;
    Object.defineProperty(navigator, 'language', { configurable: true, get: function(){ return window.__dsClientLocale || ` + strconv.Quote(tag) + `; } });
    Object.defineProperty(navigator, 'languages', { configurable: true, get: function(){ return [window.__dsClientLocale || ` + strconv.Quote(tag) + `]; } });
    try { document.documentElement.lang = ` + strconv.Quote(tag) + `; } catch (e) {}
  } catch (e) {}
})();`
}

type dsChatEvent struct {
	event     string
	requestID string
	a         string
	b         string
}

var dsChatEventMu sync.Mutex
var dsChatEventBacklog []dsChatEvent
var dsChatEventHead int
var dsChatEventNotify = make(chan struct{}, 1)

// 无界有序队列：高频回调超过处理速度时不丢事件，也不会让 done/error 抢在
// delta 前面到达；相邻同请求增量顺带合并以控制内存。
func enqueueDsChatEvent(ev dsChatEvent) {
	dsChatEventMu.Lock()
	if dsChatEventHead > 0 && dsChatEventHead >= 1024 && dsChatEventHead*2 >= len(dsChatEventBacklog) {
		remaining := append([]dsChatEvent(nil), dsChatEventBacklog[dsChatEventHead:]...)
		dsChatEventBacklog = remaining
		dsChatEventHead = 0
	}
	if ev.event == "delta" && len(dsChatEventBacklog) > dsChatEventHead {
		last := &dsChatEventBacklog[len(dsChatEventBacklog)-1]
		if last.event == "delta" && last.requestID == ev.requestID && last.a == ev.a && len(last.b)+len(ev.b) <= 32*1024 {
			last.b += ev.b
			dsChatEventMu.Unlock()
			return
		}
	}
	dsChatEventBacklog = append(dsChatEventBacklog, ev)
	dsChatEventMu.Unlock()
	select {
	case dsChatEventNotify <- struct{}{}:
	default:
	}
}

func dequeueDsChatEvent() (dsChatEvent, bool) {
	dsChatEventMu.Lock()
	defer dsChatEventMu.Unlock()
	if dsChatEventHead >= len(dsChatEventBacklog) {
		if dsChatEventBacklog != nil {
			dsChatEventBacklog = nil
			dsChatEventHead = 0
		}
		return dsChatEvent{}, false
	}
	ev := dsChatEventBacklog[dsChatEventHead]
	dsChatEventHead++
	if dsChatEventHead >= len(dsChatEventBacklog) {
		dsChatEventBacklog = nil
		dsChatEventHead = 0
	}
	return ev, true
}

type dsChatPageEvent struct {
	fn        string
	payload   map[string]any
	requestID string
	kind      string
	text      string
	delta     bool
}

func dsChatEventPage(ev dsChatEvent) (dsChatPageEvent, bool) {
	fn := map[string]string{
		"meta":          "__dsChatMeta",
		"delta":         "__dsChatDelta",
		"search":        "__dsChatSearch",
		"done":          "__dsChatDone",
		"error":         "__dsChatError",
		"uploaded":      "__dsChatUploaded",
		"uploadError":   "__dsChatUploadError",
		"downloaded":    "__dsChatDownloaded",
		"downloadError": "__dsChatDownloadError",
	}[ev.event]
	if fn == "" {
		return dsChatPageEvent{}, false
	}
	payload := map[string]any{"requestId": ev.requestID}
	switch ev.event {
	case "meta":
		payload["sessionId"] = ev.a
	case "delta":
		payload["kind"] = ev.a
		payload["text"] = ev.b
	case "search":
		payload["fragment"] = ev.a
	case "done":
		n, _ := strconv.Atoi(strings.TrimSpace(ev.a))
		payload["usage"] = n
	case "error", "uploadError", "downloadError":
		payload["message"] = ev.a
	case "uploaded":
		payload["fileId"] = ev.a
	case "downloaded":
		if strings.HasPrefix(ev.a, "/ds-downloads/") {
			payload["url"] = ev.a
		} else {
			payload["base64"] = ev.a
		}
		payload["mime"] = ev.b
	}
	return dsChatPageEvent{
		fn:        fn,
		payload:   payload,
		requestID: ev.requestID,
		kind:      ev.a,
		text:      ev.b,
		delta:     ev.event == "delta",
	}, true
}

// 流式增量合并到约一帧前（4ms）再通过 MyGo 事件批量下发，减少 WebView
// 每次 delta 的 evaluateJavascript 往返，同时保持接近实时的吐字节奏。
func dsChatEventLoop() {
	const flushDelay = 4 * time.Millisecond
	const maxBatchBytes = 24 * 1024
	pending := make([]dsChatPageEvent, 0, 16)
	pendingBytes := 0
	flushTimer := make(chan struct{}, 1)
	scheduled := false

	flush := func() {
		if len(pending) == 0 {
			return
		}
		for _, item := range pending {
			emitNativeCall(item.fn, item.payload)
		}
		pending = pending[:0]
		pendingBytes = 0
	}
	schedule := func() {
		if scheduled {
			return
		}
		scheduled = true
		time.AfterFunc(flushDelay, func() {
			select {
			case flushTimer <- struct{}{}:
			default:
			}
		})
	}

	handle := func(ev dsChatEvent) {
		item, ok := dsChatEventPage(ev)
		if !ok {
			return
		}
		if item.delta {
			if n := len(pending); n > 0 {
				last := &pending[n-1]
				if last.delta && last.requestID == item.requestID && last.kind == item.kind && len(last.text)+len(item.text) <= 32*1024 {
					last.text += item.text
					last.payload["text"] = last.text
					pendingBytes += len(item.text)
					if pendingBytes >= maxBatchBytes {
						flush()
					} else {
						schedule()
					}
					return
				}
			}
			pending = append(pending, item)
			pendingBytes += len(item.text)
			if pendingBytes >= maxBatchBytes {
				flush()
			} else {
				schedule()
			}
			return
		}
		pending = append(pending, item)
		flush()
	}

	for {
		select {
		case <-dsChatEventNotify:
			for {
				ev, ok := dequeueDsChatEvent()
				if !ok {
					break
				}
				handle(ev)
			}
		case <-flushTimer:
			scheduled = false
			flush()
		}
	}
}

var dsChatStopMu sync.Mutex
var dsChatStopped = map[string]int64{}

func markDsChatStopped(requestID string) {
	dsChatStopMu.Lock()
	now := time.Now().UnixMilli()
	for id, at := range dsChatStopped {
		if now-at > 10*60*1000 || len(dsChatStopped) > 512 {
			delete(dsChatStopped, id)
		}
	}
	dsChatStopped[requestID] = now
	dsChatStopMu.Unlock()
}

func consumeDsChatStopped(requestID string) bool {
	dsChatStopMu.Lock()
	defer dsChatStopMu.Unlock()
	if _, ok := dsChatStopped[requestID]; !ok {
		return false
	}
	delete(dsChatStopped, requestID)
	return true
}
