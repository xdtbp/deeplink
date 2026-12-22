package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/audiocapture"
	"github.com/egoist/mygo/plugins/permissionflow"
	"github.com/xdtbp/deeplink-mygo/dsnative"
)

type runtimeBridgeState struct {
	mu                       sync.Mutex
	locale                   string
	keyboardResize           bool
	webviewDebug             bool
	keyTestActive            bool
	keyFloatActive           bool
	composerActive           bool
	newlineEnabled           bool
	newlineFocused           bool
	pendingShare             []map[string]any
	importState              string
	saveFile                 *os.File
	saveFileName             string
	albumFile                *os.File
	albumName                string
	albumDir                 string
	shareFile                *os.File
	shareDir                 string
	updateDownloading        bool
	updateApk                string
	updateAwaitingPermission bool
	legacyDir                string
	keepAwakeRelease         func()
	voiceCancel              context.CancelFunc
	voiceDone                chan struct{}
	voiceBusy                bool
}

var runtimeBridge = &runtimeBridgeState{importState: `{"state":"idle"}`, keyboardResize: true}

var unsafeNameRe = regexp.MustCompile(`[\\/:*?"<>|]`)

func userDataDir() string {
	if dir, err := mygo.App.Path(mygo.PathUserData); err == nil && dir != "" {
		_ = os.MkdirAll(dir, 0o755)
		return dir
	}
	dir := filepath.Join(os.TempDir(), "deeplink-mygo")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func cacheDataDir() string {
	if dir, err := mygo.App.Path(mygo.PathCache); err == nil && dir != "" {
		_ = os.MkdirAll(dir, 0o755)
		return dir
	}
	return userDataDir()
}

func runtimeTempDir() string {
	dir := filepath.Join(userDataDir(), "tmp")
	_ = os.MkdirAll(dir, 0o755)
	return dir
}

func safeFileName(raw, fallback string) string {
	s := strings.TrimSpace(unsafeNameRe.ReplaceAllString(raw, "_"))
	if s == "" {
		s = fallback
	}
	return s
}

func walkSize(root string) int64 {
	var total int64
	_ = filepath.Walk(root, func(_ string, info os.FileInfo, err error) error {
		if err == nil && info != nil && !info.IsDir() {
			total += info.Size()
		}
		return nil
	})
	return total
}

func clearDirChildren(dir string) int64 {
	var freed int64
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0
	}
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		freed += walkSize(path)
		if entry.IsDir() {
			_ = os.RemoveAll(path)
		} else {
			_ = os.Remove(path)
		}
	}
	return freed
}

func emitJSCall(fn string, payload any) {
	emitNativeCall(fn, payload)
}

/* ---------- App ---------- */

func (s *runtimeBridgeState) AppLogDump() string {
	return nativeLogDump()
}

func (s *runtimeBridgeState) AppSaveLog(name, b64 string) bool {
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(b64))
	if err != nil {
		return false
	}
	safe := safeFileName(name, "deeplink.log")
	dir := filepath.Join(runtimeTempDir(), "logs")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	path := filepath.Join(dir, safe)
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		return false
	}
	go saveToDownloads(path, safe, "text/plain")
	return true
}

func saveToDownloads(path, name, mimeType string) {
	err := dsnative.Call(context.Background(), "saveDownload", map[string]any{
		"path": path,
		"name": name,
		"mime": mimeType,
	}, nil)
	if err != nil {
		_, _ = mygo.Dialog.SaveCopy(path, name)
	}
	_ = os.Remove(path)
}

type bridgeSettingsFile struct {
	Locale         string `json:"locale,omitempty"`
	WebviewDebug   bool   `json:"webviewDebug,omitempty"`
	KeyboardResize *bool  `json:"keyboardResize,omitempty"`
}

func runtimeSettingsPath() string {
	return filepath.Join(userDataDir(), "bridge_settings.json")
}

func (s *runtimeBridgeState) loadSettings() {
	raw, err := os.ReadFile(runtimeSettingsPath())
	if err != nil {
		return
	}
	var cfg bridgeSettingsFile
	if json.Unmarshal(raw, &cfg) != nil {
		return
	}
	s.mu.Lock()
	s.locale = cfg.Locale
	s.webviewDebug = cfg.WebviewDebug
	if cfg.KeyboardResize != nil {
		s.keyboardResize = *cfg.KeyboardResize
	}
	s.mu.Unlock()
}

func (s *runtimeBridgeState) saveSettingsLocked() {
	cfg := bridgeSettingsFile{
		Locale:         s.locale,
		WebviewDebug:   s.webviewDebug,
		KeyboardResize: &s.keyboardResize,
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return
	}
	_ = os.WriteFile(runtimeSettingsPath(), raw, 0o600)
}

func (s *runtimeBridgeState) WebviewDebugEnabledValue() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.webviewDebug
}

func (s *runtimeBridgeState) AppSetLocale(locale string) bool {
	s.mu.Lock()
	s.locale = locale
	s.saveSettingsLocked()
	s.mu.Unlock()
	go dsEngine.updateLocaleIfRunning()
	return true
}

func (s *runtimeBridgeState) AppSetKeyboardResize(enabled bool) bool {
	s.mu.Lock()
	s.keyboardResize = enabled
	s.saveSettingsLocked()
	s.mu.Unlock()
	return true
}

func (s *runtimeBridgeState) AppKeyboardResizeEnabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.keyboardResize
}

func (s *runtimeBridgeState) AppWebviewDebugEnabled() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.webviewDebug
}

func (s *runtimeBridgeState) AppSetWebviewDebug(enabled bool) bool {
	s.mu.Lock()
	s.webviewDebug = enabled
	s.saveSettingsLocked()
	s.mu.Unlock()
	go func() {
		_ = dsnative.Call(context.Background(), "setWebViewDebug", map[string]any{"enabled": enabled}, nil)
	}()
	return enabled
}

func (s *runtimeBridgeState) pushComposerState() {
	s.mu.Lock()
	payload := map[string]any{
		"inputActive":    s.composerActive,
		"newlineEnabled": s.newlineEnabled,
		"textFocused":    s.newlineFocused,
	}
	s.mu.Unlock()
	_ = dsnative.Call(context.Background(), "setComposerState", payload, nil)
}

func (s *runtimeBridgeState) AppSetComposerInputActive(active bool) {
	s.mu.Lock()
	s.composerActive = active
	s.mu.Unlock()
	s.pushComposerState()
}

func (s *runtimeBridgeState) AppSetComposerNewlineAction(enabled, focused bool) {
	s.mu.Lock()
	s.newlineEnabled = enabled
	s.newlineFocused = focused
	s.mu.Unlock()
	s.pushComposerState()
}

func (s *runtimeBridgeState) pushKeyMonitor() {
	s.mu.Lock()
	payload := map[string]any{
		"keyTest":  s.keyTestActive,
		"keyFloat": s.keyFloatActive,
	}
	s.mu.Unlock()
	_ = dsnative.Call(context.Background(), "setKeyMonitor", payload, nil)
}

func (s *runtimeBridgeState) AppSetKeyTestActive(active bool) {
	s.mu.Lock()
	s.keyTestActive = active
	s.mu.Unlock()
	s.pushKeyMonitor()
}

func (s *runtimeBridgeState) AppSetKeyFloatActive(active bool) {
	s.mu.Lock()
	s.keyFloatActive = active
	s.mu.Unlock()
	s.pushKeyMonitor()
}

func (s *runtimeBridgeState) AppUpdateImeCursorAnchor(x, y, top, bottom float64, selStart, selEnd int) {
	payload := map[string]any{
		"x": x, "y": y, "top": top, "bottom": bottom,
		"selectionStart": selStart, "selectionEnd": selEnd,
	}
	_ = dsnative.Call(context.Background(), "updateImeCursorAnchor", payload, nil)
}

func (s *runtimeBridgeState) AppHaptic() bool {
	mygo.Haptics.Light()
	return true
}

func (s *runtimeBridgeState) AppShareText(text, title, target string) bool {
	if err := dsnative.Call(context.Background(), "shareText", map[string]any{
		"text": text, "title": title, "target": target,
	}, nil); err == nil {
		return true
	}
	err := mygo.Share(mygo.ShareOptions{Text: text})
	return err == nil
}

func permName(name string) permissionflow.Permission {
	switch name {
	case "mic":
		return permissionflow.Microphone
	case "camera":
		return permissionflow.Camera
	case "media":
		return permissionflow.Photos
	}
	return ""
}

func (s *runtimeBridgeState) AppPermissionState(name string) string {
	p := permName(name)
	if p == "" {
		return "granted"
	}
	st, err := permissionflow.Check(p)
	if err != nil {
		return "granted"
	}
	if st == permissionflow.Granted {
		return "granted"
	}
	return "denied"
}

func (s *runtimeBridgeState) AppRequestPermission(name string) {
	p := permName(name)
	if p == "" {
		emitNativeCall("__dsPermission", name, true)
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		st, err := permissionflow.Request(ctx, p)
		granted := err == nil && st == permissionflow.Granted
		emitNativeCall("__dsPermission", name, granted)
	}()
}

func (s *runtimeBridgeState) AppDownloadApk(rawURL, name string) bool {
	if strings.TrimSpace(rawURL) == "" {
		return false
	}
	s.mu.Lock()
	if s.updateDownloading {
		s.mu.Unlock()
		return false
	}
	s.updateDownloading = true
	s.updateApk = ""
	s.updateAwaitingPermission = false
	s.mu.Unlock()
	safe := safeFileName(name, "deeplink-update.apk")
	if !strings.HasSuffix(strings.ToLower(safe), ".apk") {
		safe += ".apk"
	}
	go func() {
		emitNativeCall("__dsApkProgress", "downloading", 0, 0)
		fail := func() {
			s.mu.Lock()
			s.updateDownloading = false
			s.mu.Unlock()
			emitNativeCall("__dsApkProgress", "error", 0, 0)
		}
		client := &http.Client{Timeout: 10 * time.Minute}
		req, err := http.NewRequest("GET", rawURL, nil)
		if err != nil {
			fail()
			return
		}
		req.Header.Set("Accept", "application/octet-stream")
		req.Header.Set("User-Agent", "Deeplink-Updater")
		resp, err := client.Do(req)
		if err != nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
			if resp != nil {
				_ = resp.Body.Close()
			}
			fail()
			return
		}
		defer resp.Body.Close()
		dir := filepath.Join(userDataDir(), "update")
		_ = os.MkdirAll(dir, 0o755)
		target := filepath.Join(dir, safe)
		out, err := os.Create(target)
		if err != nil {
			fail()
			return
		}
		total := resp.ContentLength
		buf := make([]byte, 64*1024)
		var done int64
		lastPercent := int64(-1)
		for {
			n, readErr := resp.Body.Read(buf)
			if n > 0 {
				if _, werr := out.Write(buf[:n]); werr != nil {
					_ = out.Close()
					_ = os.Remove(target)
					fail()
					return
				}
				done += int64(n)
				percent := int64(-1)
				if total > 0 {
					percent = done * 100 / total
				}
				if percent != lastPercent {
					lastPercent = percent
					emitNativeCall("__dsApkProgress", "downloading", done, total)
				}
			}
			if readErr != nil {
				break
			}
		}
		_ = out.Close()
		if done <= 0 {
			_ = os.Remove(target)
			fail()
			return
		}
		s.mu.Lock()
		s.updateApk = target
		s.updateDownloading = false
		s.mu.Unlock()
		emitNativeCall("__dsApkProgress", "ready", done, done)
		s.installUpdateApk()
	}()
	return true
}

func (s *runtimeBridgeState) CanInstallApk() bool {
	var r struct {
		Allowed bool `json:"allowed"`
	}
	if err := dsnative.Call(context.Background(), "canInstallApk", map[string]any{}, &r); err != nil {
		return false
	}
	return r.Allowed
}

func (s *runtimeBridgeState) OpenInstallSettings() bool {
	if err := dsnative.Call(context.Background(), "openInstallSettings", map[string]any{}, nil); err != nil {
		return false
	}
	return true
}

func (s *runtimeBridgeState) installUpdateApk() bool {
	s.mu.Lock()
	apk := s.updateApk
	s.mu.Unlock()
	if apk == "" {
		return false
	}
	if st, err := os.Stat(apk); err != nil || st.IsDir() || st.Size() <= 0 {
		nativeLogf("update", "install apk missing path=%s err=%v", apk, err)
		s.mu.Lock()
		s.updateAwaitingPermission = false
		s.mu.Unlock()
		emitNativeCall("__dsApkProgress", "error", 0, 0)
		return false
	}
	if !s.CanInstallApk() {
		s.mu.Lock()
		s.updateAwaitingPermission = true
		s.mu.Unlock()
		emitNativeCall("__dsApkProgress", "permission", 0, 0)
		return false
	}
	s.mu.Lock()
	s.updateAwaitingPermission = false
	s.mu.Unlock()
	if err := dsnative.Call(context.Background(), "installApk", map[string]any{"path": apk}, nil); err != nil {
		nativeLogf("update", "installApk failed path=%s err=%v", apk, err)
		if strings.Contains(strings.ToLower(err.Error()), "permission") {
			s.mu.Lock()
			s.updateAwaitingPermission = true
			s.mu.Unlock()
			emitNativeCall("__dsApkProgress", "permission", 0, 0)
		} else {
			emitNativeCall("__dsApkProgress", "error", 0, 0)
		}
		return false
	}
	emitNativeCall("__dsApkProgress", "install", 0, 0)
	return true
}

func (s *runtimeBridgeState) handleUpdateResume() {
	s.mu.Lock()
	awaiting := s.updateAwaitingPermission
	apk := s.updateApk
	s.mu.Unlock()
	if !awaiting || apk == "" {
		return
	}
	if !s.CanInstallApk() {
		return
	}
	s.mu.Lock()
	s.updateAwaitingPermission = false
	s.mu.Unlock()
	s.installUpdateApk()
}

func (s *runtimeBridgeState) AppInstallUpdate() bool {
	return s.installUpdateApk()
}

/* ---------- Theme & Power ---------- */

func (s *runtimeBridgeState) ThemeApply(background string, dark bool) bool {
	if dark {
		mygo.SystemBars.SetStyle(mygo.BarStyleLight)
	} else {
		mygo.SystemBars.SetStyle(mygo.BarStyleDark)
	}
	if appWindow != nil && strings.HasPrefix(background, "#") {
		_ = appWindow.SetBackgroundColor(background)
	}
	return true
}

func (s *runtimeBridgeState) ThemeIsSystemDark() bool {
	var out struct {
		Dark bool `json:"dark"`
	}
	if err := dsnative.Call(context.Background(), "isSystemDark", map[string]any{}, &out); err != nil {
		return false
	}
	return out.Dark
}

func (s *runtimeBridgeState) ThemeSetTextZoom(percent int) bool {
	if appWindow == nil || appWindow.Page() == nil || percent < 50 || percent > 300 {
		return false
	}
	appWindow.Page().SetZoomFactor(float64(percent) / 100.0)
	return true
}

func (s *runtimeBridgeState) PowerBegin() bool {
	if err := dsnative.Call(context.Background(), "wakeBegin", map[string]any{}, nil); err == nil {
		return true
	}
	s.mu.Lock()
	if s.keepAwakeRelease == nil {
		rel := mygo.Power.KeepAwake("streaming", false)
		s.keepAwakeRelease = rel
	}
	s.mu.Unlock()
	return true
}

func (s *runtimeBridgeState) PowerEnd() bool {
	_ = dsnative.Call(context.Background(), "wakeEnd", map[string]any{}, nil)
	s.mu.Lock()
	rel := s.keepAwakeRelease
	s.keepAwakeRelease = nil
	s.mu.Unlock()
	if rel != nil {
		rel()
	}
	return true
}

/* ---------- File & Storage ---------- */

func (s *runtimeBridgeState) FileStorageInfo(requestID string) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				emitJSCall("__dsStorageInfo", map[string]any{"requestId": requestID, "ok": false, "error": "统计失败"})
			}
		}()
		dataDir := userDataDir()
		cacheDir := cacheDataDir()
		userBytes := walkSize(dataDir)
		cacheBytes := walkSize(cacheDir)
		tempBytes := walkSize(filepath.Join(dataDir, "tmp"))
		asrBytes := walkSize(filepath.Join(dataDir, "asr"))
		emitJSCall("__dsStorageInfo", map[string]any{
			"requestId": requestID,
			"ok":        true,
			"total":     userBytes + cacheBytes,
			"webview":   cacheBytes,
			"cache":     cacheBytes,
			"tempCache": tempBytes,
			"asr":       asrBytes,
		})
	}()
}

func (s *runtimeBridgeState) FileClearWebCache(requestID string) {
	go func() {
		dir := cacheDataDir()
		before := walkSize(dir)
		var freed int64
		for attempt := 0; attempt < 4; attempt++ {
			freed += clearDirChildren(dir)
			time.Sleep(120 * time.Millisecond)
			if walkSize(dir) == 0 && freed > 0 {
				break
			}
		}
		after := walkSize(dir)
		if before > 0 && freed > before {
			freed = before - after
			if freed < 0 {
				freed = 0
			}
		}
		emitJSCall("__dsWebCacheCleared", map[string]any{
			"requestId": requestID,
			"ok":        true,
			"freed":     freed,
			"cache":     after,
		})
	}()
}

func (s *runtimeBridgeState) FileClearTempCache(requestID string) {
	go func() {
		dir := runtimeTempDir()
		freed := clearDirChildren(dir)
		after := walkSize(dir)
		if freed > after {
			freed -= after
		}
		emitJSCall("__dsTempCacheCleared", map[string]any{
			"requestId": requestID,
			"ok":        true,
			"freed":     freed,
			"tempCache": after,
		})
	}()
}

func decodeToTempFile(b64, name string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(b64))
	if err != nil {
		return "", err
	}
	dir := filepath.Join(runtimeTempDir(), "files", fmt.Sprintf("%d", time.Now().UnixNano()))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	target := filepath.Join(dir, safeFileName(name, "file"))
	if err := os.WriteFile(target, raw, 0o644); err != nil {
		return "", err
	}
	return target, nil
}

func (s *runtimeBridgeState) FileSaveFile(b64, name, mimeType string) {
	go func() {
		safe := safeFileName(name, "file")
		path, err := decodeToTempFile(b64, safe)
		if err != nil {
			return
		}
		_, _ = mygo.Dialog.SaveCopy(path, safe)
		_ = os.RemoveAll(filepath.Dir(path))
	}()
}

func (s *runtimeBridgeState) saveTempImageToAlbum(path, name, dir string) {
	go func() {
		mimeType := mimeForName(name)
		if mimeType == "application/octet-stream" {
			mimeType = "image/png"
		}
		err := dsnative.Call(context.Background(), "saveImageToAlbum", map[string]any{
			"path": path,
			"name": name,
			"mime": mimeType,
		}, nil)
		if err != nil {
			nativeLogf("file", "saveImageToAlbum plugin unavailable: %v", err)
			_, _ = mygo.Dialog.SaveCopy(path, name)
		}
		if dir != "" {
			_ = os.RemoveAll(dir)
		} else {
			_ = os.Remove(path)
		}
	}()
}

func (s *runtimeBridgeState) FileSaveImageToAlbum(b64, name string) bool {
	safe := safeFileName(name, "image.png")
	tempPath, err := decodeToTempFile(b64, safe)
	if err != nil {
		return false
	}
	s.saveTempImageToAlbum(tempPath, safe, filepath.Dir(tempPath))
	return true
}

func (s *runtimeBridgeState) FileBeginAlbum(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.albumFile != nil {
		_ = s.albumFile.Close()
		s.albumFile = nil
	}
	if s.albumDir != "" {
		_ = os.RemoveAll(s.albumDir)
		s.albumDir = ""
	}
	safe := safeFileName(name, "image.png")
	dir := filepath.Join(runtimeTempDir(), "album", fmt.Sprintf("%d", time.Now().UnixNano()))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	f, err := os.Create(filepath.Join(dir, safe))
	if err != nil {
		_ = os.RemoveAll(dir)
		return false
	}
	s.albumFile = f
	s.albumName = safe
	s.albumDir = dir
	return true
}

func (s *runtimeBridgeState) FileAppendAlbum(b64 string) bool {
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(b64))
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.albumFile == nil {
		return false
	}
	_, err = s.albumFile.Write(raw)
	return err == nil
}

func (s *runtimeBridgeState) FileEndAlbum() bool {
	s.mu.Lock()
	f := s.albumFile
	name := s.albumName
	dir := s.albumDir
	s.albumFile = nil
	s.albumName = ""
	s.albumDir = ""
	s.mu.Unlock()
	if f == nil {
		return false
	}
	path := f.Name()
	_ = f.Close()
	s.saveTempImageToAlbum(path, name, dir)
	return true
}

func (s *runtimeBridgeState) FileAbortAlbum() {
	s.mu.Lock()
	f := s.albumFile
	dir := s.albumDir
	s.albumFile = nil
	s.albumName = ""
	s.albumDir = ""
	s.mu.Unlock()
	if f != nil {
		_ = f.Close()
	}
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (s *runtimeBridgeState) PickerCapturePhoto() bool {
	err := dsnative.Call(context.Background(), "capturePhoto", map[string]any{}, nil)
	if err != nil {
		nativeLogf("picker", "capturePhoto failed: %v", err)
		return false
	}
	return true
}

func (s *runtimeBridgeState) PickerPickFiles(accepts string, multiple bool) bool {
	err := dsnative.Call(context.Background(), "pickFiles", map[string]any{
		"accepts":  accepts,
		"multiple": multiple,
	}, nil)
	if err != nil {
		nativeLogf("picker", "pickFiles failed: %v", err)
		return false
	}
	return true
}

func (s *runtimeBridgeState) PickerState() string {
	var out struct {
		State string           `json:"state"`
		Error string           `json:"error"`
		Files []map[string]any `json:"files"`
	}
	if err := dsnative.Call(context.Background(), "pickerState", map[string]any{}, &out); err != nil {
		raw, _ := json.Marshal(map[string]any{"state": "error", "error": err.Error()})
		return string(raw)
	}
	if out.State == "" {
		out.State = "idle"
	}
	raw, _ := json.Marshal(map[string]any{
		"state": out.State,
		"error": out.Error,
		"files": out.Files,
	})
	return string(raw)
}

func (s *runtimeBridgeState) PickerReset() {
	_ = dsnative.Call(context.Background(), "pickerReset", map[string]any{}, nil)
}

func (s *runtimeBridgeState) AppRenderShareImage(payload, requestID string) bool {
	err := dsnative.Call(context.Background(), "renderShareImage", map[string]any{
		"payload":   payload,
		"requestId": requestID,
	}, nil)
	if err != nil {
		nativeLogf("share", "renderShareImage failed: %v", err)
		return false
	}
	return true
}

func (s *runtimeBridgeState) ShareBegin() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shareFile != nil {
		_ = s.shareFile.Close()
		s.shareFile = nil
	}
	if s.shareDir != "" {
		_ = os.RemoveAll(s.shareDir)
		s.shareDir = ""
	}
	dir := filepath.Join(runtimeTempDir(), "share", fmt.Sprintf("%d", time.Now().UnixNano()))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	f, err := os.Create(filepath.Join(dir, "payload.json"))
	if err != nil {
		_ = os.RemoveAll(dir)
		return false
	}
	s.shareFile = f
	s.shareDir = dir
	return true
}

func (s *runtimeBridgeState) ShareAppend(b64 string) bool {
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(b64))
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.shareFile == nil {
		return false
	}
	_, err = s.shareFile.Write(raw)
	return err == nil
}

func (s *runtimeBridgeState) ShareEnd(requestID string) bool {
	s.mu.Lock()
	f := s.shareFile
	dir := s.shareDir
	s.shareFile = nil
	s.shareDir = ""
	s.mu.Unlock()
	if f == nil {
		return false
	}
	path := f.Name()
	_ = f.Close()
	go func() {
		err := dsnative.Call(context.Background(), "renderShareImage", map[string]any{
			"payloadPath": path,
			"requestId":   requestID,
		}, nil)
		if err != nil {
			nativeLogf("share", "renderShareImage failed: %v", err)
		}
		_ = os.RemoveAll(dir)
	}()
	return true
}

func (s *runtimeBridgeState) ShareAbort() {
	s.mu.Lock()
	f := s.shareFile
	dir := s.shareDir
	s.shareFile = nil
	s.shareDir = ""
	s.mu.Unlock()
	if f != nil {
		_ = f.Close()
	}
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
}

func (s *runtimeBridgeState) FileOpenFile(b64, name, mimeType string) {
	go func() {
		safe := safeFileName(name, "file")
		path, err := decodeToTempFile(b64, safe)
		if err != nil {
			return
		}
		if err := dsnative.Call(context.Background(), "openFile", map[string]any{
			"path": path,
			"mime": mimeType,
		}, nil); err != nil {
			_ = mygo.Shell.OpenPath(path)
		}
	}()
}

func (s *runtimeBridgeState) FilePickArchive() {
	go func() {
		s.setImportState(map[string]any{"state": "copying"})
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Title:   "选择历史归档",
			Filters: []mygo.FileFilter{{Name: "ZIP", Extensions: []string{"zip"}}},
		})
		if err != nil {
			s.setImportState(map[string]any{"state": "error", "message": "读取文件失败"})
			return
		}
		if len(paths) == 0 {
			s.setImportState(map[string]any{"state": "cancelled"})
			return
		}
		src := paths[0]
		target := filepath.Join(userDataDir(), "import.zip")
		if err := copyFile(src, target); err != nil {
			s.setImportState(map[string]any{"state": "error", "message": "读取文件失败"})
			return
		}
		s.setImportState(map[string]any{"state": "ready", "name": filepath.Base(src)})
	}()
}

func copyFile(src, target string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(target)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(target)
		return err
	}
	return out.Close()
}

func (s *runtimeBridgeState) setImportState(v map[string]any) {
	raw, _ := json.Marshal(v)
	s.mu.Lock()
	s.importState = string(raw)
	s.mu.Unlock()
}

func (s *runtimeBridgeState) FileArchiveState() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.importState
}

func (s *runtimeBridgeState) FileResetArchiveState() {
	s.setImportState(map[string]any{"state": "idle"})
}

func (s *runtimeBridgeState) FileReleaseArchive() {
	s.setImportState(map[string]any{"state": "idle"})
	_ = os.Remove(filepath.Join(userDataDir(), "import.zip"))
}

func (s *runtimeBridgeState) FileBegin(name string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.saveFile != nil {
		_ = s.saveFile.Close()
		s.saveFile = nil
	}
	safe := safeFileName(name, "deepseek_data.zip")
	dir := filepath.Join(runtimeTempDir(), "export")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return false
	}
	f, err := os.Create(filepath.Join(dir, safe))
	if err != nil {
		return false
	}
	s.saveFile = f
	s.saveFileName = safe
	return true
}

func (s *runtimeBridgeState) FileAppend(b64 string) bool {
	raw, err := base64.StdEncoding.DecodeString(stripBase64Space(b64))
	if err != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.saveFile == nil {
		return false
	}
	_, err = s.saveFile.Write(raw)
	return err == nil
}

func (s *runtimeBridgeState) FileEnd() {
	s.mu.Lock()
	f := s.saveFile
	name := s.saveFileName
	s.saveFile = nil
	s.saveFileName = ""
	s.mu.Unlock()
	if f == nil {
		return
	}
	path := f.Name()
	_ = f.Close()
	go saveToDownloads(path, name, "application/zip")
}

func (s *runtimeBridgeState) FileAbort() {
	s.mu.Lock()
	f := s.saveFile
	s.saveFile = nil
	s.saveFileName = ""
	s.mu.Unlock()
	if f != nil {
		path := f.Name()
		_ = f.Close()
		_ = os.Remove(path)
	}
}

/* ---------- 系统分享接收 ---------- */

func mimeForName(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if ext != "" {
		if m := mime.TypeByExtension(ext); m != "" {
			return strings.Split(m, ";")[0]
		}
	}
	return "application/octet-stream"
}

func handleIncomingFile(path string) {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return
	}
	batch := fmt.Sprintf("%d-%s", time.Now().UnixMilli(), randomURLToken(4))
	dir := filepath.Join(userDataDir(), "shared", batch)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	name := filepath.Base(path)
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(name), "."))
	stored := "0"
	if ext != "" && len(ext) <= 10 {
		stored = "0." + ext
	}
	target := filepath.Join(dir, stored)
	if err := copyFile(path, target); err != nil {
		_ = os.RemoveAll(dir)
		return
	}
	item := map[string]any{
		"url":   "https://bridge.localhost/shared/" + batch + "/" + stored,
		"name":  name,
		"mime":  mimeForName(name),
		"size":  info.Size(),
		"batch": batch,
	}
	runtimeBridge.mu.Lock()
	runtimeBridge.pendingShare = append(runtimeBridge.pendingShare, item)
	runtimeBridge.mu.Unlock()
	emitNativeCall("__dsSharedFiles")
}

func (s *runtimeBridgeState) FileTakeSharedFiles() string {
	s.mu.Lock()
	items := s.pendingShare
	s.pendingShare = nil
	s.mu.Unlock()
	if items == nil {
		items = []map[string]any{}
	}
	raw, _ := json.Marshal(items)
	return string(raw)
}

func (s *runtimeBridgeState) FileReleaseSharedFiles(batchesJSON string) {
	var batches []string
	if err := json.Unmarshal([]byte(batchesJSON), &batches); err != nil {
		return
	}
	go func() {
		root := filepath.Join(userDataDir(), "shared")
		for _, id := range batches {
			if id == "" || strings.ContainsAny(id, `/\..`) {
				continue
			}
			_ = os.RemoveAll(filepath.Join(root, id))
		}
	}()
}

/* ---------- 本地协议资源 ---------- */

func serveLocalFile(w http.ResponseWriter, r *http.Request, root, rel string) {
	clean := filepath.Clean("/" + rel)
	full := filepath.Join(root, filepath.FromSlash(clean))
	rootClean := filepath.Clean(root)
	if full != rootClean && !strings.HasPrefix(full, rootClean+string(filepath.Separator)) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(full)
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Content-Type", mimeForName(full))
	f, err := os.Open(full)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	http.ServeContent(w, r, filepath.Base(full), info.ModTime(), f)
}

func (s *runtimeBridgeState) LegacyWebState() string {
	var out struct {
		State    string `json:"state"`
		Error    string `json:"error"`
		Dir      string `json:"dir"`
		Cleaned  bool   `json:"cleaned"`
		Progress int    `json:"progress"`
	}
	if err := dsnative.Call(context.Background(), "legacyWebState", map[string]any{}, &out); err != nil {
		raw, _ := json.Marshal(map[string]any{"state": "none", "error": ""})
		return string(raw)
	}
	if out.Dir != "" {
		s.mu.Lock()
		s.legacyDir = out.Dir
		s.mu.Unlock()
	}
	if out.State == "" {
		out.State = "none"
	}
	raw, _ := json.Marshal(map[string]any{"state": out.State, "error": out.Error, "cleaned": out.Cleaned, "progress": out.Progress})
	return string(raw)
}

func (s *runtimeBridgeState) LegacyWebCleanup() {
	_ = dsnative.Call(context.Background(), "legacyWebCleanup", map[string]any{}, nil)
}

func serveBridgeFile(w http.ResponseWriter, r *http.Request) bool {
	p := r.URL.Path
	if strings.HasPrefix(p, "/legacy-migration/") {
		runtimeBridge.mu.Lock()
		root := runtimeBridge.legacyDir
		runtimeBridge.mu.Unlock()
		if root == "" {
			root = filepath.Join(filepath.Dir(userDataDir()), "legacy_migration")
		}
		serveLocalFile(w, r, root, strings.TrimPrefix(p, "/legacy-migration/"))
		return true
	}
	switch {
	case p == "/import.zip":
		serveLocalFile(w, r, userDataDir(), "import.zip")
		return true
	case strings.HasPrefix(p, "/shared/"):
		serveLocalFile(w, r, filepath.Join(userDataDir(), "shared"), strings.TrimPrefix(p, "/shared/"))
		return true
	case strings.HasPrefix(p, "/native-shared/"):
		serveLocalFile(w, r, filepath.Join(filepath.Dir(userDataDir()), "shared_files"), strings.TrimPrefix(p, "/native-shared/"))
		return true
	case strings.HasPrefix(p, "/share-preview/"):
		serveLocalFile(w, r, filepath.Join(filepath.Dir(userDataDir()), "share-preview"), strings.TrimPrefix(p, "/share-preview/"))
		return true
	case p == "/voice.wav":
		serveLocalFile(w, r, userDataDir(), "voice.wav")
		return true
	}
	return false
}

/* ---------- 录音 ---------- */

func (s *runtimeBridgeState) VoiceHasPermission() bool {
	st, err := permissionflow.Check(permissionflow.Microphone)
	return err == nil && st == permissionflow.Granted
}

func (s *runtimeBridgeState) VoiceRequestPermission() {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
		defer cancel()
		_, _ = permissionflow.Request(ctx, permissionflow.Microphone)
	}()
}

func (s *runtimeBridgeState) VoiceStart() string {
	if !s.VoiceHasPermission() {
		return `{"ok":false,"reason":"permission"}`
	}
	s.mu.Lock()
	if s.voiceBusy {
		s.mu.Unlock()
		return `{"ok":false,"reason":"busy"}`
	}
	s.voiceBusy = true
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	s.voiceCancel = cancel
	s.voiceDone = done
	s.mu.Unlock()
	nativeLogf("voice", "recording start")

	target := filepath.Join(userDataDir(), "voice.wav")
	_ = os.Remove(target)
	limit := time.AfterFunc(120*time.Second, func() {
		emitNativeCall("__dsVoiceLimit")
		cancel()
	})
	go func() {
		defer close(done)
		defer limit.Stop()
		_, _ = audiocapture.RecordToWAV(ctx, target, audiocapture.Options{
			Format:   audiocapture.PresetSpeech,
			HighPass: true,
		})
	}()
	return `{"ok":true}`
}

func (s *runtimeBridgeState) VoiceStop() string {
	s.mu.Lock()
	cancel := s.voiceCancel
	done := s.voiceDone
	if !s.voiceBusy || cancel == nil {
		s.mu.Unlock()
		return `{"ok":false,"reason":"empty"}`
	}
	s.voiceCancel = nil
	s.voiceDone = nil
	s.voiceBusy = false
	s.mu.Unlock()
	cancel()
	if done != nil {
		select {
		case <-done:
		case <-time.After(2500 * time.Millisecond):
		}
	}
	target := filepath.Join(userDataDir(), "voice.wav")
	info, err := os.Stat(target)
	if err != nil || info.Size() <= 44 {
		nativeLogf("voice", "recording stop empty")
		return `{"ok":false,"reason":"empty"}`
	}
	nativeLogf("voice", "recording stop size=%d", info.Size())
	return fmt.Sprintf(`{"ok":true,"url":"https://bridge.localhost/voice.wav?v=%d","size":%d}`, time.Now().UnixMilli(), info.Size())
}

func (s *runtimeBridgeState) VoiceCancel() {
	s.mu.Lock()
	cancel := s.voiceCancel
	done := s.voiceDone
	s.voiceCancel = nil
	s.voiceDone = nil
	s.voiceBusy = false
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
		}
	}
	_ = os.Remove(filepath.Join(userDataDir(), "voice.wav"))
}

/* ---------- 相册 ---------- */

type dsPhoto struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Mime string `json:"mime"`
	Size int64  `json:"size"`
}

func (s *runtimeBridgeState) MediaListRecentPhotos(limit int) string {
	if limit <= 0 {
		limit = 12
	}
	var out struct {
		Photos []dsPhoto `json:"photos"`
	}
	if err := dsnative.Call(context.Background(), "listPhotos", map[string]any{"limit": limit}, &out); err != nil {
		return "[]"
	}
	items := make([]map[string]any, 0, len(out.Photos))
	for _, p := range out.Photos {
		items = append(items, map[string]any{"id": p.ID, "name": p.Name, "mime": p.Mime, "size": p.Size})
	}
	raw, _ := json.Marshal(items)
	return string(raw)
}

func (s *runtimeBridgeState) MediaPhotoPreview(id string, size int) string {
	if size <= 0 {
		size = 512
	}
	var out struct {
		DataURI string `json:"dataUri"`
	}
	if err := dsnative.Call(context.Background(), "photoPreview", map[string]any{"id": id, "size": size}, &out); err != nil {
		return ""
	}
	return out.DataURI
}

func (s *runtimeBridgeState) MediaPhotoData(id string) string {
	var out struct {
		DataURI string `json:"dataUri"`
	}
	if err := dsnative.Call(context.Background(), "photoData", map[string]any{"id": id}, &out); err != nil {
		return ""
	}
	return out.DataURI
}

/* ---------- JSON 字符串返回辅助 ---------- */

func installNativeBackHook() {
	for attempt := 0; attempt < 20; attempt++ {
		if err := dsnative.Call(context.Background(), "installBack", map[string]any{}, nil); err == nil {
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
}

func setupNativePluginEvents() {
	native := mygo.Native("dsnative")
	native.On("back", func(_ []byte) {
		nativeLogf("key", "back key")
		go handleNativeBack()
	})
	native.On("systemDark", func(data []byte) {
		var dark bool
		if json.Unmarshal(data, &dark) == nil {
			nativeLogf("theme", "system dark changed=%t", dark)
			emitNativeCall("__dsSystemDarkChange", dark)
		}
	})
	native.On("imeHeight", func(data []byte) {
		var css int
		if json.Unmarshal(data, &css) == nil {
			nativeLogf("ime", "ime height cssPx=%d", css)
			emitNativeCall("__dsIme", css)
		}
	})
	native.On("modifiers", func(data []byte) {
		var mask int
		if err := json.Unmarshal(data, &mask); err != nil {
			var payload struct {
				Mask int `json:"mask"`
			}
			if json.Unmarshal(data, &payload) == nil {
				mask = payload.Mask
			}
		}
		emitNativeCall("__dsSetNativeModifiers", mask)
	})
	native.On("nativeKey", func(data []byte) {
		if len(strings.TrimSpace(string(data))) == 0 {
			return
		}
		var value any
		if json.Unmarshal(data, &value) == nil {
			emitNativeCall("__dsNativeKeyInput", value)
		}
	})
	native.On("hardwareEnter", func(data []byte) {
		var payload struct {
			Ctrl  bool `json:"ctrl"`
			Shift bool `json:"shift"`
			Alt   bool `json:"alt"`
		}
		_ = json.Unmarshal(data, &payload)
		nativeLogf("key", "hardware enter ctrl=%t shift=%t alt=%t", payload.Ctrl, payload.Shift, payload.Alt)
		emitNativeCall("__dsHandleHardwareEnter", payload.Ctrl, payload.Shift, payload.Alt)
	})
	native.On("insertNewline", func(_ []byte) {
		nativeLogf("key", "insert newline")
		emitNativeCall("__dsInsertComposerNewline")
	})
	native.On("updateResume", func(_ []byte) {
		go runtimeBridge.handleUpdateResume()
	})
}

func handleNativeBack() {
	if closeActiveDsLogin() {
		nativeLogf("key", "back closes ds login")
		return
	}
	win := appWindow
	if win == nil || win.IsDestroyed() {
		return
	}
	page := win.Page()
	if page == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	val, err := page.EvalContext(ctx, "(function(){try{return window.__dsHandleBack?window.__dsHandleBack():false}catch(e){return false}})()")
	if err != nil {
		return
	}
	if handled, _ := val.(bool); handled {
		nativeLogf("key", "back handled by page")
		return
	}
	nativeLogf("key", "back unhandled, moving task to back")
	if err := dsnative.Call(context.Background(), "moveToBack", map[string]any{}, nil); err != nil {
		nativeLogf("key", "moveToBack failed: %v", err)
	}
}
