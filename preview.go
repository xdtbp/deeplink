package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	foliohtml "github.com/gen2brain/folio/html"
	foliopdf "github.com/gen2brain/folio/pdf"
	gofastcore "github.com/go-fast-docs/go-fast-core"
	gofastmsbin "github.com/go-fast-docs/go-fast-msbin"
)

/**
 * 文档预览：文件原件传到 Go 侧后，用 folio 渲染 PDF / DOCX / PPTX / EPUB / MOBI
 * 的连续页面图片（按页懒加载）；旧版 DOC / PPT 用 go-fast-msbin 提取文本。
 * 所有渲染结果按会话临时缓存，关闭预览或会话过期后清理。
 */

const (
	maxPreviewUploadBytes = 100 << 20
	maxPreviewSessions    = 2
	previewSessionTTL     = 10 * time.Minute
	previewMaxSidePx      = 4096
	previewMaxWidthPx     = 2800
)

type previewSession struct {
	mu          sync.Mutex
	id          string
	name        string
	kind        string // pages / text / html
	layout      string // doc / slides / sheet / epub
	dir         string
	path        string
	pdf         *foliopdf.Document
	book        *foliohtml.Document
	pages       int
	aspect      float64
	assets      map[string]string
	header      string
	footer      string
	legacyPages []string
	closed      bool
	updated     time.Time
}

var (
	previewMu       sync.Mutex
	previewSessions = map[string]*previewSession{}
	previewSeq      atomic.Int64
)

func previewCleanupOrphans() {
	root := filepath.Join(userDataDir(), "preview")
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	previewMu.Lock()
	defer previewMu.Unlock()
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		if _, active := previewSessions[entry.Name()]; !active {
			_ = os.RemoveAll(filepath.Join(root, entry.Name()))
		}
	}
}

type previewOpenResult struct {
	ID     string   `json:"id"`
	Kind   string   `json:"kind"`
	Layout string   `json:"layout,omitempty"`
	Pages  int      `json:"pages"`
	Aspect float64  `json:"aspect"`
	Name   string   `json:"name"`
	Sheets []string `json:"sheets,omitempty"`
}

func previewExt(name string) string {
	return strings.ToLower(filepath.Ext(strings.TrimSpace(name)))
}

func previewPageKind(ext string) string {
	switch ext {
	case ".pdf":
		return "pdf"
	case ".docx", ".docm", ".dotx", ".dotm", ".pptx", ".pptm", ".potx", ".potm", ".ppsx", ".ppsm",
		".xlsx", ".xlsm", ".xltx", ".xltm":
		return "book"
	case ".epub", ".mobi", ".azw3", ".fb2", ".chm":
		return "book"
	default:
		return ""
	}
}

func previewTextExt(ext string) bool {
	switch ext {
	case ".txt", ".text", ".md", ".markdown", ".mdx", ".csv", ".tsv", ".xml", ".json", ".jsonl", ".ndjson",
		".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg", ".log", ".properties", ".env",
		".html", ".htm", ".xhtml", ".css", ".scss", ".less",
		".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte",
		".py", ".go", ".java", ".kt", ".kts", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs",
		".rs", ".rb", ".php", ".swift", ".sh", ".bash", ".zsh", ".bat", ".cmd", ".ps1", ".sql",
		".srt", ".vtt", ".ass", ".lrc", ".tex", ".diff", ".patch":
		return true
	}
	return false
}

func previewLegacyKind(ext string) bool {
	switch ext {
	case ".doc", ".dot", ".ppt", ".pps", ".pot", ".xls", ".xlt":
		return true
	}
	return false
}

func previewCloseSession(sess *previewSession) {
	if sess == nil {
		return
	}
	sess.mu.Lock()
	sess.closed = true
	if sess.pdf != nil {
		_ = sess.pdf.Close()
		sess.pdf = nil
	}
	if sess.book != nil {
		_ = sess.book.Close()
		sess.book = nil
	}
	dir := sess.dir
	sess.dir = ""
	sess.mu.Unlock()
	if dir != "" {
		_ = os.RemoveAll(dir)
	}
	// 关闭预览后尽快把渲染缓存占用的堆内存归还系统
	debug.FreeOSMemory()
}

func previewDropSessionLocked(id string) {
	sess := previewSessions[id]
	if sess == nil {
		return
	}
	delete(previewSessions, id)
	go previewCloseSession(sess)
}

func previewPruneLocked(now time.Time) {
	for id, sess := range previewSessions {
		if now.Sub(sess.updated) > previewSessionTTL {
			delete(previewSessions, id)
			go previewCloseSession(sess)
		}
	}
	for len(previewSessions) >= maxPreviewSessions {
		var oldestID string
		var oldest time.Time
		for id, sess := range previewSessions {
			if oldestID == "" || sess.updated.Before(oldest) {
				oldestID = id
				oldest = sess.updated
			}
		}
		if oldestID == "" {
			break
		}
		previewDropSessionLocked(oldestID)
	}
}

func (s *runtimeBridgeState) PreviewOpen(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if rec := recover(); rec != nil {
			nativeLogf("preview", "open panic: %v", rec)
			previewWriteJSON(w, http.StatusInternalServerError, map[string]any{"error": "无法解析该文档"})
		}
	}()
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !appRequestAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	setAllowedCORS(w, r, appOriginAllowed)
	displayName := strings.TrimSpace(r.URL.Query().Get("name"))
	if displayName == "" {
		displayName = "file"
	}
	ext := previewExt(displayName)
	docKind := previewPageKind(ext)
	legacy := previewLegacyKind(ext)
	textKind := previewTextExt(ext)
	if docKind == "" && !legacy && !textKind {
		previewWriteJSON(w, http.StatusUnsupportedMediaType, map[string]any{"error": "unsupported"})
		return
	}
	id := fmt.Sprintf("%d-%d", time.Now().UnixNano(), previewSeq.Add(1))
	dir := filepath.Join(userDataDir(), "preview", id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		previewWriteJSON(w, http.StatusInternalServerError, map[string]any{"error": "无法创建预览缓存"})
		return
	}
	safeExt := ext
	if len(safeExt) > 12 {
		safeExt = ""
	}
	path := filepath.Join(dir, "source"+safeExt)
	f, err := os.Create(path)
	if err != nil {
		_ = os.RemoveAll(dir)
		previewWriteJSON(w, http.StatusInternalServerError, map[string]any{"error": "无法保存预览文件"})
		return
	}
	n, copyErr := io.Copy(f, io.LimitReader(r.Body, maxPreviewUploadBytes+1))
	closeErr := f.Close()
	_ = r.Body.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.RemoveAll(dir)
		previewWriteJSON(w, http.StatusInternalServerError, map[string]any{"error": "读取文件失败"})
		return
	}
	if n > maxPreviewUploadBytes {
		_ = os.RemoveAll(dir)
		previewWriteJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "文件过大，暂不支持预览"})
		return
	}
	if n == 0 {
		_ = os.RemoveAll(dir)
		previewWriteJSON(w, http.StatusBadRequest, map[string]any{"error": "文件为空"})
		return
	}

	sess := &previewSession{
		id:      id,
		name:    displayName,
		dir:     dir,
		path:    path,
		updated: time.Now(),
	}
	result := previewOpenResult{ID: id, Name: displayName}
	// 兼容误标扩展名的情况：OOXML 文件即使叫 .doc/.ppt/.xls 也按 OOXML 渲染
	if legacy {
		if head, rerr := previewReadHead(path, 4); rerr == nil && len(head) >= 4 && head[0] == 'P' && head[1] == 'K' {
			switch ext {
			case ".doc", ".dot":
				ext = ".docx"
				docKind = "book"
				legacy = false
			case ".ppt", ".pps", ".pot":
				ext = ".pptx"
				docKind = "book"
				legacy = false
			case ".xls", ".xlt":
				ext = ".xlsx"
				docKind = "book"
				legacy = false
			}
		}
	}
	if legacy {
		textPath, textErr := previewExtractLegacyText(path, dir)
		if textErr != nil {
			previewCloseSession(sess)
			previewWriteJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "无法解析该文档"})
			return
		}
		textRaw, _ := os.ReadFile(textPath)
		if ext == ".doc" || ext == ".dot" {
			sess.layout = "legacy"
			sess.legacyPages = previewPaginateLegacyDoc(string(textRaw))
			sess.pages = len(sess.legacyPages)
			sess.aspect = 595.0 / 842.0
			sess.kind = "pages"
			result.Kind = "pages"
			result.Layout = "legacy"
			result.Pages = sess.pages
			result.Aspect = sess.aspect
		} else {
			sess.kind = "text"
			sess.path = textPath
			result.Kind = "text"
		}
	} else if textKind && docKind == "" {
		sess.kind = "text"
		sess.path = path
		result.Kind = "text"
	} else {
		switch docKind {
		case "pdf":
			doc, openErr := foliopdf.Open(path)
			if openErr != nil || doc.NumPages() <= 0 {
				previewCloseSession(sess)
				previewWriteJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "无法打开该 PDF 文件"})
				return
			}
			sess.pdf = doc
			sess.pages = doc.NumPages()
		case "book":
			doc, openErr := foliohtml.Open(path)
			if openErr != nil || doc.NumPages() <= 0 {
				previewCloseSession(sess)
				previewWriteJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "无法打开该文档"})
				return
			}
			sess.book = doc
			sess.pages = doc.NumPages()
			if sess.pages <= 0 {
				previewCloseSession(sess)
				previewWriteJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "文档没有可预览的页面"})
				return
			}
			sess.layout = previewBookLayout(ext)
			sess.assets = previewBookAssets(doc)
			if sess.layout == "doc" {
				deco := previewExtractDocxDeco(path)
				sess.header = deco.Header
				sess.footer = deco.Footer
				sess.layout = "docpages"
				sess.kind = "pages"
				result.Kind = "pages"
				result.Layout = "docpages"
				result.Pages = sess.pages
			} else {
				result.Kind = "html"
				result.Layout = sess.layout
				result.Pages = sess.pages
				sess.kind = "html"
				if sess.layout == "sheet" {
					outline := doc.Outline()
					sheets := make([]string, 0, len(outline))
					for _, entry := range outline {
						name := strings.TrimSpace(entry.Title)
						if name == "" {
							name = fmt.Sprintf("Sheet %d", len(sheets)+1)
						}
						sheets = append(sheets, name)
					}
					if len(sheets) == 0 {
						for i := range doc.Spine() {
							sheets = append(sheets, fmt.Sprintf("Sheet %d", i+1))
						}
					}
					result.Sheets = sheets
				}
			}
		}
		if result.Kind != "html" && result.Kind != "text" {
			if sess.pages <= 0 {
				previewCloseSession(sess)
				previewWriteJSON(w, http.StatusUnprocessableEntity, map[string]any{"error": "文档没有可预览的页面"})
				return
			}
			// 首页宽高比，前端据此占位，避免懒加载时页面高度跳动
			if aspect, ok := previewPageAspect(sess, 0); ok {
				sess.aspect = aspect
			}
			sess.kind = "pages"
			result.Kind = "pages"
			result.Pages = sess.pages
			result.Aspect = sess.aspect
		}
	}
	previewMu.Lock()
	previewPruneLocked(time.Now())
	previewSessions[id] = sess
	previewMu.Unlock()
	previewWriteJSON(w, http.StatusOK, result)
}

func previewWriteJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	raw, _ := json.Marshal(value)
	_, _ = w.Write(raw)
}

func previewReadHead(path string, n int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, n)
	k, err := io.ReadFull(f, buf)
	if err != nil && err != io.ErrUnexpectedEOF && err != io.EOF {
		return nil, err
	}
	return buf[:k], nil
}

func previewExtractLegacyText(path, dir string) (string, error) {
	if head, rerr := previewReadHead(path, 64); rerr == nil {
		trimmed := bytes.TrimPrefix(bytes.TrimSpace(head), []byte{0xEF, 0xBB, 0xBF})
		trimmed = bytes.TrimSpace(trimmed)
		lower := bytes.ToLower(trimmed)
		isRTF := bytes.HasPrefix(trimmed, []byte("{\\rtf"))
		isMarkup := bytes.HasPrefix(lower, []byte("<!doctype html")) || bytes.HasPrefix(lower, []byte("<html")) || bytes.HasPrefix(lower, []byte("<?xml"))
		if isRTF || isMarkup {
			raw, err := os.ReadFile(path)
			if err != nil {
				return "", err
			}
			var text string
			raw = bytes.TrimPrefix(raw, []byte{0xEF, 0xBB, 0xBF})
			if isRTF {
				text = previewStripRTF(string(raw))
			} else {
				text = previewStripMarkup(string(raw))
			}
			textPath := filepath.Join(dir, "content.txt")
			if err := os.WriteFile(textPath, []byte(text), 0o644); err != nil {
				return "", err
			}
			return textPath, nil
		}
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	doc, err := gofastmsbin.Extract(ctx, f, info.Size(), &gofastcore.Options{
		Workers: 1,
		Images:  gofastcore.ImagesNone,
	})
	if err != nil {
		return "", err
	}
	text := doc.Text()
	textPath := filepath.Join(dir, "content.txt")
	if err := os.WriteFile(textPath, []byte(text), 0o644); err != nil {
		return "", err
	}
	return textPath, nil
}

func previewFindSession(id string) *previewSession {
	if id == "" {
		return nil
	}
	previewMu.Lock()
	sess := previewSessions[id]
	if sess != nil {
		sess.updated = time.Now()
	}
	previewMu.Unlock()
	return sess
}

func previewPageAspect(sess *previewSession, index int) (float64, bool) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	return previewPageAspectLocked(sess, index)
}

func previewPageAspectLocked(sess *previewSession, index int) (float64, bool) {
	var boundsW, boundsH float64
	if sess.pdf != nil {
		page, err := sess.pdf.Page(index)
		if err != nil {
			return 0, false
		}
		b := page.Bounds()
		boundsW = float64(b.X1 - b.X0)
		boundsH = float64(b.Y1 - b.Y0)
	} else if sess.book != nil {
		page, err := sess.book.Page(index)
		if err != nil {
			return 0, false
		}
		b := page.Bounds()
		boundsW = float64(b.X1 - b.X0)
		boundsH = float64(b.Y1 - b.Y0)
	} else {
		return 0, false
	}
	if boundsW <= 0 || boundsH <= 0 {
		return 0, false
	}
	return boundsW / boundsH, true
}

func previewRenderPage(sess *previewSession, index, targetWidth int) ([]byte, error) {
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed {
		return nil, fmt.Errorf("session closed")
	}
	if index < 0 || index >= sess.pages {
		return nil, fmt.Errorf("page out of range")
	}
	if targetWidth <= 0 {
		targetWidth = 1400
	}
	if targetWidth < 320 {
		targetWidth = 320
	}
	if targetWidth > previewMaxWidthPx {
		targetWidth = previewMaxWidthPx
	}
	cachePath := filepath.Join(sess.dir, fmt.Sprintf("page-%d-%d.jpg", index, targetWidth))
	if raw, err := os.ReadFile(cachePath); err == nil && len(raw) > 0 {
		return raw, nil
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
		img, err := page.ImageDPI(previewDPI(pageW, pageH, targetWidth))
		if err != nil {
			return nil, err
		}
		return previewEncodePage(img, cachePath)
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
		img, err := page.ImageDPI(previewDPI(bw, bh, targetWidth))
		if err != nil {
			return nil, err
		}
		return previewEncodePage(img, cachePath)
	}
	return nil, fmt.Errorf("no document")
}

func previewDPI(boundsW, boundsH float64, targetWidth int) float64 {
	// bounds 单位为点（72dpi），先按目标宽度换算 DPI，再限制最长边像素
	dpi := float64(targetWidth) * 72 / boundsW
	if longPx := boundsH * dpi / 72; longPx > previewMaxSidePx {
		dpi *= previewMaxSidePx / longPx
	}
	if longPx := boundsW * dpi / 72; longPx > previewMaxSidePx {
		dpi *= previewMaxSidePx / longPx
	}
	if dpi < 36 {
		dpi = 36
	}
	return dpi
}

func previewEncodePage(img *image.RGBA, cachePath string) ([]byte, error) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 82}); err != nil {
		return nil, err
	}
	raw := buf.Bytes()
	tmp := cachePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err == nil {
		_ = os.Rename(tmp, cachePath)
	}
	return raw, nil
}

func (s *runtimeBridgeState) PreviewPage(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if rec := recover(); rec != nil {
			nativeLogf("preview", "page panic: %v", rec)
			http.Error(w, "render failed", http.StatusInternalServerError)
		}
	}()
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !appRequestAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	setAllowedCORS(w, r, appOriginAllowed)
	q := r.URL.Query()
	sess := previewFindSession(q.Get("id"))
	if sess == nil {
		http.NotFound(w, r)
		return
	}
	page, err := strconv.Atoi(q.Get("page"))
	if err != nil {
		http.Error(w, "bad page", http.StatusBadRequest)
		return
	}
	if sess.layout == "docpages" || sess.layout == "legacy" {
		sess.mu.Lock()
		if sess.closed {
			sess.mu.Unlock()
			http.NotFound(w, r)
			return
		}
		var raw []byte
		if sess.layout == "docpages" {
			raw, err = previewDocxSVG(sess, page)
		} else {
			raw, err = previewLegacyDocSVG(sess, page)
		}
		sess.mu.Unlock()
		if err != nil {
			http.Error(w, "render failed", http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "private, max-age=600")
		w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
		return
	}
	width, _ := strconv.Atoi(q.Get("w"))
	raw, err := previewRenderPage(sess, page, width)
	if err != nil {
		http.Error(w, "render failed", http.StatusUnprocessableEntity)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, max-age=600")
	w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (s *runtimeBridgeState) PreviewContent(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if rec := recover(); rec != nil {
			nativeLogf("preview", "content panic: %v", rec)
			http.Error(w, "content failed", http.StatusInternalServerError)
		}
	}()
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !appRequestAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	setAllowedCORS(w, r, appOriginAllowed)
	sess := previewFindSession(r.URL.Query().Get("id"))
	if sess == nil {
		http.NotFound(w, r)
		return
	}
	if sess.kind == "text" {
		raw, err := os.ReadFile(sess.path)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(raw)
		return
	}
	// pages 文档可下载纯文本（用于后续复制/检索）：逐页摘取
	var sb strings.Builder
	sess.mu.Lock()
	if sess.closed {
		sess.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	defer sess.mu.Unlock()
	if len(sess.legacyPages) > 0 {
		for _, page := range sess.legacyPages {
			sb.WriteString(page)
			sb.WriteString("\n\n")
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = io.WriteString(w, sb.String())
		return
	}
	for i := 0; i < sess.pages && sb.Len() < 2<<20; i++ {
		if sess.pdf != nil {
			if page, err := sess.pdf.Page(i); err == nil {
				if text, err := page.Text(); err == nil {
					sb.WriteString(text)
					sb.WriteString("\n\n")
				}
			}
		} else if sess.book != nil {
			if page, err := sess.book.Page(i); err == nil {
				if text, err := page.Text(); err == nil {
					sb.WriteString(text)
					sb.WriteString("\n\n")
				}
			}
		}
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.WriteString(w, sb.String())
}

func (s *runtimeBridgeState) PreviewClose(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !appRequestAllowed(r) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	setAllowedCORS(w, r, appOriginAllowed)
	id := r.URL.Query().Get("id")
	if id == "" && r.Body != nil {
		if raw, err := io.ReadAll(io.LimitReader(r.Body, 512)); err == nil {
			id, _ = url.QueryUnescape(strings.TrimSpace(string(raw)))
		}
	}
	previewMu.Lock()
	previewDropSessionLocked(id)
	previewMu.Unlock()
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = io.WriteString(w, `{"ok":true}`)
}
