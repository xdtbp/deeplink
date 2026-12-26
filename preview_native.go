package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"image"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"unicode/utf16"

	"github.com/egoist/mygo"
	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// Go 原生附件预览（实验性）：解析与渲染全部在 Go 侧完成，用 MyGo 原生窗口展示，
// 不依赖 WebView；由开发者选项里的开关控制，默认关闭时仍走 WebView 预览。

var previewNativeTheme = func() *ui.Theme {
	t := ui.LightTheme()
	t.Background = s.Hex("#ffffff")
	return t
}()

var previewNativeCloseIcon = func() *ui.SVG {
	svg, err := ui.ParseSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path fill="currentColor" d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>`))
	if err != nil {
		return nil
	}
	return svg
}()

type nativePreviewView struct {
	sess *previewSession
	win  *mygo.Window

	page    *ui.Signal[int]
	pages   *ui.Signal[int]
	aspect  *ui.Signal[float32]
	img     *ui.Signal[ui.ImageSource]
	loading *ui.Signal[bool]
	message *ui.Signal[string]
	isText  *ui.Signal[bool]
	text    *ui.Signal[string]

	gen       atomic.Int64
	closeOnce sync.Once
}

var (
	nativePreviewMu     sync.Mutex
	activeNativePreview *nativePreviewView
)

func openNativePreviewWindow(sess *previewSession) bool {
	if sess == nil {
		return false
	}
	view := &nativePreviewView{
		sess:    sess,
		page:    ui.NewSignal(0),
		pages:   ui.NewSignal(0),
		aspect:  ui.NewSignal[float32](0.72),
		img:     ui.NewSignal[ui.ImageSource](nil),
		loading: ui.NewSignal(true),
		message: ui.NewSignal(""),
		isText:  ui.NewSignal(false),
		text:    ui.NewSignal(""),
	}
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		return false
	}
	kind := sess.kind
	layout := sess.layout
	pageCount := sess.pages
	hasPDF := sess.pdf != nil
	hasBook := sess.book != nil
	legacyPages := append([]string(nil), sess.legacyPages...)
	textPath := sess.path
	sess.mu.Unlock()

	textMode := kind == "text" || (layout == "legacy" && len(legacyPages) > 0)
	if !textMode && !hasPDF && !hasBook {
		return false
	}
	if !textMode && pageCount <= 0 {
		return false
	}
	view.isText.Set(textMode)
	if textMode {
		if len(legacyPages) > 0 {
			view.text.Set(strings.Join(legacyPages, "\n\n"))
			view.loading.Set(false)
		} else {
			_ = textPath
		}
		view.pages.Set(1)
	} else {
		view.pages.Set(pageCount)
	}

	win := mygo.NewWindow(mygo.WindowOptions{
		Title:           sess.name,
		BackgroundColor: "#ffffff",
		Frameless:       true,
		FullScreen:      true,
		Hidden:          true,
		Content:         ui.View(func() { nativePreviewUI(view) }),
	})
	if win == nil {
		return false
	}
	view.win = win

	nativePreviewMu.Lock()
	prev := activeNativePreview
	activeNativePreview = view
	nativePreviewMu.Unlock()
	if prev != nil && prev.win != nil && !prev.win.IsDestroyed() {
		prev.win.Close()
	}

	win.OnClosed(func() { view.cleanup() })
	win.Show()

	go func() {
		if textMode {
			if len(legacyPages) > 0 {
				return
			}
			raw, err := os.ReadFile(textPath)
			if err != nil {
				view.update(func() {
					view.message.Set(appText("无法读取文件", "Cannot read file"))
					view.loading.Set(false)
				})
				return
			}
			content := previewNativeDecodeText(raw)
			view.update(func() {
				view.text.Set(content)
				view.loading.Set(false)
			})
			return
		}
		view.showPage(0)
	}()
	return true
}

func (v *nativePreviewView) update(fn func()) {
	win := v.win
	if win == nil || win.IsDestroyed() {
		return
	}
	win.Update(fn)
}

func (v *nativePreviewView) cleanup() {
	v.closeOnce.Do(func() {
		v.gen.Add(1)
		nativePreviewMu.Lock()
		if activeNativePreview == v {
			activeNativePreview = nil
		}
		nativePreviewMu.Unlock()
		previewMu.Lock()
		previewDropSessionLocked(v.sess.id)
		previewMu.Unlock()
		emitNativeCall("__dsNativePreviewClosed", v.sess.id)
	})
}

func closeActiveNativePreview() bool {
	nativePreviewMu.Lock()
	view := activeNativePreview
	nativePreviewMu.Unlock()
	if view == nil || view.win == nil || view.win.IsDestroyed() {
		return false
	}
	view.win.Close()
	return true
}

func (v *nativePreviewView) showPage(index int) {
	total := v.pages.Peek()
	if index < 0 || index >= total {
		return
	}
	v.update(func() {
		v.page.Set(index)
		v.loading.Set(true)
		v.message.Set("")
	})
	gen := v.gen.Add(1)
	go func() {
		img, err := previewNativePageImage(v.sess, index, 1400)
		if gen != v.gen.Load() {
			return
		}
		if err != nil {
			v.update(func() {
				if gen != v.gen.Load() {
					return
				}
				v.message.Set(appText("该页渲染失败", "Failed to render this page"))
				v.loading.Set(false)
			})
			return
		}
		bmp := ui.NewBitmap(img)
		aspect := float32(img.Bounds().Dx()) / float32(max(1, img.Bounds().Dy()))
		v.update(func() {
			if gen != v.gen.Load() {
				return
			}
			v.aspect.Set(aspect)
			v.img.Set(bmp)
			v.loading.Set(false)
			v.message.Set("")
		})
	}()
}

func previewNativePageImage(sess *previewSession, index, targetWidth int) (*image.RGBA, error) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return nil, fmt.Errorf("session closed")
	}
	if index < 0 || index >= sess.pages {
		return nil, fmt.Errorf("page out of range")
	}
	if targetWidth < 320 {
		targetWidth = 320
	}
	if targetWidth > previewMaxWidthPx {
		targetWidth = previewMaxWidthPx
	}
	if sess.pdf != nil {
		page, err := sess.pdf.Page(index)
		if err != nil {
			return nil, err
		}
		b := page.Bounds()
		bw, bh := float64(b.X1-b.X0), float64(b.Y1-b.Y0)
		if bw <= 0 || bh <= 0 {
			return nil, fmt.Errorf("invalid page size")
		}
		pageW, pageH := bw, bh
		if page.Rotate()%180 != 0 {
			pageW, pageH = bh, bw
		}
		return page.ImageDPI(previewDPI(pageW, pageH, targetWidth))
	}
	if sess.book != nil {
		page, err := sess.book.Page(index)
		if err != nil {
			return nil, err
		}
		b := page.Bounds()
		bw, bh := float64(b.X1-b.X0), float64(b.Y1-b.Y0)
		if bw <= 0 || bh <= 0 {
			return nil, fmt.Errorf("invalid page size")
		}
		return page.ImageDPI(previewDPI(bw, bh, targetWidth))
	}
	return nil, fmt.Errorf("no document")
}

func previewNativeDecodeText(raw []byte) string {
	if len(raw) >= 2 {
		if raw[0] == 0xFF && raw[1] == 0xFE {
			return previewNativeDecodeUTF16(raw[2:], binary.LittleEndian)
		}
		if raw[0] == 0xFE && raw[1] == 0xFF {
			return previewNativeDecodeUTF16(raw[2:], binary.BigEndian)
		}
	}
	return string(bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF}))
}

func previewNativeDecodeUTF16(raw []byte, order binary.ByteOrder) string {
	n := len(raw) / 2
	u := make([]uint16, n)
	for i := 0; i < n; i++ {
		u[i] = order.Uint16(raw[i*2:])
	}
	return string(utf16.Decode(u))
}

func nativePreviewUI(v *nativePreviewView) {
	ui.Current().SetTheme(previewNativeTheme)
	textMode := v.isText.Peek()
	ui.ZStack().Style(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Background(s.Hex("#eceef1")),
	).Children(func() {
		ui.Column().Style(
			s.Width(s.Fill), s.Height(s.Fill),
		).Children(func() {
			// 顶栏
			ui.Row().Style(
				s.Width(s.Fill), s.Height(54),
				s.Align(s.Center),
				s.PaddingLeft(8), s.PaddingRight(16), s.Gap(6),
				s.Background(s.Hex("#ffffff")),
			).Children(func() {
				ui.Box().Style(
					s.Width(40), s.Height(40), s.Radius(20),
					s.Align(s.Center), s.Justify(s.Center),
					s.Pressed(s.Opacity(0.6)),
				).OnClick(func() {
					if v.win != nil && !v.win.IsDestroyed() {
						v.win.Close()
					}
				}).Children(func() {
					ui.Icon(previewNativeCloseIcon).Style(
						s.Width(20), s.Height(20),
						s.TextColor(s.Hex("#1a1a1a")),
					)
				})
				ui.Text(v.sess.name).Style(
					s.FontSize(15), s.FontWeight(s.Semibold),
					s.TextColor(s.Hex("#1a1a1a")),
					s.MaxLines(1), s.Grow(1), s.MinWidth(0),
				)
			})
			if textMode {
				ui.ScrollView().Style(
					s.Grow(1), s.Width(s.Fill),
					s.Background(s.Hex("#ffffff")),
					s.Overflow(s.Scroll),
				).Children(func() {
					ui.Box().Style(
						s.Width(s.Fill),
						s.Padding(16, 16, 72, 16),
					).Children(func() {
						ui.Show(func() bool { return v.loading.Get() }, func() {
							ui.Text(appText("正在加载…", "Loading…")).Style(
								s.FontSize(14), s.TextColor(s.Hex("#71717a")),
							)
						})
						ui.Show(func() bool { return v.message.Get() != "" }, func() {
							ui.Text(func() string { return v.message.Get() }).Style(
								s.FontSize(14), s.TextColor(s.Hex("#b3261e")),
							)
						})
						ui.Show(func() bool { return !v.loading.Get() && v.message.Get() == "" }, func() {
							ui.Text(func() string { return v.text.Get() }).Style(
								s.FontSize(14), s.TextColor(s.Hex("#1a1a1a")),
								s.Width(s.Fill),
							)
						})
					})
				})
				return
			}
			// 页面内容
			ui.ScrollView().Style(
				s.Grow(1), s.Width(s.Fill),
				s.Background(s.Hex("#eceef1")),
				s.Overflow(s.Scroll),
			).Children(func() {
				ui.ZStack().Style(
					s.Width(s.Fill),
					s.Padding(12, 12, 72, 12),
					s.Align(s.Center),
				).Children(func() {
					ui.Show(func() bool { return v.loading.Get() && v.message.Get() == "" }, func() {
						ui.Box().Style(s.Padding(24)).Children(func() {
							ui.Text(appText("正在渲染…", "Rendering…")).Style(
								s.FontSize(14), s.TextColor(s.Hex("#71717a")),
							)
						})
					})
					ui.Show(func() bool { return v.message.Get() != "" }, func() {
						ui.Box().Style(s.Padding(24)).Children(func() {
							ui.Text(func() string { return v.message.Get() }).Style(
								s.FontSize(14), s.TextColor(s.Hex("#b3261e")),
							)
						})
					})
					ui.Show(func() bool { return v.img.Get() != nil }, func() {
						ui.Box().Style(
							s.Width(s.Fill),
							s.AspectRatio(func() float32 { return v.aspect.Get() }),
							s.Background(s.Hex("#ffffff")),
						).Children(func() {
							ui.Image(func() ui.ImageSource { return v.img.Get() }).Style(
								s.Width(s.Fill), s.Height(s.Fill),
							)
						})
					})
				})
			})
			// 底栏翻页
			ui.Row().Style(
				s.Width(s.Fill), s.Height(56),
				s.Align(s.Center), s.Justify(s.Center), s.Gap(26),
				s.Background(s.Hex("#ffffff")),
			).Children(func() {
				ui.Box().Style(
					s.Padding(10, 16, 10, 16), s.Radius(10),
					s.Background(s.RGBA(0, 0, 0, 0.06)),
					s.Opacity(func() float32 {
						if v.page.Get() <= 0 || v.loading.Get() {
							return 0.35
						}
						return 1
					}),
				).OnClick(func() {
					if v.page.Peek() > 0 && !v.loading.Peek() {
						v.showPage(v.page.Peek() - 1)
					}
				}).Children(func() {
					ui.Text(appText("上一页", "Prev")).Style(
						s.FontSize(14), s.TextColor(s.Hex("#1a1a1a")),
					)
				})
				ui.Text(func() string {
					return fmt.Sprintf("%d / %d", v.page.Get()+1, v.pages.Get())
				}).Style(
					s.FontSize(14), s.FontWeight(s.Medium),
					s.TextColor(s.Hex("#333333")),
				)
				ui.Box().Style(
					s.Padding(10, 16, 10, 16), s.Radius(10),
					s.Background(s.RGBA(0, 0, 0, 0.06)),
					s.Opacity(func() float32 {
						if v.page.Get() >= v.pages.Get()-1 || v.loading.Get() {
							return 0.35
						}
						return 1
					}),
				).OnClick(func() {
					if v.page.Peek() < v.pages.Peek()-1 && !v.loading.Peek() {
						v.showPage(v.page.Peek() + 1)
					}
				}).Children(func() {
					ui.Text(appText("下一页", "Next")).Style(
						s.FontSize(14), s.TextColor(s.Hex("#1a1a1a")),
					)
				})
			})
		})
	})
}

func (s *runtimeBridgeState) PreviewOpenNative(id, name string) bool {
	sess := previewFindSession(id)
	if sess == nil {
		return false
	}
	return openNativePreviewWindow(sess)
}
