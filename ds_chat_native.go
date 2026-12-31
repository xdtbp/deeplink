package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

func dsNewChatTransport() http.RoundTripper {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return http.DefaultTransport
	}
	t := base.Clone()
	t.MaxIdleConns = 16
	t.MaxIdleConnsPerHost = 6
	t.IdleConnTimeout = 120 * time.Second
	return t
}

var dsChatHTTPClient = &http.Client{Transport: dsNewChatTransport()}
var dsUploadHTTPClient = &http.Client{Timeout: 120 * time.Second, Transport: http.DefaultTransport}

type dsPowPrefetch struct {
	done         chan struct{}
	header       string
	err          error
	expires      time.Time
	expiresKnown bool
	started      time.Time
}

var dsPowPrefetchMu sync.Mutex
var dsPowPrefetchCache = map[string]*dsPowPrefetch{}

func dsPowKey(token, endpoint string) string {
	return token + "\x00" + endpoint
}

func dsPowPrefetchStale(e *dsPowPrefetch) bool {
	if e == nil {
		return true
	}
	select {
	case <-e.done:
		if e.err != nil || e.header == "" {
			return true
		}
		if e.expiresKnown {
			return !e.expires.After(time.Now().Add(2 * time.Second))
		}
		return time.Since(e.started) > 25*time.Second
	default:
		return time.Since(e.started) > 20*time.Second
	}
}

func dsStartPowPrefetch(token, endpoint string) {
	key := dsPowKey(token, endpoint)
	now := time.Now()
	dsPowPrefetchMu.Lock()
	for k, v := range dsPowPrefetchCache {
		if now.Sub(v.started) > 3*time.Minute {
			delete(dsPowPrefetchCache, k)
		}
	}
	if cur := dsPowPrefetchCache[key]; !dsPowPrefetchStale(cur) {
		dsPowPrefetchMu.Unlock()
		return
	}
	e := &dsPowPrefetch{done: make(chan struct{}), started: now}
	dsPowPrefetchCache[key] = e
	dsPowPrefetchMu.Unlock()
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		header, expires, err := dsCreatePowHeaderEx(ctx, token, endpoint)
		e.header = header
		e.err = err
		e.expires = expires
		e.expiresKnown = !expires.IsZero()
		close(e.done)
	}()
}

func dsConsumePowPrefetch(ctx context.Context, token, endpoint string) (string, bool, error) {
	key := dsPowKey(token, endpoint)
	dsPowPrefetchMu.Lock()
	e := dsPowPrefetchCache[key]
	if e == nil {
		dsPowPrefetchMu.Unlock()
		return "", false, nil
	}
	delete(dsPowPrefetchCache, key)
	dsPowPrefetchMu.Unlock()
	select {
	case <-e.done:
	case <-ctx.Done():
		return "", false, ctx.Err()
	}
	if e.err != nil || e.header == "" {
		return "", false, nil
	}
	if e.expiresKnown {
		if !e.expires.After(time.Now().Add(time.Second)) {
			return "", false, nil
		}
	} else if time.Since(e.started) > 25*time.Second {
		return "", false, nil
	}
	return e.header, true, nil
}

func dsTakePowHeader(ctx context.Context, token, targetPath string) (string, error) {
	header, ok, err := dsConsumePowPrefetch(ctx, token, targetPath)
	if err != nil {
		return "", err
	}
	if ok {
		return header, nil
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return dsCreatePowHeader(ctx, token, targetPath)
}

var dsSessionLeafMu sync.Mutex
var dsSessionLeaf = map[string]any{}

func dsCachedSessionLeaf(sessionID string) (any, bool) {
	if sessionID == "" {
		return nil, false
	}
	dsSessionLeafMu.Lock()
	v, ok := dsSessionLeaf[sessionID]
	dsSessionLeafMu.Unlock()
	return v, ok && v != nil
}

func dsRememberSessionLeaf(sessionID string, id any) {
	if sessionID == "" || id == nil {
		return
	}
	dsSessionLeafMu.Lock()
	if len(dsSessionLeaf) > 512 {
		dsSessionLeaf = map[string]any{}
	}
	dsSessionLeaf[sessionID] = id
	dsSessionLeafMu.Unlock()
}

func dsForgetSessionLeaf(sessionID string) {
	if sessionID == "" {
		return
	}
	dsSessionLeafMu.Lock()
	delete(dsSessionLeaf, sessionID)
	dsSessionLeafMu.Unlock()
}

func dsRequestJSONCtx(ctx context.Context, target, method string, headers map[string]string, body any) (map[string]any, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	reqCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, method, target, reader)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := dsChatHTTPClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil {
		return nil, &dsHTTPError{status: resp.StatusCode}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		head := raw
		if len(head) > 512 {
			head = head[:512]
		}
		text := strings.TrimSpace(string(head))
		if len(text) > 160 {
			text = truncateRunes(text, 160)
		}
		return nil, &dsHTTPError{status: resp.StatusCode, body: text}
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var out map[string]any
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

type dsPowResult struct {
	header string
	err    error
}

type dsChatRun struct {
	cancel context.CancelFunc
	token  string
	mu     sync.Mutex
	sid    string
	respID any
}

func (r *dsChatRun) updateSession(id string) {
	r.mu.Lock()
	r.sid = id
	r.mu.Unlock()
}

func (r *dsChatRun) updateResponseID(id any) {
	r.mu.Lock()
	r.respID = id
	r.mu.Unlock()
}

func (r *dsChatRun) snapshot() (string, any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.sid, r.respID
}

var dsChatRunsMu sync.Mutex
var dsChatRuns = map[string]*dsChatRun{}

type dsNativeChatRequest struct {
	kind            string
	requestID       string
	token           string
	sessionID       string
	prompt          string
	thinking        bool
	search          bool
	refs            any
	chatMessageID   string
	messageID       string
	parentMessageID string
}

func (s *accountStore) DsChatPrewarm(accountID string) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		return
	}
	dsStartPowPrefetch(token, "/api/v0/chat/completion")
}

func (s *accountStore) DsChatStart(requestID, accountID, sessionID, prompt string, thinking, search bool, refFileIDs string) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"error", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	var refs any = []any{}
	if trimmed := strings.TrimSpace(refFileIDs); trimmed != "" {
		var parsed any
		if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil {
			if list, ok := parsed.([]any); ok {
				refs = list
			}
		}
	}
	s.startNativeChat(dsNativeChatRequest{
		kind:      "completion",
		requestID: requestID,
		token:     token,
		sessionID: sessionID,
		prompt:    prompt,
		thinking:  thinking,
		search:    search,
		refs:      refs,
	})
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
	s.startNativeChat(dsNativeChatRequest{
		kind:          "regenerate",
		requestID:     requestID,
		token:         token,
		sessionID:     sessionID,
		thinking:      thinking,
		search:        search,
		chatMessageID: chatMessageID,
	})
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
	s.startNativeChat(dsNativeChatRequest{
		kind:      "edit",
		requestID: requestID,
		token:     token,
		sessionID: sessionID,
		prompt:    prompt,
		thinking:  thinking,
		search:    search,
		messageID: messageID,
	})
}

func (s *accountStore) startNativeChat(req dsNativeChatRequest) {
	go func() {
		if consumeDsChatStopped(req.requestID) {
			return
		}
		ctx, cancel := context.WithCancel(context.Background())
		run := &dsChatRun{cancel: cancel, token: req.token, sid: req.sessionID}
		dsChatRunsMu.Lock()
		if old := dsChatRuns[req.requestID]; old != nil {
			old.cancel()
		}
		dsChatRuns[req.requestID] = run
		dsChatRunsMu.Unlock()
		defer func() {
			dsChatRunsMu.Lock()
			if dsChatRuns[req.requestID] == run {
				delete(dsChatRuns, req.requestID)
			}
			dsChatRunsMu.Unlock()
			cancel()
		}()
		if err := req.run(ctx, run); err != nil {
			msg := err.Error()
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				msg = appText("已停止", "Stopped")
			}
			if msg == "" {
				msg = appText("发送失败", "Send failed")
			}
			enqueueDsChatEvent(dsChatEvent{"error", req.requestID, msg, ""})
		}
	}()
}

func dsCreateChatSession(ctx context.Context, token string) (string, error) {
	raw, err := dsRequestJSONCtx(ctx, dsChatBase+"/api/v0/chat_session/create", "POST", dsClientHeaders(token), map[string]any{})
	if err != nil {
		return "", err
	}
	data := asMap(raw["data"])
	biz := asMap(data["biz_data"])
	session := asMap(biz["chat_session"])
	id := textVal(session["id"])
	if id == "" {
		msg := textVal(data["biz_msg"])
		if msg == "" {
			msg = textVal(raw["msg"])
		}
		if msg == "" {
			msg = appText("创建会话失败", "Failed to create chat")
		}
		return "", errors.New(msg)
	}
	return id, nil
}

func dsCurrentMessageID(ctx context.Context, token, sessionID string) any {
	raw, err := dsRequestJSONCtx(ctx, dsChatBase+"/api/v0/chat/history_messages?chat_session_id="+url.QueryEscape(sessionID)+"&cache_version=0", "GET", dsClientHeaders(token), nil)
	if err != nil {
		return nil
	}
	data := asMap(raw["data"])
	biz := asMap(data["biz_data"])
	session := asMap(biz["chat_session"])
	if session == nil {
		return nil
	}
	if v, ok := session["current_message_id"]; ok && v != nil {
		return v
	}
	return nil
}

func (req dsNativeChatRequest) endpoint() string {
	switch req.kind {
	case "regenerate":
		return "/api/v0/chat/regenerate"
	case "edit":
		return "/api/v0/chat/edit_message"
	default:
		return "/api/v0/chat/completion"
	}
}

func (req dsNativeChatRequest) run(ctx context.Context, run *dsChatRun) error {
	endpoint := req.endpoint()
	powCh := make(chan dsPowResult, 1)
	launchPow := func() {
		go func() {
			header, err := dsTakePowHeader(ctx, req.token, endpoint)
			powCh <- dsPowResult{header: header, err: err}
		}()
	}
	launchPow()
	hadSession := strings.TrimSpace(req.sessionID) != ""
	if !hadSession {
		sid, err := dsCreateChatSession(ctx, req.token)
		if err != nil {
			return err
		}
		req.sessionID = sid
		run.updateSession(sid)
		enqueueDsChatEvent(dsChatEvent{"meta", req.requestID, sid, ""})
	}
	body := map[string]any{"chat_session_id": req.sessionID}
	switch req.kind {
	case "regenerate":
		body["child_message_id"] = dsNumericID(req.chatMessageID)
		body["search_enabled"] = req.search
		body["thinking_enabled"] = req.thinking
		body["user_options"] = map[string]any{}
	case "edit":
		body["message_id"] = dsNumericID(req.messageID)
		body["ref_file_ids"] = []any{}
		body["prompt"] = req.prompt
		body["search_enabled"] = req.search
		body["thinking_enabled"] = req.thinking
		body["action"] = nil
	default:
		var parent any
		if req.parentMessageID != "" {
			parent = dsNumericID(req.parentMessageID)
		} else if hadSession {
			if cached, ok := dsCachedSessionLeaf(req.sessionID); ok {
				parent = cached
			} else if looked := dsCurrentMessageID(ctx, req.token, req.sessionID); looked != nil {
				normalized := dsNumericAny(looked)
				if normalized != nil {
					dsRememberSessionLeaf(req.sessionID, normalized)
				}
				parent = normalized
			}
		}
		refs := req.refs
		if refs == nil {
			refs = []any{}
		}
		body["parent_message_id"] = parent
		body["model_type"] = "default"
		body["prompt"] = req.prompt
		body["ref_file_ids"] = refs
		body["thinking_enabled"] = req.thinking
		body["search_enabled"] = req.search
		body["preempt"] = false
	}
	var pendingPow <-chan dsPowResult = powCh
	for attempt := 0; attempt < 2; attempt++ {
		var pow dsPowResult
		if pendingPow != nil {
			pow = <-pendingPow
			pendingPow = nil
		} else {
			pow.header, pow.err = dsCreatePowHeader(ctx, req.token, endpoint)
		}
		if pow.err != nil {
			return pow.err
		}
		state, err := dsStreamChatAttempt(ctx, req, run, body, pow.header)
		if err != nil {
			if hadSession {
				dsForgetSessionLeaf(req.sessionID)
			}
			return err
		}
		if state.receivedCount > 0 {
			if sid, leaf := run.snapshot(); sid != "" && leaf != nil {
				dsRememberSessionLeaf(sid, dsNumericAny(leaf))
			} else if hadSession {
				dsForgetSessionLeaf(req.sessionID)
			}
			if state.usageBreakdown != nil {
				raw, _ := json.Marshal(map[string]any{"type": "USAGE_BREAKDOWN", "value": state.usageBreakdown})
				enqueueDsChatEvent(dsChatEvent{"search", req.requestID, string(raw), ""})
			}
			enqueueDsChatEvent(dsChatEvent{"done", req.requestID, strconv.FormatInt(state.usage, 10), ""})
			return nil
		}
		if attempt == 0 && req.kind == "regenerate" {
			leaf := dsCurrentMessageID(ctx, req.token, req.sessionID)
			if leaf != nil {
				body["child_message_id"] = dsNumericAny(leaf)
			}
			select {
			case <-time.After(1500 * time.Millisecond):
			case <-ctx.Done():
				dsForgetSessionLeaf(req.sessionID)
				return ctx.Err()
			}
			continue
		}
		break
	}
	if hadSession || req.sessionID != "" {
		dsForgetSessionLeaf(req.sessionID)
	}
	return errors.New(appText("官方没有返回内容，请重试", "The service returned no content. Please try again"))
}

func dsStreamChatAttempt(ctx context.Context, req dsNativeChatRequest, run *dsChatRun, body map[string]any, powHeader string) (*dsChatStreamState, error) {
	rawBody, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, "POST", dsChatBase+req.endpoint(), bytes.NewReader(rawBody))
	if err != nil {
		return nil, err
	}
	headers := dsClientHeaders(req.token)
	headers["x-ds-pow-response"] = powHeader
	headers["Accept"] = "text/event-stream"
	for k, v := range headers {
		httpReq.Header.Set(k, v)
	}
	resp, err := dsChatHTTPClient.Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%s HTTP %d", appText("发送失败", "Send failed"), resp.StatusCode)
	}
	contentType := resp.Header.Get("Content-Type")
	if !strings.Contains(contentType, "text/event-stream") {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var data map[string]any
		_ = dec.Decode(&data)
		msg := textVal(asMap(data["data"])["biz_msg"])
		if msg == "" {
			msg = textVal(data["msg"])
		}
		if msg == "" {
			msg = appText("网页接口返回非流式错误", "Web API returned a non-stream error")
		}
		return nil, errors.New(msg)
	}
	state := &dsChatStreamState{
		requestID: req.requestID,
		run:       run,
		toolsSeen: map[string]bool{},
	}
	reader := bufio.NewReaderSize(resp.Body, 32*1024)
	event := ""
	line := ""
	for {
		if state.finished && reader.Buffered() == 0 {
			break
		}
		var readErr error
		line, readErr = reader.ReadString('\n')
		if readErr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if !errors.Is(readErr, io.EOF) {
				return nil, readErr
			}
			if line != "" {
				if err := dsHandleSSELine(state, &event, line); err != nil {
					return nil, err
				}
			}
			break
		}
		if err := dsHandleSSELine(state, &event, line); err != nil {
			return nil, err
		}
	}
	return state, nil
}

var dsRegenLimitRe = regexp.MustCompile(`(?i)regeneration limit|regenerate limit|too frequent|too many|重新生成.{0,6}(上限|限制|频繁)|次数.{0,4}(上限|用完)|(编辑|重新生成).{0,4}频繁`)

func dsHandleSSELine(state *dsChatStreamState, event *string, line string) error {
	line = strings.TrimRight(line, "\r\n")
	if line == "" {
		*event = ""
		return nil
	}
	if strings.HasPrefix(line, "event:") {
		*event = strings.TrimSpace(line[len("event:"):])
		return nil
	}
	if !strings.HasPrefix(line, "data:") {
		return nil
	}
	raw := strings.TrimSpace(line[len("data:"):])
	if raw == "" {
		return nil
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	var dataObj map[string]any
	if err := dec.Decode(&dataObj); err != nil {
		return nil
	}
	ev := *event
	if (ev == "hint" || ev == "toast") && textVal(dataObj["type"]) == "error" {
		reason := textVal(dataObj["content"])
		if reason == "" {
			reason = textVal(dataObj["message"])
		}
		if reason == "" {
			reason = appText("网页接口返回错误", "Web API returned an error")
		}
		if dsRegenLimitRe.MatchString(reason) {
			return errors.New(appText("官方重新生成过于频繁，请稍后再试", "Official regenerate requests are too frequent. Please try again later"))
		}
		return errors.New(reason)
	}
	if ev == "ready" {
		if v, ok := dataObj["response_message_id"]; ok && v != nil && state.run != nil {
			normalized := dsNumericAny(v)
			state.run.updateResponseID(normalized)
			if sid, _ := state.run.snapshot(); sid != "" {
				dsRememberSessionLeaf(sid, normalized)
			}
		}
		return nil
	}
	if ev == "close" || ev == "finish" {
		state.finished = true
		return nil
	}
	dsApplyPatch(state, dataObj)
	return nil
}

type dsFrag struct {
	kind    string
	content string
	raw     map[string]any
}

type dsChatStreamState struct {
	requestID      string
	run            *dsChatRun
	path           string
	fragments      []*dsFrag
	usage          int64
	usageBreakdown any
	finished       bool
	toolsSeen      map[string]bool
	receivedCount  int
}

func dsFragKind(f map[string]any) string {
	raw := textVal(f["type"])
	if raw == "THINK" {
		return "THINK"
	}
	if strings.HasPrefix(raw, "TOOL_") || raw == "SEARCH" || raw == "READ_LINK" {
		return raw
	}
	return "RESPONSE"
}

func dsIsSpeakable(kind string) bool {
	return kind == "THINK" || kind == "RESPONSE"
}

func dsIsToolFragment(f map[string]any) bool {
	raw := textVal(f["type"])
	return strings.HasPrefix(raw, "TOOL_") || raw == "SEARCH" || raw == "READ_LINK"
}

func dsValueString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return textVal(v)
}

func (st *dsChatStreamState) emitDelta(kind, text string) {
	if text == "" {
		return
	}
	st.receivedCount++
	enqueueDsChatEvent(dsChatEvent{"delta", st.requestID, kind, text})
}

func dsToolReady(f map[string]any) bool {
	raw := textVal(f["type"])
	if raw == "SEARCH" || raw == "TOOL_SEARCH" || raw == "IMAGE_SEARCH" || raw == "TOOL_IMAGE_SEARCH" {
		return len(asList(f["results"])) > 0 || len(asList(f["images"])) > 0
	}
	return true
}

func (st *dsChatStreamState) emitTool(fragment map[string]any) {
	if !dsToolReady(fragment) {
		return
	}
	id := textVal(fragment["id"])
	var key string
	if id != "" {
		key = id
	} else {
		queries, _ := json.Marshal(fragment["queries"])
		key = textVal(fragment["type"]) + ":" + string(queries)
	}
	if st.toolsSeen == nil {
		st.toolsSeen = map[string]bool{}
	}
	if st.toolsSeen[key] {
		return
	}
	st.toolsSeen[key] = true
	st.receivedCount++
	raw, err := json.Marshal(fragment)
	if err != nil {
		raw = []byte("{}")
	}
	enqueueDsChatEvent(dsChatEvent{"search", st.requestID, string(raw), ""})
}

func (st *dsChatStreamState) ensureFragment(index int) *dsFrag {
	if len(st.fragments) == 0 {
		f := &dsFrag{kind: "RESPONSE", raw: map[string]any{"type": "RESPONSE"}}
		st.fragments = append(st.fragments, f)
		return f
	}
	if index >= 0 && index < len(st.fragments) {
		return st.fragments[index]
	}
	return st.fragments[len(st.fragments)-1]
}

func (st *dsChatStreamState) addFragment(raw any) {
	f := asMap(raw)
	if f == nil {
		return
	}
	kind := dsFragKind(f)
	content := dsValueString(f["content"])
	frag := &dsFrag{kind: kind, content: content, raw: f}
	st.fragments = append(st.fragments, frag)
	if content != "" && dsIsSpeakable(kind) {
		st.emitDelta(kind, content)
	}
	if dsIsToolFragment(f) {
		st.emitTool(f)
	}
}

func dsFragmentIndexFromPath(p string) int {
	const prefix = "response/fragments/"
	if !strings.HasPrefix(p, prefix) {
		return -1
	}
	rest := strings.TrimPrefix(p, prefix)
	first := rest
	if idx := strings.IndexByte(rest, '/'); idx >= 0 {
		first = rest[:idx]
	}
	if first == "-1" || first == "" {
		return -1
	}
	if n, err := strconv.Atoi(first); err == nil {
		return n
	}
	return -1
}

func (st *dsChatStreamState) applyFragmentSnapshot(raw any) {
	var rawList []any
	if list := asList(raw); list != nil {
		rawList = list
	} else if m := asMap(raw); m != nil {
		rawList = []any{m}
	} else {
		return
	}
	newFrags := make([]*dsFrag, 0, len(rawList))
	for i, rawFrag := range rawList {
		f := asMap(rawFrag)
		if f == nil {
			continue
		}
		kind := dsFragKind(f)
		content := dsValueString(f["content"])
		frag := &dsFrag{kind: kind, content: content, raw: f}
		var old *dsFrag
		if i < len(st.fragments) {
			old = st.fragments[i]
		}
		if old != nil && old.kind == kind {
			if content != "" && dsIsSpeakable(kind) {
				switch {
				case content == old.content:
				case old.content == "":
					st.emitDelta(kind, content)
				case strings.HasPrefix(content, old.content):
					if suffix := content[len(old.content):]; suffix != "" {
						st.emitDelta(kind, suffix)
					}
				}
			}
		} else if content != "" && dsIsSpeakable(kind) {
			st.emitDelta(kind, content)
		}
		newFrags = append(newFrags, frag)
	}
	st.fragments = newFrags
	for _, frag := range newFrags {
		if frag.raw != nil && dsIsToolFragment(frag.raw) {
			st.emitTool(frag.raw)
		}
	}
}

func (st *dsChatStreamState) applyFragmentField(frag *dsFrag, field string, payload map[string]any) {
	if frag == nil || field == "" {
		return
	}
	op := textVal(payload["o"])
	if field == "content" {
		if op == "APPEND" {
			appendText := dsValueString(payload["v"])
			frag.content += appendText
			if frag.raw == nil {
				frag.raw = map[string]any{}
			}
			frag.raw["content"] = frag.content
			if appendText != "" && dsIsSpeakable(frag.kind) {
				st.emitDelta(frag.kind, appendText)
			}
			return
		}
		if v, exists := payload["v"]; exists {
			prev := frag.content
			next := dsValueString(v)
			frag.content = next
			if frag.raw == nil {
				frag.raw = map[string]any{}
			}
			frag.raw["content"] = frag.content
			if dsIsSpeakable(frag.kind) {
				if prev == "" {
					if next != "" {
						st.emitDelta(frag.kind, next)
					}
				} else if len(next) > len(prev) && strings.HasPrefix(next, prev) {
					if suffix := next[len(prev):]; suffix != "" {
						st.emitDelta(frag.kind, suffix)
					}
				}
			}
		}
		return
	}
	if frag.raw == nil {
		frag.raw = map[string]any{"type": frag.kind}
	}
	if v, exists := payload["v"]; exists {
		frag.raw[field] = v
	}
	if field == "type" {
		if kind := dsFragKind(frag.raw); kind != "" {
			frag.kind = kind
		}
	}
	if dsIsToolFragment(frag.raw) {
		switch field {
		case "results", "queries", "images", "status", "type", "content":
			st.emitTool(frag.raw)
		}
	}
}

func dsApplyPatch(st *dsChatStreamState, payload map[string]any) {
	if payload == nil {
		return
	}
	p := textVal(payload["p"])
	op := textVal(payload["o"])
	if p == "" {
		if vMap := asMap(payload["v"]); vMap != nil {
			if response := asMap(vMap["response"]); response != nil {
				for _, raw := range asList(response["fragments"]) {
					st.addFragment(raw)
				}
				if v, ok := response["accumulated_token_usage"]; ok && v != nil {
					st.usage = dsInt(v, st.usage)
				}
				return
			}
		}
	}
	if p != "" {
		st.path = p
	}
	if op == "BATCH" {
		if items := asList(payload["v"]); items != nil {
			if p == "response" {
				for _, raw := range items {
					item := asMap(raw)
					if item == nil {
						continue
					}
					ip := textVal(item["p"])
					iv := item["v"]
					switch ip {
					case "fragments":
						if textVal(item["o"]) == "APPEND" {
							for _, rawFrag := range asList(iv) {
								st.addFragment(rawFrag)
							}
						} else {
							st.applyFragmentSnapshot(iv)
						}
					case "accumulated_token_usage":
						st.usage = dsInt(iv, 0)
					case "quasi_status":
						if textVal(iv) == "FINISHED" {
							st.finished = true
						}
					case "usage_breakdown":
						if m := asMap(iv); m != nil {
							st.usageBreakdown = m
						}
					default:
						if strings.HasPrefix(ip, "fragments/") {
							dsApplyPatch(st, map[string]any{"p": "response/" + ip, "o": item["o"], "v": iv})
						}
					}
				}
				return
			}
			if strings.HasPrefix(p, "response/fragments/") {
				frag := st.ensureFragment(dsFragmentIndexFromPath(p))
				for _, raw := range items {
					item := asMap(raw)
					if item == nil {
						continue
					}
					st.applyFragmentField(frag, textVal(item["p"]), item)
				}
				return
			}
			for _, raw := range items {
				item := asMap(raw)
				if item == nil {
					continue
				}
				ip := textVal(item["p"])
				switch ip {
				case "accumulated_token_usage":
					st.usage = dsInt(item["v"], 0)
				case "quasi_status":
					if textVal(item["v"]) == "FINISHED" {
						st.finished = true
					}
				case "usage_breakdown":
					if m := asMap(item["v"]); m != nil {
						st.usageBreakdown = m
					}
				}
			}
			return
		}
	}
	if strings.HasPrefix(p, "response/usage_breakdown") {
		if p == "response/usage_breakdown" {
			if vMap := asMap(payload["v"]); vMap != nil {
				st.usageBreakdown = vMap
			}
		} else if st.usageBreakdown != nil {
			if root, ok := st.usageBreakdown.(map[string]any); ok {
				rest := strings.TrimPrefix(p, "response/usage_breakdown/")
				keys := strings.Split(rest, "/")
				if len(keys) > 0 {
					node := root
					for ki := 0; ki < len(keys)-1; ki++ {
						next := asMap(node[keys[ki]])
						if next == nil {
							next = map[string]any{}
							node[keys[ki]] = next
						}
						node = next
					}
					if v, exists := payload["v"]; exists {
						node[keys[len(keys)-1]] = v
					}
				}
			}
		}
		return
	}
	if p == "response/status" && textVal(payload["v"]) == "FINISHED" {
		st.finished = true
		return
	}
	if p == "response" && op == "SET" {
		if vMap := asMap(payload["v"]); vMap != nil && vMap["fragments"] != nil {
			st.applyFragmentSnapshot(vMap["fragments"])
			if v, ok := vMap["accumulated_token_usage"]; ok && v != nil {
				st.usage = dsInt(v, st.usage)
			}
			return
		}
	}
	if p == "response/fragments" {
		if op == "APPEND" {
			for _, raw := range asList(payload["v"]) {
				st.addFragment(raw)
			}
		} else {
			st.applyFragmentSnapshot(payload["v"])
		}
		return
	}
	if p != "" && strings.Contains(p, "fragments") && strings.HasSuffix(p, "/content") {
		index := dsFragmentIndexFromPath(p)
		frag := st.ensureFragment(index)
		st.applyFragmentField(frag, "content", payload)
		return
	}
	if p != "" && strings.HasPrefix(p, "response/fragments/") {
		rest := strings.TrimPrefix(p, "response/fragments/")
		parts := strings.Split(rest, "/")
		if len(parts) >= 2 {
			frag := st.ensureFragment(dsFragmentIndexFromPath(p))
			field := strings.Join(parts[1:], "/")
			st.applyFragmentField(frag, field, payload)
			return
		}
	}
	if p == "" {
		if v, ok := payload["v"]; ok {
			if s, ok := v.(string); ok && len(st.fragments) > 0 {
				last := st.ensureFragment(len(st.fragments) - 1)
				last.content += s
				if last.raw == nil {
					last.raw = map[string]any{}
				}
				last.raw["content"] = last.content
				if dsIsSpeakable(last.kind) {
					st.emitDelta(last.kind, s)
				}
			}
		}
	}
}

func (s *accountStore) DsChatStop(requestID string) {
	markDsChatStopped(requestID)
	dsChatRunsMu.Lock()
	run := dsChatRuns[requestID]
	dsChatRunsMu.Unlock()
	if run == nil {
		return
	}
	run.cancel()
	sessionID, responseID := run.snapshot()
	if sessionID != "" && responseID != nil {
		go dsStopOfficialStream(run.token, sessionID, responseID)
	}
}

func dsStopOfficialStream(token, sessionID string, responseID any) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	headers := dsClientHeaders(token)
	if header, err := dsCreatePowHeader(ctx, token, "/api/v0/chat/stop_stream"); err == nil {
		headers["x-ds-pow-response"] = header
	}
	body := map[string]any{
		"chat_session_id": sessionID,
		"message_id":      dsNumericAny(responseID),
	}
	_, _ = dsRequestJSONCtx(ctx, dsChatBase+"/api/v0/chat/stop_stream", "POST", headers, body)
}

/* ---------- DS 网页附件上传 ---------- */

type dsUploadBuffer struct {
	mu       sync.Mutex
	token    string
	name     string
	mime     string
	path     string
	file     *os.File
	started  time.Time
	closed   bool
	canceled bool
}

func (b *dsUploadBuffer) closeFileLocked() {
	if b.file != nil {
		_ = b.file.Close()
		b.file = nil
	}
}

func (b *dsUploadBuffer) discard() {
	b.mu.Lock()
	b.canceled = true
	b.closeFileLocked()
	path := b.path
	b.mu.Unlock()
	if path != "" {
		_ = os.Remove(path)
	}
}

var dsUploadBufsMu sync.Mutex
var dsUploadBufs = map[string]*dsUploadBuffer{}
var dsUploadTasksMu sync.Mutex
var dsUploadTasks = map[string]context.CancelFunc{}

func dsUploadDir() string {
	dir := filepath.Join(cacheDataDir(), "ds-upload")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func (s *accountStore) DsChatUploadBegin(requestID, accountID, name, mime string) bool {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return false
	}
	if strings.TrimSpace(requestID) == "" {
		return false
	}
	f, err := os.CreateTemp(dsUploadDir(), "upload-*")
	if err != nil {
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("附件上传失败", "Attachment upload failed"), ""})
		return false
	}
	now := time.Now()
	buf := &dsUploadBuffer{token: token, name: name, mime: mime, path: f.Name(), file: f, started: now}
	dsUploadBufsMu.Lock()
	var stale []*dsUploadBuffer
	for key, old := range dsUploadBufs {
		if !old.started.IsZero() && now.Sub(old.started) > 15*time.Minute {
			delete(dsUploadBufs, key)
			stale = append(stale, old)
		}
	}
	old := dsUploadBufs[requestID]
	dsUploadBufs[requestID] = buf
	dsUploadBufsMu.Unlock()
	for _, item := range stale {
		item.discard()
	}
	if old != nil {
		old.discard()
	}
	return true
}

func (s *accountStore) DsChatUploadChunk(requestID, base64Data string) bool {
	dsUploadBufsMu.Lock()
	buf := dsUploadBufs[requestID]
	dsUploadBufsMu.Unlock()
	if buf == nil {
		return false
	}
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(base64Data))
	if err != nil {
		return false
	}
	buf.mu.Lock()
	defer buf.mu.Unlock()
	if buf.closed || buf.canceled || buf.file == nil {
		return false
	}
	_, err = buf.file.Write(raw)
	return err == nil
}

func (s *accountStore) DsChatUploadEnd(requestID string) bool {
	dsUploadBufsMu.Lock()
	buf := dsUploadBufs[requestID]
	if buf != nil {
		delete(dsUploadBufs, requestID)
	}
	dsUploadBufsMu.Unlock()
	if buf == nil {
		return false
	}
	buf.mu.Lock()
	if buf.closed || buf.canceled || buf.file == nil {
		buf.mu.Unlock()
		buf.discard()
		return false
	}
	_ = buf.file.Close()
	buf.file = nil
	buf.closed = true
	buf.mu.Unlock()
	s.startDsUpload(buf, requestID)
	return true
}

func (s *accountStore) startDsUpload(buf *dsUploadBuffer, requestID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Second)
	dsUploadTasksMu.Lock()
	if old := dsUploadTasks[requestID]; old != nil {
		old()
	}
	dsUploadTasks[requestID] = cancel
	dsUploadTasksMu.Unlock()
	go func() {
		defer func() {
			dsUploadTasksMu.Lock()
			delete(dsUploadTasks, requestID)
			dsUploadTasksMu.Unlock()
			cancel()
		}()
		defer os.Remove(buf.path)
		if err := dsUploadFile(ctx, buf, requestID); err != nil {
			msg := err.Error()
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				msg = appText("已停止", "Stopped")
			}
			if msg == "" {
				msg = appText("附件上传失败", "Attachment upload failed")
			}
			enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, msg, ""})
		}
	}()
}

func (s *accountStore) DsChatUpload(requestID, accountID, base64Data, name, mime string) {
	token := s.TokenFor(accountID)
	if strings.TrimSpace(token) == "" {
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("DS 登录已失效，请在接口管理里重新登录", "DS sign-in has expired. Please sign in again in Account management"), ""})
		return
	}
	f, err := os.CreateTemp(dsUploadDir(), "upload-*")
	if err != nil {
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("附件上传失败", "Attachment upload failed"), ""})
		return
	}
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(base64Data))
	if err == nil {
		_, err = f.Write(raw)
	}
	if err == nil {
		err = f.Close()
	} else {
		_ = f.Close()
	}
	if err != nil {
		_ = os.Remove(f.Name())
		enqueueDsChatEvent(dsChatEvent{"uploadError", requestID, appText("附件上传失败", "Attachment upload failed"), ""})
		return
	}
	buf := &dsUploadBuffer{token: token, name: name, mime: mime, path: f.Name(), closed: true}
	s.startDsUpload(buf, requestID)
}

func (s *accountStore) DsChatUploadAbort(requestID string) bool {
	dsUploadBufsMu.Lock()
	buf := dsUploadBufs[requestID]
	if buf != nil {
		delete(dsUploadBufs, requestID)
	}
	dsUploadBufsMu.Unlock()
	if buf != nil {
		buf.discard()
	}
	dsUploadTasksMu.Lock()
	cancel := dsUploadTasks[requestID]
	delete(dsUploadTasks, requestID)
	dsUploadTasksMu.Unlock()
	if cancel != nil {
		cancel()
	}
	return true
}

func dsUploadErrorMessage(raw map[string]any) string {
	msg := textVal(asMap(raw["data"])["biz_msg"])
	if msg == "" {
		msg = textVal(raw["msg"])
	}
	return msg
}

func dsQuoteHeaderValue(value string) string {
	replacer := strings.NewReplacer("\\", "\\\\", "\"", "\\\"", "\r", "", "\n", "")
	return replacer.Replace(value)
}

func dsUploadFile(ctx context.Context, buf *dsUploadBuffer, requestID string) error {
	powHeader, err := dsCreatePowHeader(ctx, buf.token, "/api/v0/file/upload_file")
	if err != nil {
		return err
	}
	file, err := os.Open(buf.path)
	if err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	defer file.Close()
	var boundaryBytes [12]byte
	_, _ = rand.Read(boundaryBytes[:])
	boundary := "----DeepLink" + hex.EncodeToString(boundaryBytes[:])
	name := buf.name
	if strings.TrimSpace(name) == "" {
		name = "file"
	}
	mimeType := buf.mime
	if strings.TrimSpace(mimeType) == "" {
		mimeType = "application/octet-stream"
	}
	prefix := []byte(fmt.Sprintf("--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"%s\"\r\nContent-Type: %s\r\n\r\n", boundary, dsQuoteHeaderValue(name), mimeType))
	suffix := []byte("\r\n--" + boundary + "--\r\n")
	formFile, err := os.CreateTemp(dsUploadDir(), "form-*")
	if err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	formPath := formFile.Name()
	defer os.Remove(formPath)
	defer formFile.Close()
	if _, err := formFile.Write(prefix); err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	if _, err := io.Copy(formFile, file); err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	if _, err := formFile.Write(suffix); err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	formInfo, err := formFile.Stat()
	if err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	if _, err := formFile.Seek(0, io.SeekStart); err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	httpReq, err := http.NewRequestWithContext(ctx, "POST", dsChatBase+"/api/v0/file/upload_file", formFile)
	if err != nil {
		return err
	}
	headers := dsClientHeaders(buf.token)
	headers["x-ds-pow-response"] = powHeader
	headers["User-Agent"] = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
	for k, v := range headers {
		httpReq.Header.Set(k, v)
	}
	httpReq.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	httpReq.ContentLength = formInfo.Size()
	resp, err := dsUploadHTTPClient.Do(httpReq)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := appText("附件上传失败", "Attachment upload failed")
		if readErr == nil {
			dec := json.NewDecoder(bytes.NewReader(raw))
			dec.UseNumber()
			var data map[string]any
			if dec.Decode(&data) == nil {
				if m := dsUploadErrorMessage(data); m != "" {
					msg = m
				}
			}
		}
		return errors.New(msg)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var data map[string]any
	if err := dec.Decode(&data); err != nil {
		return errors.New(appText("附件上传失败", "Attachment upload failed"))
	}
	dataField := asMap(data["data"])
	biz := asMap(dataField["biz_data"])
	id := textVal(biz["id"])
	if id == "" {
		msg := dsUploadErrorMessage(data)
		if msg == "" {
			msg = appText("附件上传失败", "Attachment upload failed")
		}
		return errors.New(msg)
	}
	if dsIsReadyUploadStatus(textVal(biz["status"])) {
		enqueueDsChatEvent(dsChatEvent{"uploaded", requestID, id, ""})
		return nil
	}
	var lastErr error
	for i := 0; i < 100; i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(500 * time.Millisecond):
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		fetched, err := dsRequestJSONCtx(ctx, dsChatBase+"/api/v0/file/fetch_files?file_ids="+url.QueryEscape(id), "GET", dsClientHeaders(buf.token), nil)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			lastErr = err
			continue
		}
		files := asList(asMap(asMap(fetched["data"])["biz_data"])["files"])
		if len(files) > 0 {
			fileInfo := asMap(files[0])
			status := textVal(fileInfo["status"])
			if dsIsReadyUploadStatus(status) {
				enqueueDsChatEvent(dsChatEvent{"uploaded", requestID, id, ""})
				return nil
			}
			if strings.EqualFold(strings.TrimSpace(status), "FAILED") ||
				strings.EqualFold(strings.TrimSpace(status), "ERROR") ||
				strings.EqualFold(strings.TrimSpace(status), "REJECTED") {
				return errors.New(appText("附件解析失败", "Failed to parse attachment"))
			}
			lastErr = fmt.Errorf("status=%s", status)
		} else {
			lastErr = errors.New("file not found")
		}
	}
	if lastErr != nil {
		nativeLogf("dschat", "upload poll timeout id=%s err=%v", id, lastErr)
	}
	return errors.New(appText("附件解析超时，请重试", "Attachment processing timed out. Please try again"))
}

func dsIsReadyUploadStatus(status string) bool {
	switch strings.ToLower(strings.TrimSpace(status)) {
	case "success", "processed", "ready", "done", "available", "completed", "finished":
		return true
	default:
		return false
	}
}

/* ---------- DS 网页附件下载 ---------- */

func isSafeDialIP(ip net.IP) bool {
	if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() || ip.IsMulticast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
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
		mime := resp.Header.Get("Content-Type")
		if mime == "" {
			mime = "application/octet-stream"
		}
		// 直接流式写入本地缓存文件，避免大附件在 Go 堆里占用几十 MB 再转 base64
		dir := dsDownloadCacheDir()
		name := safeDsDownloadName(requestID) + ".bin"
		tmp := filepath.Join(dir, name+".tmp")
		final := filepath.Join(dir, name)
		f, err := os.Create(tmp)
		if err != nil {
			_ = os.MkdirAll(dir, 0o755)
			f, err = os.Create(tmp)
		}
		if err != nil {
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("保存附件失败", "Failed to save attachment"), ""})
			return
		}
		n, copyErr := io.Copy(f, io.LimitReader(resp.Body, maxSize+1))
		closeErr := f.Close()
		if copyErr != nil || closeErr != nil {
			_ = os.Remove(tmp)
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("读取附件失败", "Failed to read attachment"), ""})
			return
		}
		if n > maxSize {
			_ = os.Remove(tmp)
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("附件过大", "Attachment too large"), ""})
			return
		}
		if err := os.Rename(tmp, final); err != nil {
			_ = os.Remove(tmp)
			enqueueDsChatEvent(dsChatEvent{"downloadError", requestID, appText("保存附件失败", "Failed to save attachment"), ""})
			return
		}
		go pruneDsDownloadCache(dir)
		enqueueDsChatEvent(dsChatEvent{"downloaded", requestID, "/ds-downloads/" + name, mime})
	}()
}

func dsDownloadCacheDir() string {
	dir := filepath.Join(cacheDataDir(), "ds-downloads")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func safeDsDownloadName(requestID string) string {
	var b strings.Builder
	for _, r := range requestID {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			b.WriteRune(r)
		}
	}
	name := strings.Trim(b.String(), ".")
	if name == "" {
		name = fmt.Sprintf("dl-%d", time.Now().UnixNano())
	}
	return name
}

func pruneDsDownloadCache(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-10 * time.Minute)
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err == nil && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, entry.Name()))
		}
	}
}
