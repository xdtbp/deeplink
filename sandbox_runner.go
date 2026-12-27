package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/audiocapture"
	"github.com/xdtbp/deeplink-mygo/dsnative"
)

const (
	runnerDocTTL     = 10 * time.Minute
	runnerDocMaxSize = 8 << 20
	runnerDocMax     = 8
)

type runnerDocument struct {
	html      string
	updatedAt time.Time
}

var (
	runnerDocsMu sync.Mutex
	runnerDocs   = map[string]runnerDocument{}
)

func runnerDocID(raw string) string {
	raw = strings.ToLower(strings.TrimSpace(raw))
	raw = strings.TrimSuffix(raw, ".sandbox.localhost")
	if len(raw) < 3 || len(raw) > 48 {
		return ""
	}
	for _, c := range raw {
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') {
			return ""
		}
	}
	return raw
}

func runnerPrepareDocument(html string) string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return ""
	}
	id := "r" + hex.EncodeToString(buf[:])
	now := time.Now()
	runnerDocsMu.Lock()
	defer runnerDocsMu.Unlock()
	for key, doc := range runnerDocs {
		if now.Sub(doc.updatedAt) > runnerDocTTL {
			delete(runnerDocs, key)
		}
	}
	if len(runnerDocs) >= runnerDocMax {
		oldestKey := ""
		var oldest time.Time
		for key, doc := range runnerDocs {
			if oldestKey == "" || doc.updatedAt.Before(oldest) {
				oldestKey = key
				oldest = doc.updatedAt
			}
		}
		if oldestKey != "" {
			delete(runnerDocs, oldestKey)
		}
	}
	runnerDocs[id] = runnerDocument{html: html, updatedAt: now}
	return id
}

func runnerCloseDocument(id string) bool {
	id = runnerDocID(id)
	if id == "" {
		return false
	}
	runnerDocsMu.Lock()
	defer runnerDocsMu.Unlock()
	if _, ok := runnerDocs[id]; ok {
		delete(runnerDocs, id)
		return true
	}
	return false
}

func (s *runtimeBridgeState) RunnerPrepare(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !appRequestAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	setAllowedCORS(w, r, appOriginAllowed)
	body, err := io.ReadAll(io.LimitReader(r.Body, runnerDocMaxSize+1))
	if err != nil || len(body) > runnerDocMaxSize {
		http.Error(w, "document too large", http.StatusRequestEntityTooLarge)
		return
	}
	id := runnerPrepareDocument(string(body))
	if id == "" {
		http.Error(w, "prepare failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, `{"host":"`+id+`.sandbox.localhost"}`)
}

func (s *runtimeBridgeState) RunnerClose(w http.ResponseWriter, r *http.Request) {
	setAllowedCORS(w, r, appOriginAllowed)
	if r.Method != http.MethodPost && r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	runnerCloseDocument(r.URL.Query().Get("id"))
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = io.WriteString(w, `{"ok":true}`)
}

// serveRunnerSandbox 在独立源 https://<id>.sandbox.localhost 下提供沙箱 HTML，
// 让沙箱具备真实安全源（媒体采集、剪贴板、音频等），同时与宿主页面跨域隔离。
func serveRunnerSandbox(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.NotFound(w, r)
		return
	}
	host := strings.ToLower(r.URL.Hostname())
	if strings.HasSuffix(host, ".sandbox.localhost") {
		host = strings.TrimSuffix(host, ".sandbox.localhost")
	}
	if host == "" {
		host = strings.ToLower(r.Host)
	}
	if strings.HasSuffix(host, ".sandbox.localhost") {
		host = strings.TrimSuffix(host, ".sandbox.localhost")
	}
	id := runnerDocID(host)
	if id == "" {
		http.NotFound(w, r)
		return
	}
	if path := r.URL.Path; path != "" && path != "/" && path != "/index.html" {
		http.NotFound(w, r)
		return
	}
	runnerDocsMu.Lock()
	doc, ok := runnerDocs[id]
	runnerDocsMu.Unlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = io.WriteString(w, doc.html)
}

func (s *runtimeBridgeState) AppClipboardWrite(text string) bool {
	if err := dsnative.Call(context.Background(), "clipboardWrite", map[string]any{"text": text}, nil); err == nil {
		return true
	}
	return false
}

func (s *runtimeBridgeState) AppClipboardRead() string {
	var out string
	if err := dsnative.Call(context.Background(), "clipboardRead", map[string]any{}, &out); err != nil {
		return ""
	}
	return out
}

func (s *runtimeBridgeState) AppOpenExternal(rawURL string) bool {
	rawURL = strings.TrimSpace(rawURL)
	u, err := url.Parse(rawURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	return mygo.Shell.OpenExternal(rawURL) == nil
}

// ---------- 沙箱原生麦克风流 ----------

var (
	sandboxMicSeq  atomic.Int64
	sandboxMicMu   sync.Mutex
	sandboxMicRecs = map[string]*audiocapture.Recorder{}
)

func (s *runtimeBridgeState) SandboxMicStart(sampleRate, frameMs int) string {
	if sampleRate <= 0 {
		sampleRate = 16000
	}
	if sampleRate < 8000 {
		sampleRate = 8000
	}
	if sampleRate > 48000 {
		sampleRate = 48000
	}
	if frameMs <= 0 {
		frameMs = 40
	}
	if frameMs < 10 {
		frameMs = 10
	}
	if frameMs > 200 {
		frameMs = 200
	}
	id := fmt.Sprintf("mic-%d-%d", time.Now().UnixMilli(), sandboxMicSeq.Add(1))
	var pcm []byte
	rec, err := audiocapture.Open(audiocapture.Options{
		Format:        audiocapture.Format{SampleRate: sampleRate, Channels: 1},
		FrameDuration: time.Duration(frameMs) * time.Millisecond,
		OnSamples: func(samples []float32, _ audiocapture.FrameInfo) {
			if len(samples) == 0 {
				return
			}
			need := len(samples) * 2
			if cap(pcm) < need {
				pcm = make([]byte, need)
			}
			buf := pcm[:need]
			n := audiocapture.Float32ToPCM16(buf, samples)
			if n <= 0 {
				return
			}
			emitNativeCall("__dsSandboxMicChunk", id, base64.StdEncoding.EncodeToString(buf[:n]))
		},
		OnError: func(err error) {
			msg := ""
			if err != nil {
				msg = err.Error()
			}
			emitNativeCall("__dsSandboxMicEnded", id, msg)
		},
	})
	if err != nil {
		raw, _ := json.Marshal(map[string]any{"ok": false, "reason": err.Error()})
		return string(raw)
	}
	if err := rec.Start(); err != nil {
		_ = rec.Close()
		raw, _ := json.Marshal(map[string]any{"ok": false, "reason": err.Error()})
		return string(raw)
	}
	sandboxMicMu.Lock()
	sandboxMicRecs[id] = rec
	sandboxMicMu.Unlock()
	raw, _ := json.Marshal(map[string]any{
		"ok":         true,
		"id":         id,
		"sampleRate": sampleRate,
		"channels":   1,
	})
	return string(raw)
}

func (s *runtimeBridgeState) SandboxMicStop(id string) bool {
	if id == "" {
		return false
	}
	sandboxMicMu.Lock()
	rec := sandboxMicRecs[id]
	delete(sandboxMicRecs, id)
	sandboxMicMu.Unlock()
	if rec == nil {
		return false
	}
	_ = rec.Close()
	return true
}

func (s *runtimeBridgeState) SandboxMicStopAll() {
	sandboxMicMu.Lock()
	recs := sandboxMicRecs
	sandboxMicRecs = map[string]*audiocapture.Recorder{}
	sandboxMicMu.Unlock()
	for _, rec := range recs {
		_ = rec.Close()
	}
}
