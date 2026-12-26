package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	stdhtml "html"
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

type previewSheetCell struct {
	C  int    `json:"c"`
	T  string `json:"t,omitempty"`
	CS int    `json:"cs,omitempty"`
	RS int    `json:"rs,omitempty"`
	S  string `json:"s,omitempty"`
}

type previewSheetData struct {
	Cols   int                  `json:"cols"`
	Merged bool                 `json:"m,omitempty"`
	Widths []float32            `json:"w"`
	Names  []string             `json:"n"`
	Rows   [][]previewSheetCell `json:"r"`
}

func previewSheetNodeText(n *xhtml.Node) string {
	var b strings.Builder
	var walk func(*xhtml.Node)
	walk = func(x *xhtml.Node) {
		if x.Type == xhtml.TextNode {
			b.WriteString(x.Data)
		}
		for c := x.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(n)
	return b.String()
}

func previewSheetNodeAttr(n *xhtml.Node, key string) string {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, key) {
			return a.Val
		}
	}
	return ""
}

func previewSheetHasClass(n *xhtml.Node, class string) bool {
	for _, f := range strings.Fields(previewSheetNodeAttr(n, "class")) {
		if f == class {
			return true
		}
	}
	return false
}

func previewSheetFind(n *xhtml.Node, match func(*xhtml.Node) bool) *xhtml.Node {
	if n.Type == xhtml.ElementNode && match(n) {
		return n
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if got := previewSheetFind(c, match); got != nil {
			return got
		}
	}
	return nil
}

func previewParseColWidth(style string) float32 {
	idx := strings.Index(strings.ToLower(style), "width:")
	if idx < 0 {
		return 0
	}
	rest := strings.TrimSpace(style[idx+len("width:"):])
	end := 0
	for end < len(rest) && ((rest[end] >= '0' && rest[end] <= '9') || rest[end] == '.') {
		end++
	}
	if end == 0 {
		return 0
	}
	v, err := strconv.ParseFloat(rest[:end], 32)
	if err != nil || v <= 0 {
		return 0
	}
	return float32(v)
}

func previewXlsxColName(index int) string {
	n := index + 1
	var out []byte
	for n > 0 {
		n--
		out = append([]byte{byte('A' + n%26)}, out...)
		n /= 26
	}
	return string(out)
}

// previewBuildSheetVirtualHTML turns the folio XLSX sheet table into a row-virtualized
// document: only visible rows are in the DOM, so large sheets stay smooth in WebView.
func previewBuildSheetVirtualHTML(sess *previewSession, baseWidth, sheet int) ([]byte, error) {
	if baseWidth < 240 {
		baseWidth = 240
	}
	if baseWidth > 1600 {
		baseWidth = 1600
	}
	if sheet < 0 {
		sheet = 0
	}
	spine := sess.book.Spine()
	if len(spine) > 0 {
		if sheet >= len(spine) {
			sheet = 0
		}
		spine = spine[sheet : sheet+1]
	}
	if len(spine) == 0 {
		return nil, fmt.Errorf("no sheet")
	}
	raw, err := sess.book.Read(spine[0].Path)
	if err != nil {
		return nil, err
	}
	docNode, err := xhtml.Parse(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	table := previewSheetFind(docNode, func(n *xhtml.Node) bool {
		return strings.EqualFold(n.Data, "table") && previewSheetHasClass(n, "xlsx-grid")
	})
	if table == nil {
		return nil, fmt.Errorf("sheet table not found")
	}
	var data previewSheetData
	if cg := previewSheetFind(table, func(n *xhtml.Node) bool { return strings.EqualFold(n.Data, "colgroup") }); cg != nil {
		for c := cg.FirstChild; c != nil; c = c.NextSibling {
			if c.Type == xhtml.ElementNode && strings.EqualFold(c.Data, "col") {
				w := previewParseColWidth(previewSheetNodeAttr(c, "style"))
				if w <= 0 {
					if len(data.Widths) == 0 {
						w = 44
					} else {
						w = 72
					}
				}
				data.Widths = append(data.Widths, w)
			}
		}
	}
	if len(data.Widths) == 0 {
		data.Widths = []float32{44}
	}
	data.Cols = len(data.Widths) - 1
	var names []string
	if head := previewSheetFind(table, func(n *xhtml.Node) bool { return strings.EqualFold(n.Data, "thead") }); head != nil {
		previewSheetFind(head, func(n *xhtml.Node) bool {
			if !strings.EqualFold(n.Data, "th") || !previewSheetHasClass(n, "xlsx-col") {
				return false
			}
			names = append(names, strings.TrimSpace(previewSheetNodeText(n)))
			return false
		})
	}
	for len(names) <= data.Cols {
		names = append(names, previewXlsxColName(len(names)))
	}
	if len(names) > data.Cols {
		names = names[:data.Cols]
	}
	data.Names = names
	if data.Cols < 1 {
		data.Cols = 1
		data.Widths = append(data.Widths, 72)
		data.Names = []string{"A"}
	}
	if body := previewSheetFind(table, func(n *xhtml.Node) bool { return strings.EqualFold(n.Data, "tbody") }); body != nil {
		occupiedUntil := map[int]int{}
		rowIdx := 0
		for tr := body.FirstChild; tr != nil; tr = tr.NextSibling {
			if tr.Type != xhtml.ElementNode || !strings.EqualFold(tr.Data, "tr") {
				continue
			}
			var cells []previewSheetCell
			col := 0
			for td := tr.FirstChild; td != nil; td = td.NextSibling {
				if td.Type != xhtml.ElementNode || !strings.EqualFold(td.Data, "td") {
					continue
				}
				for col < data.Cols && occupiedUntil[col] > rowIdx {
					col++
				}
				if col >= data.Cols {
					break
				}
				cs, _ := strconv.Atoi(previewSheetNodeAttr(td, "colspan"))
				if cs < 1 {
					cs = 1
				}
				rs, _ := strconv.Atoi(previewSheetNodeAttr(td, "rowspan"))
				if rs < 1 {
					rs = 1
				}
				if col+cs > data.Cols {
					cs = data.Cols - col
				}
				text := previewSheetNodeText(td)
				style := strings.TrimSpace(previewSheetNodeAttr(td, "style"))
				if strings.TrimSpace(text) != "" || style != "" || cs > 1 || rs > 1 {
					if cs > 1 || rs > 1 {
						data.Merged = true
					}
					cell := previewSheetCell{C: col, T: text, S: style}
					if cs > 1 {
						cell.CS = cs
					}
					if rs > 1 {
						cell.RS = rs
						for k := 0; k < cs; k++ {
							occupiedUntil[col+k] = rowIdx + rs
						}
					}
					cells = append(cells, cell)
				}
				col += cs
			}
			data.Rows = append(data.Rows, cells)
			rowIdx++
		}
	}
	if len(data.Rows) == 0 {
		data.Rows = [][]previewSheetCell{{}}
	}
	payload, err := json.Marshal(data)
	if err != nil {
		return nil, err
	}
	colgroup := `<colgroup><col style="width:` + strconv.FormatFloat(float64(data.Widths[0]), 'f', -1, 32) + `px"/>`
	for i := 1; i < len(data.Widths); i++ {
		colgroup += `<col style="width:` + strconv.FormatFloat(float64(data.Widths[i]), 'f', -1, 32) + `px"/>`
	}
	colgroup += `</colgroup>`
	topInner := `<div class="hcell" style="width:` + strconv.FormatFloat(float64(data.Widths[0]), 'f', -1, 32) + `px"></div>`
	for i, name := range data.Names {
		w := float32(72)
		if i+1 < len(data.Widths) {
			w = data.Widths[i+1]
		}
		topInner += `<div class="hcell" style="width:` + strconv.FormatFloat(float64(w), 'f', -1, 32) + `px">` + stdhtml.EscapeString(name) + `</div>`
	}
	var out strings.Builder
	out.WriteString(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`)
	out.WriteString(`<style>
html,body{margin:0;padding:0;background:#fff;color:#111;-webkit-text-size-adjust:none}
::-webkit-scrollbar{width:0;height:0}
table.xlsx-grid{border-collapse:separate;border-spacing:0;table-layout:fixed;width:max-content;max-width:none;background:#fff;font-family:sans-serif;margin:0}
.xlsx-grid td,.xlsx-grid th.xlsx-row{box-sizing:border-box;border:0;border-right:1px solid #e1e1e1;border-bottom:1px solid #e1e1e1;padding:0 5px;height:24px;line-height:23px;font-size:12px;overflow:hidden;white-space:nowrap !important;word-break:normal;vertical-align:middle;min-width:0}
.xlsx-grid th.xlsx-row{background:#f3f3f3;color:#555;font-size:11px;font-weight:500;text-align:center;border-color:#d4d4d4;padding:0;width:44px}
.xlsx-grid tr.sp td{padding:0 !important;border:0 !important;background:transparent !important;line-height:0 !important;font-size:0 !important}
#sheet-hud{position:fixed;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:60;overflow:hidden}
.hdr{position:fixed;overflow:hidden;background:transparent;box-sizing:border-box;pointer-events:none}
.hdr-top{left:0;top:0;z-index:3}
.hdr-left{left:0;top:0;z-index:2}
.hdr-corner{position:fixed;left:0;top:0;background:#f3f3f3;border-right:1px solid #d4d4d4;border-bottom:1px solid #d4d4d4;box-sizing:border-box;z-index:4}
.hdr-in{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.hcell{box-sizing:border-box;border-right:1px solid #d4d4d4;border-bottom:1px solid #d4d4d4;background:#f3f3f3;color:#555;font-size:11px;font-weight:500;text-align:center;overflow:hidden;white-space:nowrap}
.hdr-top-in{display:flex;height:22px}
.hdr-top-in .hcell{height:22px;line-height:21px;flex:0 0 auto}
.hdr-left-in{width:44px}
.hdr-left-in .hcell{position:absolute;left:0;width:44px;height:24px;line-height:23px}
</style></head><body><div id="sheet-grid"><table id="grid" class="xlsx-grid">`)
	out.WriteString(colgroup)
	out.WriteString(`<tbody id="tbody"></tbody></table></div>`)
	out.WriteString(`<div id="sheet-hud">`)
	out.WriteString(`<div id="hdr-top" class="hdr hdr-top"><div id="hdr-top-in" class="hdr-in hdr-top-in">`)
	out.WriteString(topInner)
	out.WriteString(`</div></div>`)
	out.WriteString(`<div id="hdr-left" class="hdr hdr-left"><div id="hdr-left-in" class="hdr-in hdr-left-in"></div></div>`)
	out.WriteString(`<div id="hdr-corner" class="hdr-corner"></div>`)
	out.WriteString(`</div>`)
	out.WriteString(`<script type="application/json" id="sheet-data">`)
	out.Write(payload)
	out.WriteString(`</script>`)
	out.WriteString(`<script>
(function(){
var D=JSON.parse(document.getElementById('sheet-data').textContent);
var ROW_H=24,HEAD_H=22,ROW_OVER=10,COL_OVER=5;
var tbody=document.getElementById('tbody');
var hdrTop=document.getElementById('hdr-top');
var hdrTopIn=document.getElementById('hdr-top-in');
var hdrLeft=document.getElementById('hdr-left');
var hdrLeftIn=document.getElementById('hdr-left-in');
var hdrCorner=document.getElementById('hdr-corner');
var totalRows=D.r.length;
var cover=[];
for(var i=0;i<totalRows;i++)cover[i]=i;
for(var r=0;r<totalRows;r++){
 var cells=D.r[r]||[];
 for(var k=0;k<cells.length;k++){
  var c=cells[k];
  var rs=c.rs||1;
  if(rs>1){
   var end=Math.min(totalRows-1,r+rs-1);
   for(var j=r+1;j<=end;j++){if(r<cover[j])cover[j]=r;}
  }
 }
}
var colX=[];
(function(){var x=0;for(var i=0;i<D.w.length;i++){colX.push(x);x+=D.w[i];}colX.push(x);})();
var scale=1,lastStart=-1,lastEnd=-1,lastC0=-1,lastC1=-1,raf=0,zooming=false,zoomTimer=0;
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function attr(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function spacer(h){return h>0?'<tr class="sp"><td colspan="'+(D.cols+1)+'" style="height:'+h+'px"></td></tr>':'';}
function cellHtml(c){
 var cs=c.cs||1,rs=c.rs||1;
 var html='<td';
 if(cs>1)html+=' colspan="'+cs+'"';
 if(rs>1)html+=' rowspan="'+rs+'"';
 if(c.s)html+=' style="'+attr(c.s)+'"';
 return html+'>'+esc(c.t||'')+'</td>';
}
function rowHtml(r,c0,c1,simple){
 var cells=D.r[r]||[];
 var html='<tr><th class="xlsx-row">'+(r+1)+'</th>';
 if(simple){
  if(c0>0)html+='<td colspan="'+c0+'"></td>';
  var cursor=c0;
  for(var i=0;i<cells.length;i++){
   var c=cells[i];
   if(c.c<c0)continue;
   if(c.c>c1)break;
   if(c.c>cursor)html+='<td colspan="'+(c.c-cursor)+'"></td>';
   html+=cellHtml(c);
   cursor=c.c+1;
  }
  if(cursor<=c1)html+='<td colspan="'+(c1+1-cursor)+'"></td>';
  if(c1+1<D.cols)html+='<td colspan="'+(D.cols-1-c1)+'"></td>';
  return html+'</tr>';
 }
 var col=0;
 for(var i=0;i<cells.length;i++){
  var c=cells[i];
  if(c.c>col){html+='<td colspan="'+(c.c-col)+'"></td>';col=c.c;}
  html+=cellHtml(c);
  col=(c.c||0)+(c.cs||1);
 }
 if(col<D.cols)html+='<td colspan="'+(D.cols-col)+'"></td>';
 return html+'</tr>';
}
function applyHeaders(){
 var doc=document.documentElement;
 var scrollX=window.pageXOffset||doc.scrollLeft||0;
 var scrollY=window.pageYOffset||doc.scrollTop||0;
 var cw=44*scale, hh=HEAD_H*scale;
 var totalW=colX[colX.length-1];
 var totalH=HEAD_H+totalRows*ROW_H;
 hdrCorner.style.width=cw+'px';
 hdrCorner.style.height=hh+'px';
 hdrTop.style.width=(totalW*scale)+'px';
 hdrTop.style.height=hh+'px';
 hdrLeft.style.width=cw+'px';
 hdrLeft.style.height=(totalH*scale)+'px';
 hdrTopIn.style.transform='translate('+(-scrollX)+'px,0) scale('+scale+')';
 hdrLeftIn.style.transform='translate(0,'+(-scrollY)+'px) scale('+scale+')';
}
function render(force){
 if(zooming&&!force){applyHeaders();return;}
 var doc=document.documentElement;
 var scrollY=window.pageYOffset||doc.scrollTop||0;
 var scrollX=window.pageXOffset||doc.scrollLeft||0;
 var viewTop=scrollY/scale;
 var viewH=(window.innerHeight||doc.clientHeight||600)/scale;
 if(viewH<120)viewH=120;
 var first=Math.floor((viewTop-HEAD_H)/ROW_H)-ROW_OVER;
 var last=Math.ceil((viewTop+viewH-HEAD_H)/ROW_H)+ROW_OVER;
 if(first<0)first=0;
 if(last>totalRows-1)last=totalRows-1;
 if(last<first)last=first;
 var start=cover[first]||0;
 if(start<0)start=0;
 var simple=!D.m;
 var c0=0,c1=D.cols-1;
 if(simple){
  var viewLeft=scrollX/scale;
  var viewW=(window.innerWidth||doc.clientWidth||600)/scale;
  if(viewW<120)viewW=120;
  c0=D.cols-1;
  for(var x=0;x<D.cols;x++){
   if(colX[x+2]>viewLeft){c0=x;break;}
  }
  c1=0;
  for(var x=0;x<D.cols;x++){
   if(colX[x+1]<viewLeft+viewW)c1=x;
  }
  c0=Math.max(0,c0-COL_OVER);
  c1=Math.min(D.cols-1,c1+COL_OVER);
  if(c1<c0)c1=c0;
 }
 if(force||start!==lastStart||last!==lastEnd||c0!==lastC0||c1!==lastC1){
  lastStart=start;lastEnd=last;lastC0=c0;lastC1=c1;
  var out=spacer(HEAD_H)+spacer(start*ROW_H);
  for(var r=start;r<=last;r++)out+=rowHtml(r,c0,c1,simple);
  out+=spacer((totalRows-1-last)*ROW_H);
  tbody.innerHTML=out;
  var labels='';
  for(var r=start;r<=last;r++)labels+='<div class="hcell" style="top:'+(HEAD_H+r*ROW_H)+'px">'+(r+1)+'</div>';
  hdrLeftIn.innerHTML=labels;
 }
 applyHeaders();
}
function schedule(){if(raf)return;raf=requestAnimationFrame(function(){raf=0;render(false);});}
window.addEventListener('scroll',schedule,{passive:true});
window.addEventListener('resize',schedule);
window.__dsSheetScale=function(s){s=Number(s)||1;if(s<0.05)s=0.05;if(Math.abs(s-scale)<0.0001)return;scale=s;applyHeaders();zooming=true;clearTimeout(zoomTimer);zoomTimer=setTimeout(function(){zooming=false;render(true);},110);schedule();};
window.__dsSheetRender=function(){render(true);};
render(true);
})();
</script></body></html>`)
	return []byte(out.String()), nil
}

func previewBuildBookDoc(sess *previewSession, baseWidth, sheet int) ([]byte, error) {
	if sess.layout == "sheet" {
		return previewBuildSheetVirtualHTML(sess, baseWidth, sheet)
	}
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
