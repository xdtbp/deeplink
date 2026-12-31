package main

import (
	"archive/zip"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/xdtbp/deeplink-mygo/modules/localasr"
)

type asrModelSpec struct {
	id      string
	repo    string
	kind    string
	files   [][2]string
	zip     string
	encoder string
	decoder string
	joiner  string
}

var asrSpecs = map[string]asrModelSpec{
	"paraformer-zh-small": {
		id:   "paraformer-zh-small",
		repo: "pengzhendong/sherpa-onnx-paraformer-zh-small",
		kind: "paraformer",
		files: [][2]string{
			{"model.int8.onnx", "model.int8.onnx"},
			{"tokens.txt", "tokens.txt"},
		},
	},
	"zipformer-small": {
		id:   "zipformer-small",
		repo: "pkufool/zipformer-small",
		kind: "transducer",
		files: [][2]string{
			{"encoder.int8.onnx", "encoder.int8.onnx"},
			{"decoder.onnx", "decoder.onnx"},
			{"joiner.int8.onnx", "joiner.int8.onnx"},
			{"data/tokens.txt", "tokens.txt"},
		},
		encoder: "encoder.int8.onnx",
		decoder: "decoder.onnx",
		joiner:  "joiner.int8.onnx",
	},
	"sensevoice-int8": {
		id:   "sensevoice-int8",
		repo: "sofarsogood001/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8",
		kind: "sensevoice",
		zip:  "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.zip",
	},
}

type localAsrState struct {
	mu          sync.Mutex
	epoch       int
	dataGen     int
	downloading map[string]bool
	progress    map[string]int
	errors      map[string]string
	cancels     map[string]context.CancelFunc
	contexts    map[string]context.Context
	engine      localasr.Engine
	idleTimer   *time.Timer
}

var localASR = &localAsrState{
	downloading: map[string]bool{},
	progress:    map[string]int{},
	errors:      map[string]string{},
	cancels:     map[string]context.CancelFunc{},
	contexts:    map[string]context.Context{},
}

func asrRootDir() string {
	dir := filepath.Join(userDataDir(), "asr")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func asrModelDir(id string) string {
	return filepath.Join(asrRootDir(), id)
}

func asrIsReady(spec asrModelSpec, dir string) bool {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	has := func(name string) bool {
		if name == "" {
			return false
		}
		st, err := os.Stat(filepath.Join(dir, name))
		return err == nil && st.Mode().IsRegular() && st.Size() > 0
	}
	switch spec.kind {
	case "paraformer":
		return (has("model.int8.onnx") || has("model_quant.onnx")) && has("tokens.txt")
	case "sensevoice":
		return has("model.int8.onnx") && has("tokens.txt")
	case "transducer":
		return has(spec.encoder) && has(spec.decoder) && has(spec.joiner) && has("tokens.txt")
	}
	return false
}

func emitAsrStatus(modelID, state string, progress int, errMsg string) {
	payload := map[string]any{
		"modelId":  modelID,
		"state":    state,
		"progress": progress,
	}
	if errMsg != "" {
		payload["error"] = errMsg
	}
	nativeLogf("asr", "status model=%s state=%s progress=%d error=%s", modelID, state, progress, errMsg)
	emitNativeCall("__dsLocalAsrStatus", payload)
}

func emitAsrResult(payload map[string]any) {
	ok, _ := payload["ok"].(bool)
	text, _ := payload["text"].(string)
	errMsg, _ := payload["error"].(string)
	nativeLogf("asr", "result ok=%t textLen=%d error=%s", ok, len(text), errMsg)
	emitNativeCall("__dsLocalAsrResult", payload)
}

func (s *localAsrState) Status(modelID string) string {
	spec, ok := asrSpecs[modelID]
	if !ok {
		raw, _ := json.Marshal(map[string]any{"ok": false, "error": appText("未知模型", "Unknown model")})
		return string(raw)
	}
	dir := asrModelDir(modelID)
	ready := asrIsReady(spec, dir)
	s.mu.Lock()
	busy := s.downloading[modelID] && !ready
	progress := s.progress[modelID]
	errMsg := s.errors[modelID]
	s.mu.Unlock()
	if ready {
		progress = 100
	}
	out := map[string]any{
		"ok":          true,
		"modelId":     modelID,
		"ready":       ready,
		"downloading": busy,
		"progress":    progress,
		"path":        dir,
	}
	if !ready && !busy && errMsg != "" {
		out["error"] = errMsg
	}
	raw, _ := json.Marshal(out)
	return string(raw)
}

func modelScopeURL(repo, remotePath string) string {
	segments := strings.Split(remotePath, "/")
	encoded := make([]string, len(segments))
	for i, seg := range segments {
		encoded[i] = strings.ReplaceAll(url.QueryEscape(seg), "+", "%20")
	}
	return "https://www.modelscope.cn/models/" + repo + "/resolve/master/" + strings.Join(encoded, "/")
}

func asrHTTPClient() *http.Client {
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		ResponseHeaderTimeout: 30 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		IdleConnTimeout:       90 * time.Second,
	}
	return &http.Client{Transport: transport}
}

func probeRemoteSize(ctx context.Context, repo, remotePath string) int64 {
	probeCtx, cancelProbe := context.WithTimeout(ctx, 30*time.Second)
	defer cancelProbe()
	req, err := http.NewRequestWithContext(probeCtx, "GET", modelScopeURL(repo, remotePath), nil)
	if err != nil {
		return 0
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 deeplink-app")
	req.Header.Set("Range", "bytes=0-0")
	client := asrHTTPClient()
	resp, err := client.Do(req)
	if err != nil {
		return 0
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if cr := resp.Header.Get("Content-Range"); cr != "" {
			if idx := strings.LastIndex(cr, "/"); idx >= 0 {
				if n, err := strconv.ParseInt(strings.TrimSpace(cr[idx+1:]), 10, 64); err == nil && n > 0 {
					return n
				}
			}
		}
		if resp.ContentLength > 0 {
			return resp.ContentLength
		}
	}
	return 0
}

func asrFetchFile(ctx context.Context, modelID, repo, remotePath, target string, allBytes, doneBefore, expected int64, progress func(int)) error {
	reqCtx, cancelReq := context.WithCancel(ctx)
	defer cancelReq()
	var idleTimer *time.Timer
	idleTimer = time.AfterFunc(60*time.Second, cancelReq)
	defer idleTimer.Stop()
	req, err := http.NewRequestWithContext(reqCtx, "GET", modelScopeURL(repo, remotePath), nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 deeplink-app")
	client := asrHTTPClient()
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	total := expected
	if total <= 0 {
		total = resp.ContentLength
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	part := target + ".part"
	_ = os.Remove(part)
	out, err := os.Create(part)
	if err != nil {
		return err
	}
	buf := make([]byte, 128*1024)
	var done int64
	var readErr error
	lastNotify := time.Now()
	lastPct := -1
	for {
		idleTimer.Reset(60 * time.Second)
		n, err := resp.Body.Read(buf)
		readErr = err
		if n > 0 {
			if _, werr := out.Write(buf[:n]); werr != nil {
				_ = out.Close()
				_ = os.Remove(part)
				return werr
			}
			done += int64(n)
			now := time.Now()
			if now.Sub(lastNotify) > 120*time.Millisecond {
				lastNotify = now
				pct := -1
				switch {
				case allBytes > 0:
					pct = int((doneBefore+done)*100/allBytes) - 0
					if pct > 99 {
						pct = 99
					}
				case total > 0:
					pct = int(done * 100 / total)
					if pct > 99 {
						pct = 99
					}
				}
				if pct >= 0 && pct != lastPct {
					lastPct = pct
					progress(pct)
				}
			}
		}
		if err != nil {
			break
		}
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(part)
		return err
	}
	if readErr != io.EOF {
		_ = os.Remove(part)
		if readErr == nil {
			readErr = io.ErrUnexpectedEOF
		}
		return readErr
	}
	if total > 0 && done != total {
		_ = os.Remove(part)
		return fmt.Errorf("%s", appText("模型下载不完整", "Model download incomplete"))
	}
	if err := os.Rename(part, target); err != nil {
		_ = os.Remove(part)
		return err
	}
	return nil
}

func asrUnzipFlat(zipPath, dir string) error {
	reader, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer reader.Close()
	extracted := make([]string, 0, 2)
	cleanup := func() {
		for _, p := range extracted {
			_ = os.Remove(p)
		}
	}
	for _, entry := range reader.File {
		if entry.FileInfo().IsDir() || strings.Contains(entry.Name, "__MACOSX") {
			continue
		}
		name := entry.Name
		if idx := strings.LastIndex(name, "/"); idx >= 0 {
			name = name[idx+1:]
		}
		if name != "model.int8.onnx" && name != "tokens.txt" {
			continue
		}
		src, err := entry.Open()
		if err != nil {
			cleanup()
			return err
		}
		tmp := filepath.Join(dir, name+".extract")
		_ = os.Remove(tmp)
		out, err := os.Create(tmp)
		if err != nil {
			_ = src.Close()
			cleanup()
			return err
		}
		_, copyErr := io.Copy(out, src)
		_ = src.Close()
		closeErr := out.Close()
		if copyErr != nil {
			_ = os.Remove(tmp)
			cleanup()
			return copyErr
		}
		if closeErr != nil {
			_ = os.Remove(tmp)
			cleanup()
			return closeErr
		}
		target := filepath.Join(dir, name)
		if err := os.Rename(tmp, target); err != nil {
			_ = os.Remove(tmp)
			cleanup()
			return err
		}
		extracted = append(extracted, target)
	}
	return nil
}

func (s *localAsrState) setProgress(modelID string, pct int, epoch int) {
	s.mu.Lock()
	if s.epoch != epoch {
		s.mu.Unlock()
		return
	}
	s.progress[modelID] = pct
	s.mu.Unlock()
	emitAsrStatus(modelID, "downloading", pct, "")
}

func (s *localAsrState) Download(modelID string) {
	spec, ok := asrSpecs[modelID]
	if !ok {
		return
	}
	dir := asrModelDir(modelID)
	if asrIsReady(spec, dir) {
		s.mu.Lock()
		s.progress[modelID] = 100
		s.mu.Unlock()
		emitAsrStatus(modelID, "ready", 100, "")
		return
	}
	s.mu.Lock()
	if s.downloading[modelID] {
		p := s.progress[modelID]
		s.mu.Unlock()
		emitAsrStatus(modelID, "downloading", p, "")
		return
	}
	s.downloading[modelID] = true
	s.dataGen++
	delete(s.errors, modelID)
	s.progress[modelID] = 0
	epoch := s.epoch
	ctx, cancel := context.WithCancel(context.Background())
	s.cancels[modelID] = cancel
	s.contexts[modelID] = ctx
	s.mu.Unlock()
	emitAsrStatus(modelID, "downloading", 0, "")
	go func() {
		defer func() {
			cancel()
			s.mu.Lock()
			if s.contexts[modelID] == ctx {
				delete(s.cancels, modelID)
				delete(s.contexts, modelID)
				delete(s.downloading, modelID)
			}
			s.mu.Unlock()
		}()
		fail := func(err error) {
			s.mu.Lock()
			if s.epoch == epoch {
				msg := appText("下载失败", "Download failed")
				if err != nil {
					msg = err.Error()
				}
				s.errors[modelID] = msg
				s.progress[modelID] = 0
				s.mu.Unlock()
				emitAsrStatus(modelID, "error", 0, msg)
			} else {
				s.mu.Unlock()
			}
		}
		_ = os.MkdirAll(dir, 0o755)
		type asrTask struct {
			remote   string
			target   string
			expected int64
		}
		allTasks := []asrTask{}
		var zipFile string
		if spec.zip != "" {
			zipFile = filepath.Join(dir, "_download.zip")
			_ = os.Remove(zipFile)
			allTasks = append(allTasks, asrTask{remote: spec.zip, target: zipFile})
		} else {
			for _, pair := range spec.files {
				allTasks = append(allTasks, asrTask{remote: pair[0], target: filepath.Join(dir, pair[1])})
			}
		}
		tasks := make([]asrTask, 0, len(allTasks))
		var allBytes int64
		for _, task := range allTasks {
			if ctx.Err() != nil {
				return
			}
			size := probeRemoteSize(ctx, spec.repo, task.remote)
			task.expected = size
			if spec.zip == "" {
				if info, err := os.Stat(task.target); err == nil && info.Mode().IsRegular() && info.Size() > 0 && (size <= 0 || info.Size() == size) {
					continue
				}
			}
			allBytes += size
			tasks = append(tasks, task)
		}
		var doneBefore int64
		for i, task := range tasks {
			if ctx.Err() != nil {
				return
			}
			err := asrFetchFile(ctx, modelID, spec.repo, task.remote, task.target, allBytes, doneBefore, task.expected, func(pct int) {
				s.setProgress(modelID, pct, epoch)
			})
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				fail(err)
				return
			}
			if task.expected > 0 {
				doneBefore += task.expected
			} else if info, err := os.Stat(task.target); err == nil {
				doneBefore += info.Size()
			}
			pct := 99
			if allBytes > 0 {
				pct = int(doneBefore * 100 / allBytes)
				if pct > 99 {
					pct = 99
				}
			} else if len(tasks) > 0 {
				pct = ((i + 1) * 100 / len(tasks))
				if pct > 99 {
					pct = 99
				}
			}
			s.setProgress(modelID, pct, epoch)
		}
		if zipFile != "" {
			if ctx.Err() != nil {
				return
			}
			if err := asrUnzipFlat(zipFile, dir); err != nil {
				fail(err)
				return
			}
			_ = os.Remove(zipFile)
		}
		tokensPath := filepath.Join(dir, "tokens.txt")
		if raw, err := os.ReadFile(tokensPath); err == nil && strings.Contains(string(raw), "\r") {
			_ = os.WriteFile(tokensPath, []byte(strings.ReplaceAll(string(raw), "\r", "")), 0o644)
		}
		if ctx.Err() != nil {
			return
		}
		if !asrIsReady(spec, dir) {
			fail(fmt.Errorf("%s", appText("模型文件不完整，请重试", "Model files are incomplete. Please try again")))
			return
		}
		s.mu.Lock()
		if s.epoch == epoch {
			s.progress[modelID] = 100
			delete(s.errors, modelID)
			s.mu.Unlock()
			emitAsrStatus(modelID, "ready", 100, "")
		} else {
			s.mu.Unlock()
		}
	}()
}

func localAsrErrorMessage(raw string) string {
	switch strings.TrimSpace(raw) {
	case "本地模型尚未下载完成":
		return appText("本地模型尚未下载完成", "Local model is not downloaded yet")
	case "未知本地模型":
		return appText("未知本地模型", "Unknown local model")
	case "本地模型加载失败":
		return appText("本地模型加载失败", "Failed to load local model")
	case "音频数据为空":
		return appText("音频数据为空", "Audio data is empty")
	default:
		return raw
	}
}

func stripBase64Space(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch r {
		case '\r', '\n', '\t', ' ':
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func (s *localAsrState) ensureEngineLocked() (localasr.Engine, error) {
	if s.engine != nil {
		return s.engine, nil
	}
	engine, err := localasr.NewEngine()
	if err != nil {
		return nil, err
	}
	s.engine = engine
	return engine, nil
}

func (s *localAsrState) stopIdleLocked() {
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
}

func (s *localAsrState) Release() {
	s.mu.Lock()
	s.stopIdleLocked()
	engine := s.engine
	s.engine = nil
	s.mu.Unlock()
	if engine != nil {
		go func() { _ = engine.Reset() }()
	}
}

func (s *localAsrState) Clear() int64 {
	s.mu.Lock()
	s.epoch++
	s.dataGen++
	gen := s.dataGen
	for id, cancel := range s.cancels {
		cancel()
		delete(s.cancels, id)
	}
	s.downloading = map[string]bool{}
	s.progress = map[string]int{}
	s.errors = map[string]string{}
	s.contexts = map[string]context.Context{}
	s.stopIdleLocked()
	engine := s.engine
	s.engine = nil
	s.mu.Unlock()
	root := asrRootDir()
	freed := walkSize(root)
	go func() {
		if engine != nil {
			_ = engine.Reset()
		}
		s.mu.Lock()
		same := s.dataGen == gen
		s.mu.Unlock()
		if same {
			_ = os.RemoveAll(root)
			_ = os.MkdirAll(root, 0o755)
		}
	}()
	return freed
}

func (s *localAsrState) Transcribe(wavBase64, modelID, requestID string) {
	go func() {
		fail := func(msg string) {
			emitAsrResult(map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		spec, ok := asrSpecs[modelID]
		if !ok {
			fail(appText("未知本地模型", "Unknown local model"))
			return
		}
		dir := asrModelDir(modelID)
		if !asrIsReady(spec, dir) {
			fail(appText("本地模型尚未下载完成，请先在接口设置中下载模型", "Local model is not downloaded yet. Download it in API routing first"))
			return
		}
		raw := wavBase64
		for i := 0; i < len(raw); i++ {
			if raw[i] <= 0x20 {
				raw = stripBase64Space(raw)
				break
			}
		}
		wav, err := base64.StdEncoding.DecodeString(raw)
		if err != nil {
			if wav, err = base64.RawStdEncoding.DecodeString(raw); err != nil {
				fail(appText("音频数据无效", "Invalid audio data"))
				return
			}
		}
		s.mu.Lock()
		s.stopIdleLocked()
		engine, err := s.ensureEngineLocked()
		s.mu.Unlock()
		if err != nil {
			fail(appText("当前平台不支持本地识别", "Local recognition is not supported on this platform"))
			return
		}
		text, err := engine.Transcribe(modelID, dir, wav)
		if err != nil {
			fail(localAsrErrorMessage(err.Error()))
		} else {
			emitAsrResult(map[string]any{"requestId": requestID, "ok": true, "text": text})
		}
		s.mu.Lock()
		if s.engine == engine {
			s.stopIdleLocked()
			s.idleTimer = time.AfterFunc(20*time.Second, func() {
				s.mu.Lock()
				eng := s.engine
				s.engine = nil
				s.idleTimer = nil
				s.mu.Unlock()
				if eng != nil {
					_ = eng.Reset()
				}
			})
		}
		s.mu.Unlock()
	}()
}
