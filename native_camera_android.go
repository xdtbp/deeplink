//go:build android

package main

import (
	"context"
	"encoding/json"
	"math"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"

	"github.com/xdtbp/deeplink-mygo/dsnative"
)

type nativeCameraEvent struct {
	ID         int64   `json:"id"`
	Event      string  `json:"event"`
	Front      bool    `json:"front"`
	HasFlash   bool    `json:"hasFlash"`
	CanSwitch  bool    `json:"canSwitch"`
	Flash      bool    `json:"flash"`
	MinZoom    float64 `json:"minZoom"`
	MaxZoom    float64 `json:"maxZoom"`
	Zoom       float64 `json:"zoom"`
	Gesture    bool    `json:"gesture"`
	Code       string  `json:"code"`
	Message    string  `json:"message"`
	Permission bool    `json:"permission"`
	Name       string  `json:"name"`
	Size       int64   `json:"size"`
}

type nativeCameraCmd struct {
	method string
	args   map[string]any
}

type nativeCameraSession struct {
	win  *mygo.Window
	view *mygo.PluginView
	id   int64

	zoom          *ui.Signal[float32]
	flash         *ui.Signal[bool]
	front         *ui.Signal[bool]
	ready         *ui.Signal[bool]
	busy          *ui.Signal[bool]
	minZoom       *ui.Signal[float32]
	maxZoom       *ui.Signal[float32]
	hasFlash      *ui.Signal[bool]
	canSwitch     *ui.Signal[bool]
	attached      *ui.Signal[bool]
	readoutHidden *ui.Signal[bool]

	readoutSeq    atomic.Int64
	previewRectMu sync.Mutex
	previewRect   ui.Rect
	hasRect       bool
	hasLastFrame  bool

	cmdCh     chan nativeCameraCmd
	done      chan struct{}
	closeOnce sync.Once
	closing   atomic.Bool
	exiting   atomic.Bool
	slid      atomic.Bool
}

var (
	nativeCameraMu      sync.Mutex
	activeNativeCamera  *nativeCameraSession
	nativeCameraOpening atomic.Bool
	nativeCameraEvents  bool
)

var (
	ncIconClose    = cameraSVG("M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z")
	ncIconFlashOn  = cameraSVG("M7 2v11h3v9l7-12h-4l4-8z")
	ncIconFlashOff = cameraSVG("M3.27 3 2 4.27l5 5V13h3v9l3.58-6.14L17.73 20 19 18.73 3.27 3zM17 10h-4l4-8H7v2.18l8.46 8.46L17 10z")
	ncIconSwitch   = cameraSVG("M12 6V3L8 7l4 4V8c2.76 0 5 2.24 5 5 0 1.05-.32 2.03-.88 2.83l1.46 1.46C18.45 16.15 19 14.64 19 13c0-3.87-3.13-7-7-7zm-5 7c0-1.05.32-2.03.88-2.83L6.42 8.71C5.55 9.85 5 11.36 5 13c0 3.87 3.13 7 7 7v3l4-4-4-4v3c-2.76 0-5-2.24-5-5z")
)

func cameraSVG(path string) *ui.SVG {
	raw := `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="` + path + `"/></svg>`
	svg, err := ui.ParseSVG([]byte(raw))
	if err != nil {
		nativeLogf("camera", "icon svg parse failed: %v", err)
		return nil
	}
	return svg
}

func setupNativeCameraEvents() {
	if nativeCameraEvents {
		return
	}
	nativeCameraEvents = true
	mygo.Native("dsnative").On("nativeCamera", handleNativeCameraEvent)
}

func clampFloat(v, lo, hi float32) float32 {
	if hi < lo {
		hi = lo
	}
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func newNativeCameraSession() *nativeCameraSession {
	return &nativeCameraSession{
		zoom:          ui.NewSignal[float32](1),
		flash:         ui.NewSignal(false),
		front:         ui.NewSignal(false),
		ready:         ui.NewSignal(false),
		busy:          ui.NewSignal(false),
		minZoom:       ui.NewSignal[float32](1),
		maxZoom:       ui.NewSignal[float32](5),
		hasFlash:      ui.NewSignal(true),
		canSwitch:     ui.NewSignal(true),
		attached:      ui.NewSignal(false),
		readoutHidden: ui.NewSignal(false),
		cmdCh:         make(chan nativeCameraCmd, 64),
		done:          make(chan struct{}),
	}
}

// openNativeCamera 打开 Go 原生相机界面；不支持或启动失败时返回 false 走系统相机兜底。
func openNativeCamera() (ok bool) {
	ctx := context.Background()
	if !mygo.Native("dsnative").Available() {
		return false
	}
	var supported bool
	if err := dsnative.Call(ctx, "nativeCameraSupported", map[string]any{}, &supported); err != nil || !supported {
		return false
	}
	nativeCameraMu.Lock()
	busy := activeNativeCamera != nil
	nativeCameraMu.Unlock()
	if busy {
		return true
	}
	if err := dsnative.Call(ctx, "nativeCameraBegin", map[string]any{}, nil); err != nil {
		nativeLogf("camera", "nativeCameraBegin failed: %v", err)
		return false
	}

	nativeCameraOpening.Store(true)
	sess := newNativeCameraSession()
	var hasLastFrame bool
	_ = dsnative.Call(ctx, "nativeCameraHasLastFrame", map[string]any{}, &hasLastFrame)
	sess.hasLastFrame = hasLastFrame
	var pv *mygo.PluginView
	var win *mygo.Window
	defer func() {
		if r := recover(); r != nil {
			nativeLogf("camera", "open native camera panic: %v", r)
			if win != nil && !win.IsDestroyed() {
				win.Close()
			}
			restoreCameraSystemBars()
			nativeCameraOpening.Store(false)
			_ = dsnative.Call(ctx, "nativeCameraAbort", map[string]any{}, nil)
			ok = false
		}
	}()
	// 相机界面统一深色沉浸式：隐藏系统栏并把宿主窗口/系统栏底色压黑，避免顶部白条与进入白屏
	mygo.SystemBars.SetStyle(mygo.BarStyleLight)
	mygo.SystemBars.SetHidden(true)
	_ = dsnative.Call(ctx, "cameraBars", map[string]any{"active": true}, nil)
	win = mygo.NewWindow(mygo.WindowOptions{
		Title:           "相机",
		Width:           420,
		Height:          860,
		BackgroundColor: "#000000",
		Frameless:       true,
		FullScreen:      true,
		Hidden:          true,
		Content:         ui.View(func() { nativeCameraUI(sess) }),
	})
	pluginView, err := mygo.NewPluginView(win, "dsnative-camera", map[string]any{})
	if err != nil || pluginView == nil {
		nativeLogf("camera", "native plugin view failed: %v", err)
		restoreCameraSystemBars()
		nativeCameraOpening.Store(false)
		win.Close()
		return false
	}
	pv = pluginView
	sess.win = win
	sess.view = pv
	sess.id = int64(pv.ID)
	nativeCameraMu.Lock()
	activeNativeCamera = sess
	nativeCameraMu.Unlock()
	nativeCameraOpening.Store(false)
	win.OnClosed(func() { sess.cleanup() })
	win.Show()
	win.Update(func() { sess.attached.Set(true) })
	go sess.commandLoop()
	// 等上一帧预渲染/预览就绪后再滑入；兜底超时避免卡在屏幕外
	go func() {
		select {
		case <-time.After(280 * time.Millisecond):
			sess.startEnterSlide()
		case <-sess.done:
		}
	}()
	nativeLogf("camera", "native camera opened id=%d", sess.id)
	return true
}

func (s *nativeCameraSession) startEnterSlide() {
	if s.closing.Load() || s.exiting.Load() {
		return
	}
	if !s.slid.CompareAndSwap(false, true) {
		return
	}
	_ = dsnative.Call(context.Background(), "nativeCameraSlide", map[string]any{"show": true}, nil)
}

func restoreCameraSystemBars() {
	mygo.SystemBars.SetHidden(false)
	mygo.SystemBars.SetStyle(mygo.BarStyleAuto)
	go func() {
		_ = dsnative.Call(context.Background(), "cameraBars", map[string]any{"active": false}, nil)
	}()
}

func handleNativeCameraEvent(data []byte) {
	var ev nativeCameraEvent
	if err := json.Unmarshal(data, &ev); err != nil {
		return
	}
	nativeCameraMu.Lock()
	sess := activeNativeCamera
	nativeCameraMu.Unlock()
	if sess == nil || ev.ID != sess.id {
		return
	}
	switch ev.Event {
	case "ready":
		if sess.closing.Load() {
			return
		}
		minZ := float32(ev.MinZoom)
		if minZ <= 0 {
			minZ = 1
		}
		maxZ := float32(ev.MaxZoom)
		if maxZ < minZ {
			maxZ = minZ
		}
		z := float32(ev.Zoom)
		if z <= 0 {
			z = 1
		}
		z = clampFloat(z, minZ, maxZ)
		sess.minZoom.Set(minZ)
		sess.maxZoom.Set(maxZ)
		sess.hasFlash.Set(ev.HasFlash)
		sess.canSwitch.Set(ev.CanSwitch)
		sess.zoom.Set(z)
		sess.front.Set(ev.Front)
		sess.ready.Set(true)
		sess.busy.Set(false)
		if !ev.HasFlash && sess.flash.Peek() {
			sess.flash.Set(false)
			sess.enqueue("nativeCameraSetFlash", map[string]any{"on": false})
		}
	case "zoom":
		if sess.closing.Load() {
			return
		}
		z := float32(ev.Zoom)
		if z > 0 && !math.IsNaN(float64(z)) {
			sess.zoom.Set(clampFloat(z, sess.minZoom.Peek(), sess.maxZoom.Peek()))
		}
		if ev.Gesture {
			sess.readoutSeq.Add(1)
			sess.readoutHidden.Set(false)
		}
		sess.hasFlash.Set(ev.HasFlash)
	case "previewReady":
		if !sess.closing.Load() {
			// 预留一两帧让相机 UI 与上一帧预渲染画面先呈现，再开始滑入动画
			time.AfterFunc(40*time.Millisecond, func() { sess.startEnterSlide() })
		}
	case "captured":
		if sess.closing.CompareAndSwap(false, true) {
			sess.busy.Set(false)
			nativeLogf("camera", "native camera captured name=%s size=%d", ev.Name, ev.Size)
			sess.animateExitThen(func() { sess.closeWindow() })
		}
	case "error":
		sess.handleError(ev)
	}
}

func (s *nativeCameraSession) handleError(ev nativeCameraEvent) {
	nativeLogf("camera", "native camera error code=%s message=%s", ev.Code, ev.Message)
	if ev.Code == "permission" || ev.Permission {
		if s.closing.CompareAndSwap(false, true) {
			s.closeWindow()
		}
		return
	}
	if ev.Code == "capture" || ev.Code == "save" {
		if s.closing.CompareAndSwap(false, true) {
			id := s.id
			msg := ev.Message
			go func() {
				_ = dsnative.Call(context.Background(), "nativeCameraError", map[string]any{
					"id":      id,
					"message": msg,
				}, nil)
				s.closeWindow()
			}()
		}
		return
	}
	// 原生链路打不开相机等错误：关闭原生窗口并回退到系统相机
	if s.closing.CompareAndSwap(false, true) {
		id := s.id
		s.busy.Set(false)
		go func() {
			_ = dsnative.Call(context.Background(), "nativeCameraAbort", map[string]any{"id": id}, nil)
			s.closeWindow()
			runtimeBridge.capturePhotoSystem()
		}()
	}
}

func (s *nativeCameraSession) closeWindow() {
	if s.win != nil && !s.win.IsDestroyed() {
		s.win.Close()
	}
}

func (s *nativeCameraSession) cleanup() {
	s.closeOnce.Do(func() { close(s.done) })
	nativeCameraMu.Lock()
	if activeNativeCamera == s {
		activeNativeCamera = nil
	}
	nativeCameraMu.Unlock()
	restoreCameraSystemBars()
	go debug.FreeOSMemory()
	nativeLogf("camera", "native camera closed id=%d", s.id)
}

func (s *nativeCameraSession) enqueue(method string, extra map[string]any) {
	args := map[string]any{"id": s.id}
	for k, v := range extra {
		args[k] = v
	}
	cmd := nativeCameraCmd{method: method, args: args}
	select {
	case s.cmdCh <- cmd:
	default:
		go func() {
			select {
			case s.cmdCh <- cmd:
			case <-s.done:
			}
		}()
	}
}

func (s *nativeCameraSession) commandLoop() {
	for {
		select {
		case <-s.done:
			return
		case cmd := <-s.cmdCh:
			if err := dsnative.Call(context.Background(), cmd.method, cmd.args, nil); err != nil {
				nativeLogf("camera", "native camera call %s failed: %v", cmd.method, err)
			}
		}
	}
}

func (s *nativeCameraSession) selectZoom(z float32) {
	if !s.ready.Peek() || s.busy.Peek() || s.closing.Load() {
		return
	}
	mygo.Haptics.Selection()
	// 点击预设时隐藏倍率读数，只做画面缩放过渡
	seq := s.readoutSeq.Add(1)
	s.readoutHidden.Set(true)
	win := s.win
	go func() {
		select {
		case <-time.After(340 * time.Millisecond):
		case <-s.done:
			return
		}
		if s.readoutSeq.Load() == seq && win != nil && !win.IsDestroyed() {
			win.Update(func() { s.readoutHidden.Set(false) })
		}
	}()
	// 由 Kotlin 侧做 300ms 平滑过渡并持续回传 zoom 事件
	s.enqueue("nativeCameraSetZoom", map[string]any{"zoom": float64(z), "animate": true})
}

func (s *nativeCameraSession) updatePreviewRect(r ui.Rect) {
	if r.W <= 1 || r.H <= 1 {
		return
	}
	s.previewRectMu.Lock()
	if s.hasRect {
		old := s.previewRect
		if math.Abs(float64(old.X-r.X)) < 0.25 && math.Abs(float64(old.Y-r.Y)) < 0.25 &&
			math.Abs(float64(old.W-r.W)) < 0.25 && math.Abs(float64(old.H-r.H)) < 0.25 {
			s.previewRectMu.Unlock()
			return
		}
	}
	s.previewRect = r
	s.hasRect = true
	s.previewRectMu.Unlock()
	s.enqueue("nativeCameraSetPreviewRect", map[string]any{
		"x": float64(r.X), "y": float64(r.Y), "w": float64(r.W), "h": float64(r.H),
	})
}

func (s *nativeCameraSession) toggleFlash() {
	if !s.ready.Peek() || s.busy.Peek() || s.closing.Load() || !s.hasFlash.Peek() {
		return
	}
	mygo.Haptics.Selection()
	next := !s.flash.Peek()
	s.flash.Set(next)
	s.enqueue("nativeCameraSetFlash", map[string]any{"on": next})
}

func (s *nativeCameraSession) switchCamera() {
	if !s.ready.Peek() || s.busy.Peek() || s.closing.Load() || !s.canSwitch.Peek() {
		return
	}
	mygo.Haptics.Selection()
	next := !s.front.Peek()
	s.front.Set(next)
	s.busy.Set(true)
	s.enqueue("nativeCameraSwitch", map[string]any{"front": next})
}

func (s *nativeCameraSession) capture() {
	if !s.ready.Peek() || s.busy.Peek() || s.closing.Load() {
		return
	}
	mygo.Haptics.Light()
	s.busy.Set(true)
	s.enqueue("nativeCameraCapture", nil)
}

func (s *nativeCameraSession) animateExitThen(after func()) {
	s.exiting.Store(true)
	go func() {
		// 先启动下滑动画，再抓帧保存，避免关闭按钮响应被截帧阻塞
		_ = dsnative.Call(context.Background(), "nativeCameraSlide", map[string]any{"show": false}, nil)
		_ = dsnative.Call(context.Background(), "nativeCameraSaveFrame", map[string]any{"id": s.id}, nil)
		select {
		case <-time.After(240 * time.Millisecond):
		case <-s.done:
			return
		}
		after()
	}()
}

func (s *nativeCameraSession) cancel() {
	if !s.closing.CompareAndSwap(false, true) {
		return
	}
	id := s.id
	nativeLogf("camera", "native camera cancel id=%d", id)
	go func() {
		_ = dsnative.Call(context.Background(), "nativeCameraCancel", map[string]any{"id": id}, nil)
	}()
	s.animateExitThen(func() { s.closeWindow() })
}

func nativeCameraOpen() bool {
	nativeCameraMu.Lock()
	open := activeNativeCamera != nil
	nativeCameraMu.Unlock()
	return open || nativeCameraOpening.Load()
}

func closeActiveNativeCamera() bool {
	nativeCameraMu.Lock()
	sess := activeNativeCamera
	nativeCameraMu.Unlock()
	if sess == nil {
		return false
	}
	sess.cancel()
	return true
}

func nativeCameraNearPreset(z float32) bool {
	for _, v := range ncZoomChips {
		if math.Abs(float64(z-v)) < 0.045 {
			return true
		}
	}
	return false
}

func nativeCameraZoomText(z float32) string {
	if math.Abs(float64(z)-math.Round(float64(z))) < 0.05 {
		return formatZoomInt(z)
	}
	return formatZoomOneDecimal(z)
}

func formatZoomInt(z float32) string {
	return strconvFormatFloat(float64(z), 0) + "x"
}

func formatZoomOneDecimal(z float32) string {
	return strconvFormatFloat(float64(z), 1) + "x"
}

func strconvFormatFloat(v float64, prec int) string {
	// 避免额外依赖格式化路径的差异，直接使用 math 四舍五入
	pow := math.Pow(10, float64(prec))
	rounded := math.Round(v*pow) / pow
	if prec == 0 {
		return itoa(int(rounded))
	}
	whole := int(rounded)
	frac := int(math.Round((rounded - float64(whole)) * 10))
	sign := ""
	if whole < 0 || frac < 0 {
		sign = "-"
		if whole < 0 {
			whole = -whole
		}
		if frac < 0 {
			frac = -frac
		}
	}
	return sign + itoa(whole) + "." + itoa(frac)
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

var (
	// 相机窗口使用整窗纯黑主题：MyGo 会把主题 Background 写入宿主 SurfaceWindow 背景，
	// 默认浅色主题会把它设成白色，导致顶部安全区、状态栏和滑入卡片发白。
	ncTheme = func() *ui.Theme {
		t := ui.LightTheme()
		t.Dark = true
		t.Background = s.Hex("#000000")
		t.Text = s.Hex("#ffffff")
		return t
	}()

	ncRoundBtn = s.Of(
		s.Align(s.Center), s.Justify(s.Center),
		s.Background(s.RGBA(255, 255, 255, 0.12)),
		s.TextColor(s.Hex("#ffffff")),
		ui.Animate(&ui.Transition{Animation: ui.Snappy}),
		s.Pressed(s.Scale(0.9), s.Opacity(0.78)),
	)
	ncChipActive = s.Of(
		s.Background(s.Hex("#ffffff")),
		s.TextColor(s.Hex("#111111")),
	)
	ncZoomChips  = []float32{0.6, 1, 2}
	ncZoomLabels = []string{"0.6x", "1x", "2x"}
)

// ncLayout 按窗口可用宽高计算相机界面尺寸：竖屏上下布局，横屏左右布局，
// 分屏/小窗高度不足时按比例缩小按钮与预览框，保证所有控件留在可视范围内。
type ncLayout struct {
	size   func() ui.Size
	insets func() ui.Insets
}

func (l ncLayout) avail() (float32, float32) {
	sz := l.size()
	sa := l.insets()
	w := sz.Width - sa.Left - sa.Right
	h := sz.Height - sa.Top - sa.Bottom
	if w < 1 {
		w = 1
	}
	if h < 1 {
		h = 1
	}
	return w, h
}

func (l ncLayout) landscape() bool {
	w, h := l.avail()
	return w > h
}

func (l ncLayout) scale() float32 {
	w, h := l.avail()
	if w > h {
		sc := h / 430
		if sc < 0.62 {
			sc = 0.62
		}
		if sc > 1 {
			sc = 1
		}
		return sc
	}
	sc := h / 620
	if sc < 0.58 {
		sc = 0.58
	}
	if sc > 1 {
		sc = 1
	}
	return sc
}

func (l ncLayout) topPad() float32 {
	if l.landscape() {
		return 0
	}
	return 82 * l.scale()
}

func (l ncLayout) pad() float32 {
	return 10 * l.scale()
}

func (l ncLayout) previewSize() (float32, float32) {
	aw, ah := l.avail()
	sc := l.scale()
	if l.landscape() {
		pad := l.pad()
		maxH := ah - pad*2
		maxW := aw*0.66 - pad*2
		if maxH < 1 {
			maxH = 1
		}
		if maxW < 1 {
			maxW = 1
		}
		// 横屏按 4:3 等比缩放，给右侧黑色控制区留出居中的空间
		w := maxH * (4.0 / 3.0)
		h := maxH
		if w > maxW {
			w = maxW
			h = w * 0.75
		}
		return w, h
	}
	maxW := aw
	maxH := ah - 82*sc - 128*sc - 4*sc
	if maxW < 1 {
		maxW = 1
	}
	if maxH < 1 {
		maxH = 1
	}
	w := maxW
	h := w / 0.75
	if h > maxH {
		h = maxH
		w = h * 0.75
	}
	return w, h
}

func (l ncLayout) availW() float32   { w, _ := l.avail(); return w }
func (l ncLayout) availH() float32   { _, h := l.avail(); return h }
func (l ncLayout) previewW() float32 { w, _ := l.previewSize(); return w }
func (l ncLayout) previewH() float32 { _, h := l.previewSize(); return h }

func (l ncLayout) shutterOuter() float32 { return 76 * l.scale() }
func (l ncLayout) shutterInner() float32 { return 58 * l.scale() }
func (l ncLayout) circleSize() float32 {
	v := 48 * l.scale()
	if v < 32 {
		v = 32
	}
	return v
}
func (l ncLayout) iconSize() float32 {
	v := 22 * l.scale()
	if v < 15 {
		v = 15
	}
	return v
}
func (l ncLayout) chipSize() float32 {
	v := 34 * l.scale()
	if v < 26 {
		v = 26
	}
	return v
}
func (l ncLayout) chipFont() float32 {
	v := 11 * l.scale()
	if v < 9 {
		v = 9
	}
	return v
}
func (l ncLayout) readoutSize() float32 {
	v := 32 * l.scale()
	if v < 24 {
		v = 24
	}
	return v
}
func (l ncLayout) closeLeft() float32 {
	if l.landscape() {
		return 14
	}
	return 24
}

func nativeCameraUI(sess *nativeCameraSession) {
	c := ui.Current()
	c.SetTheme(ncTheme)
	sizeR := c.Size()
	safeR := c.SafeArea()
	lay := ncLayout{
		size:   func() ui.Size { return sizeR.Get() },
		insets: func() ui.Insets { return safeR.Get() },
	}
	var previewEl ui.Element
	ui.AfterFrame(func() {
		if sess.attached.Peek() {
			r := previewEl.Bounds()
			if r.W > 1 && r.H > 1 {
				// 插件视图本身已经被放进预览框的洞里，使用局部坐标铺满插件视图
				sess.updatePreviewRect(ui.Rect{W: r.W, H: r.H})
			}
		}
	})
	ui.ZStack().Style(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Background(s.Hex("#000000")),
	).Children(func() {
		// 整屏不透明黑底，避免任何区域透出宿主白色窗口
		ui.Box().Style(
			s.Width(s.Fill), s.Height(s.Fill),
			s.Background(s.Hex("#000000")),
		)
		// 竖屏上下布局、横屏左右布局随窗口方向实时切换
		ui.Box().Style(
			s.Width(s.Fill), s.Height(s.Fill),
			s.Direction(func() s.Axis {
				if lay.landscape() {
					return s.Horizontal
				}
				return s.Vertical
			}),
			s.Align(s.Center),
			s.PaddingTop(func() float32 { return lay.topPad() }),
		).Children(func() {
			ui.Box().Style(
				s.Width(func() float32 {
					if lay.landscape() {
						return lay.previewW() + lay.pad()*2
					}
					return lay.previewW()
				}),
				s.Height(func() float32 { return lay.previewH() }),
				s.Align(s.Center), s.Justify(s.Center),
			).Children(func() {
				nativeCameraPreview(sess, &previewEl, lay)
			})
			nativeCameraControls(sess, lay)
		})
		ui.Show(func() bool { return !sess.ready.Get() && !sess.hasLastFrame }, func() {
			ui.ZStack().Style(
				s.Width(s.Fill), s.Height(s.Fill),
				s.Align(s.Center), s.Justify(s.Center),
			).Children(func() {
				ui.Text("正在启动相机…").Style(
					s.FontSize(13),
					s.TextColor(s.RGBA(255, 255, 255, 0.82)),
				)
			})
		})
		// 左上角退出按钮：竖屏在预览框上方，横屏浮在预览区左上角
		ui.Box().Style(
			s.Position(s.Absolute),
			s.Left(func() float32 { return lay.closeLeft() }),
			s.Top(14),
			s.Width(40), s.Height(40), s.Radius(20),
			ncRoundBtn,
		).OnClick(func() { sess.cancel() }).Children(func() {
			ui.Icon(ncIconClose).Style(s.Width(20), s.Height(20))
		})
	})
}

func nativeCameraPreview(sess *nativeCameraSession, ref *ui.Element, lay ncLayout) {
	ui.ZStack().Style(
		s.Width(func() float32 { return lay.previewW() }),
		s.Height(func() float32 { return lay.previewH() }),
		s.Background(s.Hex("#000000")),
	).Ref(ref).Children(func() {
		ui.Box().Style(s.Width(s.Fill), s.Height(s.Fill), s.Background(s.Hex("#000000")))
		// 一挂载就显示挖孔，避免无缓存首帧时原生视图因不可见而拿不到 SurfaceTexture、一直卡在启动中
		ui.Show(func() bool { return sess.attached.Get() && sess.view != nil }, func() {
			ui.Box().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
				ui.WebView(sess.view).Style(s.Width(s.Fill), s.Height(s.Fill))
			})
		})
		// 用 2dp 黑色边缘覆盖原生视图与挖孔之间的 1px 圆整缝隙
		ui.Box().Style(s.Width(s.Fill), s.Height(2), s.Position(s.Absolute), s.Top(0), s.Left(0), s.Right(0), s.Background(s.Hex("#000000")))
		ui.Box().Style(s.Width(s.Fill), s.Height(2), s.Position(s.Absolute), s.Bottom(0), s.Left(0), s.Right(0), s.Background(s.Hex("#000000")))
		ui.Box().Style(s.Width(2), s.Height(s.Fill), s.Position(s.Absolute), s.Left(0), s.Top(0), s.Bottom(0), s.Background(s.Hex("#000000")))
		ui.Box().Style(s.Width(2), s.Height(s.Fill), s.Position(s.Absolute), s.Right(0), s.Top(0), s.Bottom(0), s.Background(s.Hex("#000000")))
		ui.Column().Style(
			s.Position(s.Absolute),
			s.Bottom(func() float32 { return 10 * lay.scale() }),
			s.Left(0), s.Right(0),
			s.Align(s.Center),
			s.Gap(func() float32 { return 4 * lay.scale() }),
		).Children(func() {
			// 当前缩放读数：捏合到非预设倍率时显示；点预设不做数值弹出
			ui.Box().Style(
				s.Height(func() float32 { return 30 * lay.scale() }),
				s.Align(s.Center), s.Justify(s.Center),
				s.Opacity(func() float32 {
					if sess.ready.Get() && !sess.readoutHidden.Get() && !nativeCameraNearPreset(sess.zoom.Get()) {
						return 1
					}
					return 0
				}),
				ui.Animate(&ui.Transition{
					Animation: ui.Animation{Duration: 120 * time.Millisecond, Ease: ui.EaseOut},
					Opacity:   true,
				}),
			).Children(func() {
				ui.Box().Style(
					s.Width(func() float32 { return lay.readoutSize() }),
					s.Height(func() float32 { return lay.readoutSize() }),
					s.Radius(func() float32 { return lay.readoutSize() / 2 }),
					s.Align(s.Center), s.Justify(s.Center),
					s.Background(s.RGBA(0, 0, 0, 0.55)),
				).Children(func() {
					ui.Text(func() string {
						return nativeCameraZoomText(sess.zoom.Get())
					}).Style(
						s.FontSize(func() float32 { return lay.chipFont() }),
						s.FontWeight(s.Semibold),
						s.TextColor(s.Hex("#ffffff")),
					)
				})
			})
			ui.Row().Style(
				s.PaddingLeft(func() float32 { return 3 * lay.scale() }),
				s.PaddingRight(func() float32 { return 3 * lay.scale() }),
				s.PaddingTop(func() float32 { return 3 * lay.scale() }),
				s.PaddingBottom(func() float32 { return 3 * lay.scale() }),
				s.Radius(func() float32 { return 20 * lay.scale() }),
				s.Background(s.RGBA(0, 0, 0, 0.35)),
				s.Align(s.Center), s.Justify(s.Center),
				s.Gap(func() float32 { return 2 * lay.scale() }),
			).Children(func() {
				for i, value := range ncZoomChips {
					v := value
					label := ncZoomLabels[i]
					ui.Box().Style(
						s.Width(func() float32 { return lay.chipSize() }),
						s.Height(func() float32 { return lay.chipSize() }),
						s.Radius(func() float32 { return lay.chipSize() / 2 }),
						s.Align(s.Center), s.Justify(s.Center),
						s.Background(s.RGBA(0, 0, 0, 0)),
						s.TextColor(s.Hex("#ffffff")),
						ui.Animate(&ui.Transition{Animation: ui.Snappy}),
						s.Pressed(s.Scale(0.9)),
						s.When(func() bool {
							return math.Abs(float64(sess.zoom.Get()-v)) < 0.045
						}, ncChipActive),
					).Hidden(func() bool {
						if v < sess.minZoom.Get()-0.01 {
							return true
						}
						return v > sess.maxZoom.Get()+0.01
					}).OnClick(func() {
						sess.selectZoom(v)
					}).Children(func() {
						ui.Text(label).Style(
							s.FontSize(func() float32 { return lay.chipFont() }),
							s.FontWeight(s.Semibold),
						)
					})
				}
			})
		})
	})
}

func nativeCameraControls(sess *nativeCameraSession, lay ncLayout) {
	ui.Box().Style(
		// 竖屏占满预览下方剩余黑色区域并垂直居中按钮；横屏占满预览右侧区域并水平居中按钮
		s.Grow(1),
		s.Width(func() float32 {
			if lay.landscape() {
				return 0
			}
			return lay.availW()
		}),
		s.Height(func() float32 {
			if lay.landscape() {
				return lay.availH()
			}
			return 0
		}),
		s.Direction(func() s.Axis {
			if lay.landscape() {
				return s.Vertical
			}
			return s.Horizontal
		}),
		s.Align(s.Center),
		s.Justify(s.Center),
	).Children(func() {
		// 闪光灯槽位：竖屏占快门左侧剩余空间、横屏占快门上侧剩余空间，按钮自然落在中点
		ui.Box().Style(
			s.Grow(1),
			s.Align(s.Center),
			s.Justify(s.Center),
		).Children(func() {
			ui.Box().Style(
				ncRoundBtn,
				s.Width(func() float32 { return lay.circleSize() }),
				s.Height(func() float32 { return lay.circleSize() }),
				s.Radius(func() float32 { return lay.circleSize() / 2 }),
				s.Background(func() s.Color {
					if sess.flash.Get() && sess.hasFlash.Get() {
						return s.Hex("#ffffff")
					}
					return s.RGBA(255, 255, 255, 0.12)
				}),
				s.TextColor(func() s.Color {
					if sess.flash.Get() && sess.hasFlash.Get() {
						return s.Hex("#111111")
					}
					return s.Hex("#ffffff")
				}),
				s.Opacity(func() float32 {
					if sess.hasFlash.Get() {
						return 1
					}
					return 0.35
				}),
			).OnClick(func() { sess.toggleFlash() }).Children(func() {
				ui.Icon(func() *ui.SVG {
					if sess.flash.Get() && sess.hasFlash.Get() {
						return ncIconFlashOn
					}
					return ncIconFlashOff
				}).Style(
					s.Width(func() float32 { return lay.iconSize() }),
					s.Height(func() float32 { return lay.iconSize() }),
				)
			})
		})
		// 快门
		ui.ZStack().Style(
			s.Width(func() float32 { return lay.shutterOuter() }),
			s.Height(func() float32 { return lay.shutterOuter() }),
			s.Radius(func() float32 { return lay.shutterOuter() / 2 }),
			s.Align(s.Center), s.Justify(s.Center),
			s.BorderWidth(4), s.BorderColor(s.Hex("#ffffff")),
			s.Background(s.RGBA(0, 0, 0, 0)),
			ui.Animate(&ui.Transition{Animation: ui.Snappy}),
			s.Pressed(s.Scale(0.88)),
			s.Opacity(func() float32 {
				if sess.busy.Get() {
					return 0.55
				}
				return 1
			}),
		).OnClick(func() { sess.capture() }).Children(func() {
			ui.Box().Style(
				s.Width(func() float32 { return lay.shutterInner() }),
				s.Height(func() float32 { return lay.shutterInner() }),
				s.Radius(func() float32 { return lay.shutterInner() / 2 }),
				s.Background(s.Hex("#ffffff")),
			)
		})
		// 切换前后摄槽位：竖屏占快门右侧剩余空间、横屏占快门下方剩余空间
		ui.Box().Style(
			s.Grow(1),
			s.Align(s.Center),
			s.Justify(s.Center),
		).Children(func() {
			ui.Box().Style(
				ncRoundBtn,
				s.Width(func() float32 { return lay.circleSize() }),
				s.Height(func() float32 { return lay.circleSize() }),
				s.Radius(func() float32 { return lay.circleSize() / 2 }),
				s.Opacity(func() float32 {
					if sess.canSwitch.Get() {
						return 1
					}
					return 0.32
				}),
			).OnClick(func() { sess.switchCamera() }).Children(func() {
				ui.Box().Style(
					s.Width(func() float32 { return lay.iconSize() }),
					s.Height(func() float32 { return lay.iconSize() }),
					s.Align(s.Center), s.Justify(s.Center),
				).Children(func() {
					ui.Icon(ncIconSwitch).Style(
						s.Width(func() float32 { return lay.iconSize() }),
						s.Height(func() float32 { return lay.iconSize() }),
					)
				})
			})
		})
	})
}
