package main

import (
	"bytes"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	foliohtml "github.com/gen2brain/folio/html"
	xhtml "golang.org/x/net/html"
)

var previewCSSURLRe = regexp.MustCompile(`(?i)url\(\s*(['"]?)([^'")]+)(['"]?)\s*\)`)
var previewCSSImportRe = regexp.MustCompile(`(?is)@import[[:space:]]+(?:url\([^)]*\)|"[^"]*"|'[^']*')[^;]*;?`)
var previewCSSCloseStyleRe = regexp.MustCompile(`(?i)</style`)

func previewBookLayout(ext string) string {
	switch ext {
	case ".pptx", ".pptm", ".potx", ".potm", ".ppsx", ".ppsm":
		return "slides"
	case ".xlsx", ".xlsm", ".xltx", ".xltm":
		return "sheet"
	case ".epub", ".mobi", ".azw3", ".fb2", ".chm":
		return "epub"
	default:
		return "doc"
	}
}

func previewBookAssets(doc *foliohtml.Document) map[string]string {
	assets := map[string]string{}
	for _, item := range doc.Manifest() {
		mimeType := strings.TrimSpace(item.Type)
		if mimeType == "" {
			mimeType = previewMimeForPath(item.Path)
		}
		assets[item.Path] = mimeType
	}
	return assets
}

func previewMimeForPath(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	switch ext {
	case ".css":
		return "text/css; charset=utf-8"
	case ".xhtml", ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".ttf":
		return "font/ttf"
	case ".otf":
		return "font/otf"
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return m
	}
	return mimeForName(name)
}

func previewAssetURL(id, assetPath string) string {
	return "https://bridge.localhost/preview/asset?id=" + url.QueryEscape(id) + "&path=" + url.QueryEscape(assetPath)
}

func previewResolveAssetPath(basePath, ref string) (string, bool) {
	ref = strings.TrimSpace(ref)
	if ref == "" || strings.HasPrefix(ref, "#") {
		return "", false
	}
	lower := strings.ToLower(ref)
	if strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "http://") ||
		strings.HasPrefix(lower, "https://") || strings.HasPrefix(lower, "//") ||
		strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "blob:") {
		return "", false
	}
	if unescaped, err := url.PathUnescape(ref); err == nil {
		ref = unescaped
	}
	ref = strings.SplitN(ref, "#", 2)[0]
	ref = strings.SplitN(ref, "?", 2)[0]
	if ref == "" {
		return "", false
	}
	if strings.HasPrefix(ref, "/") {
		ref = strings.TrimPrefix(ref, "/")
	} else {
		ref = path.Join(path.Dir(basePath), ref)
	}
	ref = path.Clean(ref)
	if ref == "." || ref == "" || ref == ".." || strings.HasPrefix(ref, "../") {
		return "", false
	}
	return ref, true
}

func previewRewriteCSS(css, cssPath, id string) string {
	css = previewCSSImportRe.ReplaceAllString(css, "")
	out := previewCSSURLRe.ReplaceAllStringFunc(css, func(match string) string {
		parts := previewCSSURLRe.FindStringSubmatch(match)
		if len(parts) < 3 {
			return match
		}
		ref := strings.TrimSpace(parts[2])
		lower := strings.ToLower(ref)
		if strings.HasPrefix(lower, "data:") {
			return match
		}
		if resolved, ok := previewResolveAssetPath(cssPath, ref); ok {
			return `url("` + previewAssetURL(id, resolved) + `")`
		}
		// 外链字体/图片不加载，避免预览文档主动访问外部网络
		return `url("")`
	})
	return previewCSSCloseStyleRe.ReplaceAllString(out, `<\/style`)
}

func previewDropTag(tag string) bool {
	switch tag {
	case "script", "iframe", "frame", "frameset", "object", "embed", "applet",
		"form", "input", "button", "select", "textarea", "base", "link", "meta",
		"audio", "video", "source", "track":
		return true
	}
	return false
}

func previewSanitizeNode(node *xhtml.Node, basePath, id string) {
	if node.Type == xhtml.TextNode {
		return
	}
	if node.Type == xhtml.ElementNode {
		tag := strings.ToLower(node.Data)
		attrs := node.Attr[:0]
		for _, attr := range node.Attr {
			key := strings.ToLower(attr.Key)
			if strings.HasPrefix(key, "on") || key == "srcdoc" || key == "formaction" || key == "srcset" || key == "imagesrcset" {
				continue
			}
			if key == "style" {
				attr.Val = previewRewriteCSS(attr.Val, basePath, id)
				attrs = append(attrs, attr)
				continue
			}
			isResource := key == "src" || key == "poster" || key == "data" ||
				(key == "href" && (attr.Namespace == "xlink" || tag == "image" || tag == "use"))
			if isResource {
				lower := strings.ToLower(strings.TrimSpace(attr.Val))
				if strings.HasPrefix(lower, "data:image/") || strings.HasPrefix(lower, "data:font/") {
					attrs = append(attrs, attr)
					continue
				}
				if resolved, ok := previewResolveAssetPath(basePath, attr.Val); ok {
					attr.Val = previewAssetURL(id, resolved)
					attrs = append(attrs, attr)
				}
				continue
			}
			if key == "href" {
				// 文档内链接不跳转，避免预览 iframe 被带离当前页面
				continue
			}
			attrs = append(attrs, attr)
		}
		node.Attr = attrs
		if tag == "style" && node.FirstChild != nil && node.FirstChild.Type == xhtml.TextNode {
			node.FirstChild.Data = previewRewriteCSS(node.FirstChild.Data, basePath, id)
		}
		if tag == "img" {
			node.Attr = previewSetAttr(node.Attr, "loading", "lazy")
			node.Attr = previewSetAttr(node.Attr, "decoding", "async")
		}
	}
	for child := node.FirstChild; child != nil; {
		next := child.NextSibling
		if child.Type == xhtml.ElementNode && previewDropTag(strings.ToLower(child.Data)) {
			node.RemoveChild(child)
		} else {
			previewSanitizeNode(child, basePath, id)
		}
		child = next
	}
}

func previewSetAttr(attrs []xhtml.Attribute, key, value string) []xhtml.Attribute {
	for i := range attrs {
		if strings.ToLower(attrs[i].Key) == key {
			attrs[i].Val = value
			return attrs
		}
	}
	return append(attrs, xhtml.Attribute{Key: key, Val: value})
}

func previewFindBody(node *xhtml.Node) *xhtml.Node {
	if node.Type == xhtml.ElementNode && strings.ToLower(node.Data) == "body" {
		return node
	}
	for child := node.FirstChild; child != nil; child = child.NextSibling {
		if found := previewFindBody(child); found != nil {
			return found
		}
	}
	return nil
}

func previewBuildBookDoc(sess *previewSession, baseWidth, sheet int) ([]byte, error) {
	if sess.book == nil {
		return nil, fmt.Errorf("not a book")
	}
	if baseWidth < 240 {
		baseWidth = 240
	}
	if baseWidth > 1600 {
		baseWidth = 1600
	}
	if sess.layout != "sheet" {
		sheet = 0
	}
	if sheet < 0 {
		sheet = 0
	}
	cachePath := filepath.Join(sess.dir, fmt.Sprintf("doc-%d-s%d.html", baseWidth, sheet))
	if raw, err := os.ReadFile(cachePath); err == nil && len(raw) > 0 {
		return raw, nil
	}

	var css strings.Builder
	seenCSS := map[string]bool{}
	for _, item := range sess.book.Manifest() {
		if !strings.Contains(strings.ToLower(item.Type), "css") && !strings.HasSuffix(strings.ToLower(item.Path), ".css") {
			continue
		}
		if seenCSS[item.Path] {
			continue
		}
		seenCSS[item.Path] = true
		raw, err := sess.book.Read(item.Path)
		if err != nil {
			continue
		}
		rewritten := previewRewriteCSS(string(raw), item.Path, sess.id)
		css.WriteString(rewritten)
		css.WriteString("\n")
	}

	var body strings.Builder
	spine := sess.book.Spine()
	if sess.layout == "sheet" && len(spine) > 0 {
		if sheet >= len(spine) {
			sheet = 0
		}
		spine = spine[sheet : sheet+1]
	}
	for _, item := range spine {
		raw, err := sess.book.Read(item.Path)
		if err != nil || len(raw) == 0 {
			continue
		}
		docNode, err := xhtml.Parse(bytes.NewReader(raw))
		if err != nil {
			continue
		}
		bodyNode := previewFindBody(docNode)
		if bodyNode == nil {
			continue
		}
		previewSanitizeNode(bodyNode, item.Path, sess.id)
		body.WriteString(`<section class="ds-doc-part" data-part="`)
		body.WriteString(xhtml.EscapeString(item.Path))
		body.WriteString(`">`)
		for child := bodyNode.FirstChild; child != nil; child = child.NextSibling {
			if err := xhtml.Render(&body, child); err != nil {
				continue
			}
		}
		body.WriteString(`</section>`)
	}

	var extra strings.Builder
	sharedCSS := "strong,b{font-weight:700 !important}em,i{font-style:italic !important}u{text-decoration:underline !important}sup,sub{font-size:75% !important}"
	switch sess.layout {
	case "slides":
		// Slide fitting is computed in the viewer from the real iframe viewport,
		// so 100% always fits width and height and stays centered.
		extra.WriteString(".ds-doc-part{margin:0 0 14px;padding:0;overflow:hidden}" +
			".slide{margin:0 !important;page-break-after:auto !important;overflow:hidden}" +
			".slide img{max-width:none !important;height:auto !important}")
	case "sheet":
		extra.WriteString(".ds-doc-part{margin:0;padding:0;max-width:none}" +
			".xlsx-grid{border-collapse:collapse;border-spacing:0;table-layout:fixed;width:max-content;max-width:none;background:#fff;font-family:sans-serif}" +
			".xlsx-grid th.xlsx-col,.xlsx-grid th.xlsx-row,.xlsx-grid th.xlsx-corner{position:sticky;background:#f3f3f3;color:#555;font-size:11px;font-weight:500;text-align:center;padding:0;border:1px solid #d4d4d4;box-sizing:border-box;z-index:2;white-space:nowrap;word-break:normal;overflow-wrap:normal}" +
			".xlsx-grid th.xlsx-col{top:0;height:22px}" +
			".xlsx-grid th.xlsx-row{left:0;width:44px;min-width:44px;max-width:44px;height:24px;z-index:1}" +
			".xlsx-grid th.xlsx-corner{top:0;left:0;width:44px;min-width:44px;max-width:44px;height:22px;z-index:3}" +
			".xlsx-grid td{border:1px solid #e1e1e1;padding:2px 5px;height:24px;box-sizing:border-box;overflow:hidden;white-space:pre-wrap;word-break:break-word;vertical-align:middle;font-size:12px;min-width:0}")
	default:
		extra.WriteString(".ds-doc-part{margin:0 0 20px;padding:32px 28px;box-sizing:border-box;content-visibility:auto;contain-intrinsic-size:auto 1200px}" +
			".ds-doc-part table{border-collapse:collapse;max-width:100%}" +
			".ds-doc-part td,.ds-doc-part th{border:1px solid #999;padding:3px 5px;vertical-align:top}")
	}

	var out bytes.Buffer
	out.WriteString(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`)
	out.WriteString(`<style>html,body{margin:0;padding:0;background:#fff;color:#111;-webkit-text-size-adjust:none}::-webkit-scrollbar{width:0;height:0}</style>`)
	out.WriteString(`<style>`)
	out.WriteString(css.String())
	out.WriteString(`</style><style>`)
	out.WriteString(`html{overflow:auto}body{word-break:break-word;overflow-wrap:anywhere;font-synthesis:weight style}.ds-doc-part{box-sizing:border-box;max-width:100%}.ds-doc-part img{max-width:100%;height:auto}`)
	out.WriteString(sharedCSS)
	out.WriteString(extra.String())
	out.WriteString(`</style></head><body>`)
	out.WriteString(body.String())
	out.WriteString(`</body></html>`)
	result := out.Bytes()
	tmp := cachePath + ".tmp"
	if err := os.WriteFile(tmp, result, 0o644); err == nil {
		_ = os.Rename(tmp, cachePath)
	}
	return result, nil
}

func (s *runtimeBridgeState) PreviewDoc(w http.ResponseWriter, r *http.Request) {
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
	width, _ := strconv.Atoi(r.URL.Query().Get("w"))
	sheet, _ := strconv.Atoi(r.URL.Query().Get("sheet"))
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed || sess.book == nil {
		http.NotFound(w, r)
		return
	}
	raw, err := previewBuildBookDoc(sess, width, sheet)
	if err != nil {
		http.Error(w, "build failed", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func (s *runtimeBridgeState) PreviewAsset(w http.ResponseWriter, r *http.Request) {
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
	assetPath := r.URL.Query().Get("path")
	sess.mu.Lock()
	defer sess.mu.Unlock()
	if sess.closed || sess.book == nil {
		http.NotFound(w, r)
		return
	}
	mimeType, ok := sess.assets[assetPath]
	if !ok {
		http.NotFound(w, r)
		return
	}
	raw, err := sess.book.Read(assetPath)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if mimeType == "" {
		mimeType = previewMimeForPath(assetPath)
	}
	w.Header().Set("Content-Type", mimeType)
	w.Header().Set("Cache-Control", "private, max-age=600")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}
