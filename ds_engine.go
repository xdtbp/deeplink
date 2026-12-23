package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "embed"

	"github.com/egoist/mygo"
)

//go:embed dsweb-chat.js
var dsWebChatScript string

const dsChatShim = `(function(){
  if (window.AndroidDsChat) return;
  function post(e, r, a, b){
    try {
      if (window.mygo && window.mygo.call) {
        var p = window.mygo.call("NativeBridge.DsChatEvent", e, String(r || ""), String(a == null ? "" : a), String(b == null ? "" : b));
        if (p && p.catch) p.catch(function(){});
        return;
      }
    } catch (_) {}
    try {
      var base = location.protocol === "https:" ? "https://bridge.localhost" : "http://bridge.localhost";
      var url = base + "/dschat?e=" + encodeURIComponent(e) + "&r=" + encodeURIComponent(r || "") +
        "&a=" + encodeURIComponent(a == null ? "" : String(a)) + "&b=" + encodeURIComponent(b == null ? "" : String(b));
      var xhr = new XMLHttpRequest();
      xhr.open("GET", url, false);
      xhr.send(null);
    } catch (_) {}
  }
  window.AndroidDsChat = {
    onMeta: function(r, s){ post('meta', r, s, ''); },
    onDelta: function(r, k, t){ post('delta', r, k, t); },
    onSearch: function(r, f){ post('search', r, f, ''); },
    onDone: function(r, u){ post('done', r, String(u == null ? 0 : u), ''); },
    onError: function(r, m){ post('error', r, m, ''); },
    onUploaded: function(r, id){ post('uploaded', r, id, ''); },
    onUploadError: function(r, m){ post('uploadError', r, m, ''); },
    onDownloaded: function(r, b, m){ post('downloaded', r, b, m); },
    onDownloadError: function(r, m){ post('downloadError', r, m, ''); }
  };
})();`

func dsLocalePreloadScript(tag string) string {
	quoted := strconv.Quote(tag)
	return `(function(){
  try {
    window.__dsClientLocale = ` + quoted + `;
    Object.defineProperty(navigator, 'language', { configurable: true, get: function(){ return window.__dsClientLocale || ` + quoted + `; } });
    Object.defineProperty(navigator, 'languages', { configurable: true, get: function(){ return [window.__dsClientLocale || ` + quoted + `]; } });
    try { document.documentElement.lang = ` + quoted + `; } catch (e) {}
  } catch (e) {}
})();`
}

type dsChatEvent struct {
	event     string
	requestID string
	a         string
	b         string
}

var dsChatEventQueue = make(chan dsChatEvent, 512)

func enqueueDsChatEvent(ev dsChatEvent) {
	select {
	case dsChatEventQueue <- ev:
	default:
		go func() { dsChatEventQueue <- ev }()
	}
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
		payload["base64"] = ev.a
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

// 流式增量合并到约一帧（12ms）再通过 MyGo 事件批量下发，显著减少 WebView
// 每次 delta 的 evaluateJavascript 往返；非增量事件立即冲出，保持响应顺序。
func dsChatEventLoop() {
	const flushDelay = 12 * time.Millisecond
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

	for {
		select {
		case ev := <-dsChatEventQueue:
			item, ok := dsChatEventPage(ev)
			if !ok {
				continue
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
						continue
					}
				}
				pending = append(pending, item)
				pendingBytes += len(item.text)
				if pendingBytes >= maxBatchBytes {
					flush()
				} else {
					schedule()
				}
			} else {
				pending = append(pending, item)
				flush()
			}
		case <-flushTimer:
			scheduled = false
			flush()
		}
	}
}

type dsEngineHolder struct {
	mu  sync.Mutex
	win *mygo.Window
}

var dsEngine = &dsEngineHolder{}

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

func dsEngineCurrentWindow() *mygo.Window {
	dsEngine.mu.Lock()
	defer dsEngine.mu.Unlock()
	if dsEngine.win == nil || dsEngine.win.IsDestroyed() {
		return nil
	}
	return dsEngine.win
}

func (e *dsEngineHolder) ensureWindowLocked() (win *mygo.Window, err error) {
	defer func() {
		if r := recover(); r != nil {
			win = nil
			err = fmt.Errorf("%v", r)
		}
	}()
	if e.win != nil && !e.win.IsDestroyed() && e.win.Page() != nil {
		return e.win, nil
	}
	win = mygo.NewWindow(mygo.WindowOptions{
		Title:        "DS Web Engine",
		Width:        360,
		Height:       480,
		Hidden:       true,
		DisableFocus: true,
		URL:          dsChatBase + "/",
		Page: mygo.PageOptions{
			TrustedOrigins:       []string{dsChatBase},
			PreloadScript:        dsLocalePreloadScript(appLocaleTag()) + dsChatShim,
			BackgroundThrottling: mygo.ThrottlingOff,
			UserAgent:            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 deeplink-app",
		},
	})
	e.win = win
	return win, nil
}

func dsEngineLocaleBoot() string {
	return dsLocalePreloadScript(appLocaleTag())
}

func (e *dsEngineHolder) ensureScript(page *mygo.Page) error {
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	val, err := page.EvalContext(ctx, "typeof window.__dsWebChat === 'function'")
	if err == nil {
		if ready, _ := val.(bool); ready {
			return nil
		}
	}
	// 等待页面离开 about:blank 并落到 chat.deepseek.com
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		ctx2, cancel2 := context.WithTimeout(context.Background(), 4*time.Second)
		loc, locErr := page.EvalContext(ctx2, "location.href")
		cancel2()
		if locErr == nil {
			if s, _ := loc.(string); strings.HasPrefix(s, dsChatBase) {
				break
			}
		}
		time.Sleep(300 * time.Millisecond)
	}
	inject := `(function(){` + dsEngineLocaleBoot() + dsChatShim + "\n" + dsWebChatScript + `
		return typeof window.__dsWebChat === 'function';
	})()`
	ctx3, cancel3 := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel3()
	val, err = page.EvalContext(ctx3, inject)
	if err != nil {
		return err
	}
	if ok, _ := val.(bool); !ok {
		return fmt.Errorf("%s", appText("DS 网页引擎注入失败", "Failed to inject the DS web engine"))
	}
	return nil
}

func (e *dsEngineHolder) updateLocaleIfRunning() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.win == nil || e.win.IsDestroyed() {
		return
	}
	page := e.win.Page()
	if page == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, _ = page.EvalContext(ctx, dsEngineLocaleBoot())
}

func (e *dsEngineHolder) evalEngine(jsExpr string, needScript bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	win, err := e.ensureWindowLocked()
	if err != nil || win == nil || win.IsDestroyed() {
		return fmt.Errorf("%s", appText("DS 网页引擎不可用", "DS web engine is unavailable"))
	}
	page := win.Page()
	if page == nil {
		return fmt.Errorf("%s", appText("DS 网页引擎不可用", "DS web engine is unavailable"))
	}
	if needScript {
		if err := e.ensureScript(page); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	_, err = page.EvalContext(ctx, jsExpr)
	return err
}

func dsJSONArg(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(raw)
}

func (s *accountStore) DsChatStart(requestID, accountID, sessionID, prompt string, thinking, search bool, refFileIDs string) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	var refs any = []any{}
	trimmed := strings.TrimSpace(refFileIDs)
	if trimmed != "" {
		if err := json.Unmarshal([]byte(trimmed), &refs); err != nil {
			refs = []any{}
		}
	}
	payload := map[string]any{
		"requestId":  requestID,
		"token":      token,
		"sessionId":  sessionID,
		"prompt":     prompt,
		"thinking":   thinking,
		"search":     search,
		"refFileIds": refs,
	}
	go func() {
		if consumeDsChatStopped(requestID) {
			return
		}
		js := "window.__dsWebChat && window.__dsWebChat(" + dsJSONArg(payload) + ")"
		if err := dsEngine.evalEngine(js, true); err != nil {
			enqueueDsChatEvent(dsChatEvent{"error", requestID, err.Error(), ""})
		}
	}()
}

func (s *accountStore) DsChatRegenerate(requestID, accountID, sessionID, chatMessageID, parentMessageID string, thinking, search bool) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(chatMessageID) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("没有可重新生成的回答", "No answer available to regenerate"), ""})
		return
	}
	var parent any
	if strings.TrimSpace(parentMessageID) != "" {
		parent = parentMessageID
	}
	payload := map[string]any{
		"requestId":       requestID,
		"token":           token,
		"sessionId":       sessionID,
		"chatMessageId":   chatMessageID,
		"parentMessageId": parent,
		"thinking":        thinking,
		"search":          search,
	}
	go func() {
		if consumeDsChatStopped(requestID) {
			return
		}
		js := "window.__dsWebRegenerate && window.__dsWebRegenerate(" + dsJSONArg(payload) + ")"
		if err := dsEngine.evalEngine(js, true); err != nil {
			enqueueDsChatEvent(dsChatEvent{"error", requestID, err.Error(), ""})
		}
	}()
}

func (s *accountStore) DsChatEdit(requestID, accountID, sessionID, messageID, prompt string, thinking, search bool) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(messageID) == "" || strings.TrimSpace(prompt) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("没有可修改的消息", "No message available to edit"), ""})
		return
	}
	payload := map[string]any{
		"requestId":     requestID,
		"token":         token,
		"sessionId":     sessionID,
		"chatMessageId": messageID,
		"prompt":        prompt,
		"thinking":      thinking,
		"search":        search,
	}
	go func() {
		if consumeDsChatStopped(requestID) {
			return
		}
		js := "window.__dsWebEdit && window.__dsWebEdit(" + dsJSONArg(payload) + ")"
		if err := dsEngine.evalEngine(js, true); err != nil {
			enqueueDsChatEvent(dsChatEvent{"error", requestID, err.Error(), ""})
		}
	}()
}

func (s *accountStore) DsChatUpload(requestID, accountID, base64Data, name, mime string) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	payload := map[string]any{
		"requestId": requestID,
		"token":     token,
		"base64":    base64Data,
		"name":      name,
		"mime":      mime,
	}
	go func() {
		if consumeDsChatStopped(requestID) {
			return
		}
		js := "window.__dsWebUpload && window.__dsWebUpload(" + dsJSONArg(payload) + ")"
		if err := dsEngine.evalEngine(js, true); err != nil {
			enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, err.Error(), ""})
		}
	}()
}

func (s *accountStore) DsChatStop(requestID string) {
	markDsChatStopped(requestID)
	go func() {
		js := "window.__dsWebChatStop && window.__dsWebChatStop(" + dsJSONArg(requestID) + ")"
		_ = dsEngine.evalEngine(js, false)
	}()
}

func isSafeDialIP(ip net.IP) bool {
	if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		// 100.64.0.0/10 CGNAT（含部分云元数据地址）
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
			return false
		}
	}
	return true
}

func isSafeDownloadURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return false
	}
	ips, err := net.LookupIP(host)
	if err != nil || len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if !isSafeDialIP(ip) {
			return false
		}
	}
	return true
}

func safeDownloadClient() *http.Client {
	dialer := &net.Dialer{Timeout: 20 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       60 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.LookupIP(host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("resolve failed")
			}
			for _, ip := range ips {
				if !isSafeDialIP(ip) {
					continue
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			}
			return nil, fmt.Errorf("blocked address")
		},
	}
	return &http.Client{
		Timeout:   60 * time.Second,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return fmt.Errorf("too many redirects")
			}
			if !isSafeDownloadURL(req.URL.String()) {
				return fmt.Errorf("unsafe redirect")
			}
			return nil
		},
	}
}

func (s *accountStore) DsChatDownload(urlStr, requestID string) {
	if strings.TrimSpace(urlStr) == "" {
		enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("附件地址为空", "Attachment URL is empty"), ""})
		return
	}
	if !isSafeDownloadURL(urlStr) {
		enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("附件地址无效", "Invalid attachment URL"), ""})
		return
	}
	go func() {
		client := safeDownloadClient()
		req, err := http.NewRequest("GET", urlStr, nil)
		if err != nil {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, err.Error(), ""})
			return
		}
		req.Header.Set("User-Agent", dsClientUA)
		resp, err := client.Do(req)
		if err != nil {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, err.Error(), ""})
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, fmt.Sprintf("HTTP %d", resp.StatusCode), ""})
			return
		}
		const maxSize = 24 * 1024 * 1024
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
		if err != nil {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("读取附件失败", "Failed to read attachment"), ""})
			return
		}
		if len(data) > maxSize {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("附件过大", "Attachment too large"), ""})
			return
		}
		mime := resp.Header.Get("Content-Type")
		if mime == "" {
			mime = "application/octet-stream"
		}
		enqueueDsChatEvent(dsChatEvent{"downloaded", requestID, base64.StdEncoding.EncodeToString(data), mime})
	}()
}
