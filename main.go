package main

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

//go:embed native_bridge.js
var bridgeScript string

var nativeBridgeMu sync.Mutex
var appWindow *mygo.Window
var evalMu sync.Mutex

func evalBridgeJS(code string) {
	evalMu.Lock()
	defer evalMu.Unlock()
	win := appWindow
	if win == nil {
		return
	}
	if page := win.Page(); page != nil {
		_, _ = page.Eval(code)
	}
}

type bridgeRequest struct {
	Method string            `json:"method"`
	Args   []json.RawMessage `json:"args"`
}

// Go->WebView 回调优先走 MyGo 事件：框架在每一轮主循环合并成一次
// __mygo.receive 注入，避免每个增量/回调都单独 Page.Eval 往返。
// Android 8 等老 WebView 没有 MyGo 的 document-start 脚本能力，页面无法
// 注入 window.mygo，此时由页面握手切回 Page.Eval 异步队列，保持兼容。
var nativeWebCallEvent = mygo.NewEvent[map[string]any]("native:webcall")

var nativeCallBus = struct {
	mu        sync.Mutex
	handshake bool
	wantEvent bool
	useEvent  bool
	pending   []string
	draining  bool
}{}

func drainNativeFallback() {
	q := &nativeCallBus
	for {
		q.mu.Lock()
		if len(q.pending) == 0 {
			q.draining = false
			if q.handshake && q.wantEvent {
				q.useEvent = true
			}
			q.mu.Unlock()
			return
		}
		code := q.pending[0]
		q.pending = q.pending[1:]
		q.mu.Unlock()
		evalBridgeJS(code)
	}
}

func setNativeEventMode(useEvents bool) bool {
	q := &nativeCallBus
	q.mu.Lock()
	q.handshake = true
	q.wantEvent = useEvents
	if !useEvents {
		q.useEvent = false
	}
	if len(q.pending) > 0 && !q.draining {
		q.draining = true
		go drainNativeFallback()
	} else if useEvents && len(q.pending) == 0 {
		q.useEvent = true
	}
	q.mu.Unlock()
	nativeLogf("bridge", "native call bus ready events=%t", useEvents)
	return true
}

func enqueueNativeFallback(code string) {
	q := &nativeCallBus
	q.mu.Lock()
	if !q.handshake {
		if len(q.pending) < 4096 {
			q.pending = append(q.pending, code)
		}
		q.mu.Unlock()
		return
	}
	if !q.useEvent {
		q.pending = append(q.pending, code)
		if !q.draining {
			q.draining = true
			go drainNativeFallback()
		}
		q.mu.Unlock()
		return
	}
	q.mu.Unlock()
	// useEvent 期间偶尔 emit 失败（窗口销毁），直接求值兜底
	evalBridgeJS(code)
}

func emitNativeCall(fn string, args ...any) {
	if args == nil {
		args = []any{}
	}
	payload := map[string]any{"fn": fn, "args": args}
	q := &nativeCallBus
	q.mu.Lock()
	useEvent := q.handshake && q.useEvent
	if !useEvent {
		code := "window.__dsNativeCallDispatch && window.__dsNativeCallDispatch(" + jsLiteral(payload) + ")"
		if !q.handshake {
			if len(q.pending) < 4096 {
				q.pending = append(q.pending, code)
			}
			q.mu.Unlock()
			return
		}
		q.pending = append(q.pending, code)
		if !q.draining {
			q.draining = true
			go drainNativeFallback()
		}
		q.mu.Unlock()
		return
	}
	q.mu.Unlock()
	if win := appWindow; win != nil && !win.IsDestroyed() {
		if err := nativeWebCallEvent.Emit(win, payload); err == nil {
			return
		}
	}
	evalBridgeJS("window.__dsNativeCallDispatch && window.__dsNativeCallDispatch(" + jsLiteral(payload) + ")")
}

func bridgeStr(args []json.RawMessage, index int) string {
	if index < 0 || index >= len(args) {
		return ""
	}
	var s string
	if err := json.Unmarshal(args[index], &s); err != nil {
		return ""
	}
	return s
}

func bridgeBool(args []json.RawMessage, index int) bool {
	if index < 0 || index >= len(args) {
		return false
	}
	var v bool
	if err := json.Unmarshal(args[index], &v); err != nil {
		return false
	}
	return v
}

func bridgeFloat(args []json.RawMessage, index int) float64 {
	if index < 0 || index >= len(args) {
		return 0
	}
	var f float64
	if err := json.Unmarshal(args[index], &f); err != nil {
		return 0
	}
	return f
}

func nativeBridgeDispatch(method string, args []json.RawMessage) (any, error) {
	switch method {
	case "ping":
		return "pong", nil
	case "app.version":
		return "2.0.1", nil
	case "app.setEventMode":
		return setNativeEventMode(bridgeBool(args, 0)), nil
	case "accounts.list":
		return accounts.List(), nil
	case "accounts.addApi":
		return accounts.AddAPI(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2)), nil
	case "accounts.addDsh":
		return accounts.AddDsh(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3)), nil
	case "accounts.addDs":
		return accounts.AddDs(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), ""), nil
	case "accounts.addDsImported":
		return accounts.AddDsImported(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3)), nil
	case "accounts.updateDsToken":
		return accounts.UpdateDsToken(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3), bridgeStr(args, 4)), nil
	case "accounts.migrateLegacyApi":
		return accounts.MigrateLegacyApi(bridgeStr(args, 0)), nil
	case "accounts.rename":
		return accounts.Rename(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "accounts.remove":
		return accounts.Remove(bridgeStr(args, 0)), nil
	case "accounts.setModels":
		return accounts.SetModels(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "accounts.setEnabled":
		return accounts.SetEnabled(bridgeStr(args, 0), bridgeBool(args, 1)), nil
	case "accounts.setDefaultModel":
		return accounts.SetDefaultModel(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "accounts.refreshBalance":
		go accounts.RefreshBalanceAsync(bridgeStr(args, 0))
		return true, nil
	case "accounts.refreshDsProfile":
		go accounts.RefreshDsProfileAsync(bridgeStr(args, 0), bridgeBool(args, 1))
		return true, nil
	case "accounts.dsList":
		go accounts.DsList(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "accounts.dsDetail":
		go accounts.DsDetail(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "accounts.dsSearch":
		go accounts.DsSearch(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3))
		return true, nil
	case "accounts.dsUsage":
		go accounts.DsUsage(bridgeStr(args, 0), bridgeStr(args, 1))
		return true, nil
	case "accounts.dsAction":
		go accounts.DsAction(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3), bridgeBool(args, 4), bridgeStr(args, 5))
		return true, nil
	case "accounts.dsShare":
		go accounts.DsShare(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3))
		return true, nil
	case "accounts.dsFeedback":
		go accounts.DsFeedback(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3), bridgeStr(args, 4))
		return true, nil
	case "accounts.loginDs":
		go accounts.LoginDs(bridgeStr(args, 0))
		return true, nil
	case "dschat.start":
		go accounts.DsChatStart(bridgeStr(args, 6), bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeBool(args, 3), bridgeBool(args, 4), bridgeStr(args, 5))
		return true, nil
	case "dschat.regenerate":
		go accounts.DsChatRegenerate(bridgeStr(args, 6), bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3), bridgeBool(args, 4), bridgeBool(args, 5))
		return true, nil
	case "dschat.edit":
		go accounts.DsChatEdit(bridgeStr(args, 6), bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3), bridgeBool(args, 4), bridgeBool(args, 5))
		return true, nil
	case "dschat.upload":
		go accounts.DsChatUpload(bridgeStr(args, 4), bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2), bridgeStr(args, 3))
		return true, nil
	case "dschat.download":
		go accounts.DsChatDownload(bridgeStr(args, 0), bridgeStr(args, 1))
		return true, nil
	case "dschat.stop":
		go accounts.DsChatStop(bridgeStr(args, 0))
		return true, nil
	case "app.haptic":
		return runtimeBridge.AppHaptic(), nil
	case "app.logDump":
		return runtimeBridge.AppLogDump(), nil
	case "app.saveLog":
		return runtimeBridge.AppSaveLog(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "app.setLocale":
		return runtimeBridge.AppSetLocale(bridgeStr(args, 0)), nil
	case "app.setComposerNewlineAction":
		runtimeBridge.AppSetComposerNewlineAction(bridgeBool(args, 0), bridgeBool(args, 1))
		return true, nil
	case "app.setComposerInputActive":
		runtimeBridge.AppSetComposerInputActive(bridgeBool(args, 0))
		return true, nil
	case "app.updateImeCursorAnchor":
		runtimeBridge.AppUpdateImeCursorAnchor(bridgeFloat(args, 0), bridgeFloat(args, 1), bridgeFloat(args, 2), bridgeFloat(args, 3), int(bridgeFloat(args, 4)), int(bridgeFloat(args, 5)))
		return true, nil
	case "app.setKeyFloatActive":
		runtimeBridge.AppSetKeyFloatActive(bridgeBool(args, 0))
		return true, nil
	case "app.setKeyTestActive":
		runtimeBridge.AppSetKeyTestActive(bridgeBool(args, 0))
		return true, nil
	case "app.setKeyboardResize":
		return runtimeBridge.AppSetKeyboardResize(bridgeBool(args, 0)), nil
	case "app.keyboardResizeEnabled":
		return runtimeBridge.AppKeyboardResizeEnabled(), nil
	case "app.webviewDebugEnabled":
		return runtimeBridge.AppWebviewDebugEnabled(), nil
	case "app.setWebviewDebug":
		return runtimeBridge.AppSetWebviewDebug(bridgeBool(args, 0)), nil
	case "app.exitApp":
		go mygo.App.Quit()
		return true, nil
	case "app.requestPermission":
		runtimeBridge.AppRequestPermission(bridgeStr(args, 0))
		return true, nil
	case "app.permissionState":
		return runtimeBridge.AppPermissionState(bridgeStr(args, 0)), nil
	case "app.shareText":
		go runtimeBridge.AppShareText(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "app.downloadApk":
		return runtimeBridge.AppDownloadApk(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "app.installUpdate":
		go runtimeBridge.AppInstallUpdate()
		return true, nil
	case "app.canInstallApk":
		return runtimeBridge.CanInstallApk(), nil
	case "app.openInstallSettings":
		go runtimeBridge.OpenInstallSettings()
		return true, nil
	case "theme.applyTheme":
		return runtimeBridge.ThemeApply(bridgeStr(args, 0), bridgeBool(args, 1)), nil
	case "theme.isSystemDark":
		return runtimeBridge.ThemeIsSystemDark(), nil
	case "theme.setTextZoom":
		return runtimeBridge.ThemeSetTextZoom(int(numVal(bridgeStr(args, 0)))), nil
	case "power.begin":
		return runtimeBridge.PowerBegin(), nil
	case "power.end":
		return runtimeBridge.PowerEnd(), nil
	case "file.storageInfo":
		runtimeBridge.FileStorageInfo(bridgeStr(args, 0))
		return true, nil
	case "file.clearWebCache":
		runtimeBridge.FileClearWebCache(bridgeStr(args, 0))
		return true, nil
	case "file.clearTempCache":
		runtimeBridge.FileClearTempCache(bridgeStr(args, 0))
		return true, nil
	case "file.saveFile":
		go runtimeBridge.FileSaveFile(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "app.renderShareImage":
		return runtimeBridge.AppRenderShareImage(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "picker.capturePhoto":
		return runtimeBridge.PickerCapturePhoto(), nil
	case "picker.pickFiles":
		return runtimeBridge.PickerPickFiles(bridgeStr(args, 0), bridgeBool(args, 1)), nil
	case "picker.state":
		return runtimeBridge.PickerState(), nil
	case "picker.reset":
		runtimeBridge.PickerReset()
		return true, nil
	case "share.begin":
		return runtimeBridge.ShareBegin(), nil
	case "share.append":
		return runtimeBridge.ShareAppend(bridgeStr(args, 0)), nil
	case "share.end":
		return runtimeBridge.ShareEnd(bridgeStr(args, 0)), nil
	case "share.abort":
		runtimeBridge.ShareAbort()
		return true, nil
	case "file.saveImageToAlbum":
		return runtimeBridge.FileSaveImageToAlbum(bridgeStr(args, 0), bridgeStr(args, 1)), nil
	case "file.beginAlbum":
		return runtimeBridge.FileBeginAlbum(bridgeStr(args, 0)), nil
	case "file.appendAlbum":
		return runtimeBridge.FileAppendAlbum(bridgeStr(args, 0)), nil
	case "file.endAlbum":
		return runtimeBridge.FileEndAlbum(), nil
	case "file.abortAlbum":
		runtimeBridge.FileAbortAlbum()
		return true, nil
	case "file.openFile":
		go runtimeBridge.FileOpenFile(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "file.pickArchive":
		runtimeBridge.FilePickArchive()
		return true, nil
	case "file.archiveState":
		return runtimeBridge.FileArchiveState(), nil
	case "file.resetArchiveState":
		runtimeBridge.FileResetArchiveState()
		return true, nil
	case "file.releaseArchive":
		go runtimeBridge.FileReleaseArchive()
		return true, nil
	case "file.takeSharedFiles":
		return runtimeBridge.FileTakeSharedFiles(), nil
	case "file.releaseSharedFiles":
		go runtimeBridge.FileReleaseSharedFiles(bridgeStr(args, 0))
		return true, nil
	case "file.begin":
		return runtimeBridge.FileBegin(bridgeStr(args, 0)), nil
	case "file.append":
		return runtimeBridge.FileAppend(bridgeStr(args, 0)), nil
	case "file.end":
		runtimeBridge.FileEnd()
		return true, nil
	case "file.abort":
		runtimeBridge.FileAbort()
		return true, nil
	case "file.legacyWebState":
		return runtimeBridge.LegacyWebState(), nil
	case "file.legacyWebCleanup":
		go runtimeBridge.LegacyWebCleanup()
		return true, nil
	case "voice.hasPermission":
		return runtimeBridge.VoiceHasPermission(), nil
	case "voice.requestPermission":
		runtimeBridge.VoiceRequestPermission()
		return true, nil
	case "voice.start":
		return runtimeBridge.VoiceStart(), nil
	case "voice.stop":
		return runtimeBridge.VoiceStop(), nil
	case "voice.cancel":
		runtimeBridge.VoiceCancel()
		return true, nil
	case "voice.localAsrStatus":
		return localASR.Status(bridgeStr(args, 0)), nil
	case "voice.localAsrDownload":
		go localASR.Download(bridgeStr(args, 0))
		return true, nil
	case "voice.localAsrTranscribe":
		localASR.Transcribe(bridgeStr(args, 0), bridgeStr(args, 1), bridgeStr(args, 2))
		return true, nil
	case "voice.localAsrRelease":
		localASR.Release()
		return true, nil
	case "voice.localAsrClear":
		return localASR.Clear(), nil
	case "media.ping":
		return "ok", nil
	case "media.listRecentPhotos":
		return runtimeBridge.MediaListRecentPhotos(int(numVal(bridgeStr(args, 0)))), nil
	case "media.getRecentPhotos":
		return runtimeBridge.MediaListRecentPhotos(int(numVal(bridgeStr(args, 0)))), nil
	case "media.getPhotoPreview":
		return runtimeBridge.MediaPhotoPreview(bridgeStr(args, 0), int(numVal(bridgeStr(args, 1)))), nil
	case "media.getPhotoData":
		return runtimeBridge.MediaPhotoData(bridgeStr(args, 0)), nil
	case "auth.cached":
		return dshAuth.Cached(), nil
	case "auth.token":
		return dshAuth.Token(), nil
	case "auth.signIn":
		go dshAuth.SignInAsync(false)
		return true, nil
	case "auth.loginDsh":
		go dshAuth.SignInAsync(true)
		return true, nil
	case "auth.refresh":
		go dshAuth.RefreshAsync()
		return true, nil
	case "auth.signOut":
		dshAuth.SignOut()
		return true, nil
	default:
		return nil, nil
	}
}

func shouldLogBridgeCall(method string) bool {
	switch method {
	case "ping", "app.updateImeCursorAnchor", "app.setComposerInputActive",
		"app.setComposerNewlineAction", "app.setKeyFloatActive", "app.setKeyTestActive",
		"app.haptic", "theme.applyTheme", "media.getPhotoPreview", "media.getPhotoData",
		"voice.hasPermission", "app.permissionState", "app.webviewDebugEnabled":
		return false
	}
	return true
}

func serveNativeBridge(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	switch r.URL.Path {
	case "/bridge.js":
		w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
		_, _ = io.WriteString(w, bridgeScript)
	case "/dschat":
		q := r.URL.Query()
		enqueueDsChatEvent(dsChatEvent{
			event:     q.Get("e"),
			requestID: q.Get("r"),
			a:         q.Get("a"),
			b:         q.Get("b"),
		})
		w.WriteHeader(http.StatusNoContent)
	case "/call":
		var req bridgeRequest
		if r.Method == http.MethodGet {
			req.Method = r.URL.Query().Get("method")
			if raw := r.URL.Query().Get("args"); raw != "" {
				if err := json.Unmarshal([]byte(raw), &req.Args); err != nil {
					http.Error(w, err.Error(), http.StatusBadRequest)
					return
				}
			}
		} else if r.Method == http.MethodPost {
			if err := json.NewDecoder(io.LimitReader(r.Body, 32<<20)).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
		} else {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		started := time.Now()
		var result any
		var err error
		func() {
			defer func() {
				if r := recover(); r != nil {
					err = fmt.Errorf("bridge panic: %v", r)
					nativeLogf("bridge", "panic method=%s error=%v", req.Method, r)
				}
			}()
			nativeBridgeMu.Lock()
			result, err = nativeBridgeDispatch(req.Method, req.Args)
			nativeBridgeMu.Unlock()
		}()
		if shouldLogBridgeCall(req.Method) || err != nil {
			ms := time.Since(started).Milliseconds()
			if err != nil {
				nativeLogf("bridge", "fail method=%s ms=%d error=%v", req.Method, ms, err)
			} else {
				nativeLogf("bridge", "ok method=%s ms=%d", req.Method, ms)
			}
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if err != nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"result": result})
	default:
		if serveBridgeFile(w, r) {
			return
		}
		http.NotFound(w, r)
	}
}

type NativeBridge struct{}

func (NativeBridge) DsChatEvent(event, requestID, a, b string) bool {
	enqueueDsChatEvent(dsChatEvent{event: event, requestID: requestID, a: a, b: b})
	return true
}

type nativeOrderedState struct {
	mu    sync.Mutex
	epoch string
	seq   map[string]int
}

var nativeOrder = &nativeOrderedState{}

func runOrderedNative(epoch, kind string, seq int, fn func()) bool {
	nativeOrder.mu.Lock()
	defer nativeOrder.mu.Unlock()
	if epoch != nativeOrder.epoch {
		nativeOrder.epoch = epoch
		nativeOrder.seq = map[string]int{}
	}
	if seq <= nativeOrder.seq[kind] {
		return false
	}
	nativeOrder.seq[kind] = seq
	fn()
	return true
}

type imeAnchorPayload struct {
	x, y, top, bottom float64
	selStart, selEnd int
}

type imeAnchorDispatcher struct {
	mu      sync.Mutex
	epoch   string
	seq     int
	latest  *imeAnchorPayload
	running bool
}

var imeAnchor = &imeAnchorDispatcher{}

// 输入框光标锚点只保留最新一次：打字很快时合并中间帧，避免 Kotlin 调用堆积
func (NativeBridge) UpdateImeCursorAnchor(epoch string, seq int, x, y, top, bottom float64, selStart, selEnd int) bool {
	st := imeAnchor
	st.mu.Lock()
	defer st.mu.Unlock()
	if epoch != st.epoch {
		st.epoch = epoch
		st.seq = 0
		st.latest = nil
	}
	if seq <= st.seq {
		return false
	}
	st.seq = seq
	st.latest = &imeAnchorPayload{x: x, y: y, top: top, bottom: bottom, selStart: selStart, selEnd: selEnd}
	if !st.running {
		st.running = true
		go func() {
			for {
				st.mu.Lock()
				p := st.latest
				st.latest = nil
				if p == nil {
					st.running = false
					st.mu.Unlock()
					return
				}
				st.mu.Unlock()
				runtimeBridge.AppUpdateImeCursorAnchor(p.x, p.y, p.top, p.bottom, p.selStart, p.selEnd)
			}
		}()
	}
	return true
}

func (NativeBridge) SetComposerInputActive(epoch string, seq int, active bool) bool {
	return runOrderedNative(epoch, "composerInput", seq, func() {
		runtimeBridge.AppSetComposerInputActive(active)
	})
}

func (NativeBridge) SetComposerNewlineAction(epoch string, seq int, enabled, focused bool) bool {
	return runOrderedNative(epoch, "composerNewline", seq, func() {
		runtimeBridge.AppSetComposerNewlineAction(enabled, focused)
	})
}

func (NativeBridge) SetLocale(epoch string, seq int, locale string) bool {
	return runOrderedNative(epoch, "locale", seq, func() {
		runtimeBridge.AppSetLocale(locale)
	})
}

func (NativeBridge) SetKeyboardResize(epoch string, seq int, enabled bool) bool {
	return runOrderedNative(epoch, "keyboardResize", seq, func() {
		runtimeBridge.AppSetKeyboardResize(enabled)
	})
}

func (NativeBridge) SetKeyFloatActive(epoch string, seq int, active bool) bool {
	return runOrderedNative(epoch, "keyFloat", seq, func() {
		runtimeBridge.AppSetKeyFloatActive(active)
	})
}

func (NativeBridge) SetKeyTestActive(epoch string, seq int, active bool) bool {
	return runOrderedNative(epoch, "keyTest", seq, func() {
		runtimeBridge.AppSetKeyTestActive(active)
	})
}

func (NativeBridge) ApplyTheme(epoch string, seq int, background string, dark bool) bool {
	return runOrderedNative(epoch, "theme", seq, func() {
		runtimeBridge.ThemeApply(background, dark)
	})
}

func (NativeBridge) SetTextZoom(epoch string, seq int, percent int) bool {
	return runOrderedNative(epoch, "textZoom", seq, func() {
		runtimeBridge.ThemeSetTextZoom(percent)
	})
}

func (NativeBridge) Haptic() bool {
	return runtimeBridge.AppHaptic()
}

func (NativeBridge) ListRecentPhotos(limit int) string {
	return runtimeBridge.MediaListRecentPhotos(limit)
}

func (NativeBridge) PhotoPreview(id string, size int) string {
	return runtimeBridge.MediaPhotoPreview(id, size)
}

func (NativeBridge) PhotoData(id string) string {
	return runtimeBridge.MediaPhotoData(id)
}

func main() {
	mygo.Bind(NativeBridge{})
	go dsChatEventLoop()
	mygo.App.OnOpenFile(handleIncomingFile)
	_ = mygo.Protocol.HandleFunc("bridge", serveNativeBridge)
	setupNativePluginEvents()
	runtimeBridge.loadSettings()
	migrateLegacyNativeData()
	migrateLegacyAsrModels()
	nativeLogf("app", "DeepLink Go bridge starting version=2.0.1")
	mygo.App.WhenReady(func() {
		pageOpts := mygo.PageOptions{}
		if runtimeBridge.WebviewDebugEnabledValue() {
			pageOpts.DevTools = mygo.DevToolsEnabled
		}
		appWindow = mygo.NewWindow(mygo.WindowOptions{
			Title:           "DeepLink",
			Width:           1200,
			Height:          820,
			MinWidth:        400,
			MinHeight:       640,
			BackgroundColor: "light-dark(#ffffff, #151517)",
			StateKey:        "main",
			URL:             "/",
			Page:            pageOpts,
		})
		nativeLogf("window", "main window created")
		go installNativeBackHook()
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
