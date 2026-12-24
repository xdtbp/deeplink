package html

import (
	"fmt"
	"strconv"
	"strings"
)

const (
	pptxSheet    = "slides.css"
	pptxMaxSlide = 1 << 12
	// pptxPoint is the hundredths of a point in one CSS pixel.
	pptxPoint = 75
)

// pptxFrame is the position and size of a shape on the slide.
type pptxFrame struct {
	x, y, w, h float64
	ok         bool
}

// pptxPlace is the layout or master properties of one kind of placeholder.
type pptxPlace struct {
	frame pptxFrame
	size  float64
	align string
	bold  bool
	// Per-level (lvl1pPr..lvl9pPr) defaults, filled from placeholder/master styles.
	sizes  [9]float64
	aligns [9]string
	boldLv [9]bool
}

type pptx struct {
	o *ooxml
	// slides are the parts the presentation lists, in order.
	slides []string
	w, h   float64
	// place is the inherited placeholder geometry, by layout part and kind.
	place map[string]map[string]pptxPlace
	theme map[string]string
	media map[string]string
	pages map[string][]byte
	sheet []byte
}

func openPPTX(o *ooxml) (*Document, error) {
	root, err := o.part("ppt/presentation.xml")
	if err != nil {
		return nil, err
	}
	c := &pptx{o: o, w: 960, h: 720, place: map[string]map[string]pptxPlace{},
		media: map[string]string{}, pages: map[string][]byte{}}
	if sz := root.child("sldSz"); sz != nil {
		if v := emu(sz.at("cx")); v > 0 {
			c.w = v
		}
		if v := emu(sz.at("cy")); v > 0 {
			c.h = v
		}
	}
	if lst := root.child("sldIdLst"); lst != nil {
		for _, s := range lst.all("sldId") {
			if p := o.target("ppt/presentation.xml", s.rel("id")); p != "" && o.has(p) {
				c.slides = append(c.slides, p)
			}
			if len(c.slides) >= pptxMaxSlide {
				break
			}
		}
	}
	if len(c.slides) == 0 {
		return nil, fmt.Errorf("%w: the presentation has no slides", ErrInvalid)
	}

	c.sheet = []byte(fmt.Sprintf("body{margin:0;padding:0;font-family:\"Microsoft YaHei\",\"PingFang SC\",\"Noto Sans CJK SC\",sans-serif}\n"+
		".slide{position:relative;width:%spx;height:%spx;overflow:hidden;background:#fff;"+
		"page-break-after:always}\n"+
		".shape{position:absolute;box-sizing:border-box}\n.shape p{margin:0}\n", px(c.w), px(c.h)))

	d := &Document{kind: KindPPTX}
	d.natural = LayoutOptions{Width: float32(c.w), Height: float32(c.h)}
	d.meta = c.metadata()
	for i, part := range c.slides {
		name := slideName(i)
		c.pages[name] = c.slide(part)
		item := Item{Path: name, Type: "application/xhtml+xml", Linear: true}
		d.spine = append(d.spine, item)
		d.manifest = append(d.manifest, item)
		d.outline = append(d.outline, Outline{Title: c.titleOf(part, i), Path: name})
	}
	d.manifest = append(d.manifest, Item{Path: pptxSheet, Type: "text/css"})
	for p, t := range c.media {
		d.manifest = append(d.manifest, Item{Path: p, Type: t})
	}
	d.read = func(p string) ([]byte, error) {
		if b, ok := c.pages[p]; ok {
			return b, nil
		}
		if p == pptxSheet {
			return c.sheet, nil
		}
		if _, ok := c.media[p]; ok {
			return o.read(p)
		}
		return nil, fmt.Errorf("%w: %s", ErrNotFound, p)
	}
	return d, nil
}

func slideName(i int) string { return fmt.Sprintf("slide%d.xhtml", i+1) }

func (c *pptx) metadata() Metadata {
	var m Metadata
	root, err := c.o.part("docProps/core.xml")
	if err != nil {
		return m
	}
	for _, k := range root.kids {
		v := strings.TrimSpace(k.text)
		switch k.name {
		case "title":
			m.Title = v
		case "creator":
			m.Author = v
		case "description":
			m.Description = v
		}
	}
	return m
}

// titleOf is the title of a slide, or its number.
func (c *pptx) titleOf(part string, i int) string {
	root, err := c.o.part(part)
	if err == nil {
		if tree := shapeTree(root); tree != nil {
			for _, sp := range tree.all("sp") {
				if kind, _ := placeholder(sp); strings.Contains(kind, "title") {
					if v := strings.TrimSpace(shapeText(sp)); v != "" {
						return v
					}
				}
			}
		}
	}
	return "Slide " + strconv.Itoa(i+1)
}

// slide writes one slide as a page of boxes placed where the shape tree says.
func (c *pptx) slide(part string) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="utf-8"?>` + "\n" +
		`<html xmlns="http://www.w3.org/1999/xhtml"><head>` +
		`<link rel="stylesheet" type="text/css" href="` + pptxSheet + `"/>` +
		`</head><body><div class="slide">`)
	root, err := c.o.part(part)
	if err == nil {
		if csld := root.child("cSld"); csld != nil {
			if bg := csld.child("bg"); bg != nil {
				if bgPr := bg.child("bgPr"); bgPr != nil {
					if fill := c.fillStyle(bgPr); fill != "" {
						fmt.Fprintf(&b, `<div class="shape" style="left:0;top:0;width:%spx;height:%spx;%s"></div>`,
							px(c.w), px(c.h), fill)
					}
				} else if bgRef := bg.child("bgRef"); bgRef != nil {
					if col := c.colorFromFill(bgRef); col != "" {
						fmt.Fprintf(&b, `<div class="shape" style="left:0;top:0;width:%spx;height:%spx;background-color:%s"></div>`,
							px(c.w), px(c.h), col)
					}
				}
			}
		}
		if tree := shapeTree(root); tree != nil {
			c.shapes(&b, tree, part, 0)
		}
	}
	b.WriteString("</div></body></html>")
	c.o.spent += b.Len()
	return []byte(b.String())
}

func shapeTree(root *xnode) *xnode {
	if s := root.child("cSld"); s != nil {
		return s.child("spTree")
	}
	return nil
}

func (c *pptx) shapes(b *strings.Builder, tree *xnode, part string, depth int) {
	if depth > ooxmlMaxDepth {
		return
	}
	for _, sp := range tree.kids {
		if c.o.full(b.Len()) {
			return
		}
		switch sp.name {
		case "sp":
			c.shape(b, sp, part)
		case "pic":
			c.pic(b, sp, part)
		case "grpSp":
			c.shapes(b, sp, part, depth+1)
		case "graphicFrame":
			c.graphic(b, sp, part)
		}
	}
}

func (c *pptx) shape(b *strings.Builder, sp *xnode, part string) {
	body := sp.child("txBody")
	kind, idx := placeholder(sp)
	from := c.inherited(part, kind, idx)
	f := frameOf(sp)
	if !f.ok {
		f = from.frame
	}
	if !f.ok {
		return
	}
	var text strings.Builder
	if body != nil {
		if ls := body.child("lstStyle"); ls != nil {
			overridePptxStyle(ls, &from)
		}
		for _, p := range body.all("p") {
			c.para(&text, p, from)
		}
	}
	hasText := strings.TrimSpace(stripTags(text.String())) != ""
	spPr := sp.child("spPr")
	fill := c.fillStyle(spPr)
	border, borderW := c.lineStyle(spPr)
	if !hasText && fill == "" && border == "" {
		return
	}
	style := []string{
		"left:" + px(f.x) + "px",
		"top:" + px(f.y) + "px",
		"width:" + px(f.w) + "px",
		"height:" + px(f.h) + "px",
	}
	if fill != "" {
		style = append(style, fill)
	}
	if border != "" {
		style = append(style, "border:"+px(borderW)+"px solid "+border)
	}
	if spPr != nil {
		if geom := spPr.child("prstGeom"); geom != nil {
			switch geom.at("prst") {
			case "ellipse":
				style = append(style, "border-radius:50%")
			case "roundRect":
				style = append(style, "border-radius:8px")
			}
		}
	}
	if x := findChild(sp, "xfrm", 0); x != nil {
		if rot, err := strconv.ParseFloat(x.at("rot"), 64); err == nil && rot != 0 {
			style = append(style, "transform:rotate("+px(round2(rot/60000))+"deg)")
		}
	}
	if hasText && body != nil {
		bodyPr := body.child("bodyPr")
		lIns, rIns, tIns, bIns := 91440.0, 91440.0, 45720.0, 45720.0
		if bodyPr != nil {
			if n, err := strconv.ParseFloat(bodyPr.at("lIns"), 64); err == nil {
				lIns = n
			}
			if n, err := strconv.ParseFloat(bodyPr.at("rIns"), 64); err == nil {
				rIns = n
			}
			if n, err := strconv.ParseFloat(bodyPr.at("tIns"), 64); err == nil {
				tIns = n
			}
			if n, err := strconv.ParseFloat(bodyPr.at("bIns"), 64); err == nil {
				bIns = n
			}
		}
		if lIns > 0 || rIns > 0 || tIns > 0 || bIns > 0 {
			style = append(style, "padding:"+px(round2(tIns/emuPerPixel))+"px "+
				px(round2(rIns/emuPerPixel))+"px "+px(round2(bIns/emuPerPixel))+"px "+
				px(round2(lIns/emuPerPixel))+"px")
		}
		if bodyPr != nil {
			switch bodyPr.at("anchor") {
			case "ctr":
				style = append(style, "display:flex", "flex-direction:column", "justify-content:center")
			case "b":
				style = append(style, "display:flex", "flex-direction:column", "justify-content:flex-end")
			}
		}
	}
	fmt.Fprintf(b, `<div class="shape" style="%s">`, strings.Join(style, ";"))
	if hasText {
		b.WriteString(text.String())
	}
	b.WriteString("</div>")
}

func (c *pptx) pic(b *strings.Builder, sp *xnode, part string) {
	id := findRel(sp, 0)
	path := c.o.target(part, id)
	if path == "" || !c.o.has(path) {
		return
	}
	f := frameOf(sp)
	if !f.ok {
		return
	}
	c.media[path] = chmType(path)
	fmt.Fprintf(b, `<div class="shape" style="left:%spx;top:%spx;width:%spx;height:%spx">`+
		`<img src="%s" width="%s" height="%s"/></div>`,
		px(f.x), px(f.y), px(f.w), px(f.h), esc(path), px(f.w), px(f.h))
}

// graphic writes the table a graphic frame may hold.
func (c *pptx) graphic(b *strings.Builder, sp *xnode, part string) {
	f := frameOf(sp)
	tbl := findChild(sp, "tbl", 0)
	if !f.ok || tbl == nil {
		return
	}
	fmt.Fprintf(b, `<div class="shape" style="left:%spx;top:%spx;width:%spx">`+
		`<table style="border-collapse:collapse;width:100%%">`, px(f.x), px(f.y), px(f.w))
	for _, tr := range tbl.all("tr") {
		b.WriteString("<tr>")
		for _, tc := range tr.all("tc") {
			tdStyle := "border:1px solid #999;padding:2px 4px"
			if tcPr := tc.child("tcPr"); tcPr != nil {
				if fill := c.fillStyle(tcPr); fill != "" {
					tdStyle += ";" + fill
				}
				if anchor := tcPr.at("anchor"); anchor == "ctr" || anchor == "b" {
					tdStyle += ";vertical-align:" + map[string]string{"ctr": "middle", "b": "bottom"}[anchor]
				}
			}
			b.WriteString(`<td style="` + tdStyle + `">`)
			if body := tc.child("txBody"); body != nil {
				place := pptxPlace{}
				if ls := body.child("lstStyle"); ls != nil {
					overridePptxStyle(ls, &place)
				}
				for _, p := range body.all("p") {
					c.para(b, p, place)
				}
			}
			b.WriteString("</td>")
		}
		b.WriteString("</tr>")
	}
	b.WriteString("</table></div>")
}

// para writes one paragraph of a text body, at the level it is nested to.
func (c *pptx) para(b *strings.Builder, p *xnode, from pptxPlace) {
	pPr := p.child("pPr")
	lvl := 0
	if pPr != nil {
		if n, err := strconv.Atoi(pPr.at("lvl")); err == nil && n > 0 && n < 9 {
			lvl = n
		}
	}
	size, align, bold := pptxLevelPlace(from, lvl)
	var style []string
	if pPr != nil {
		if v := pPr.at("algn"); v != "" {
			align = v
		}
		if n, err := strconv.ParseFloat(pPr.at("marL"), 64); err == nil && n > 0 {
			style = append(style, "margin-left:"+px(round2(n/emuPerPixel))+"px")
		}
		if lvl > 0 {
			style = append(style, "margin-left:"+px(float64(lvl*24))+"px")
		}
		if d := pPr.child("defRPr"); d != nil {
			if n, err := strconv.ParseFloat(d.at("sz"), 64); err == nil && n > 0 {
				size = round2(n / pptxPoint)
			}
			if d.at("b") == "1" {
				bold = true
			}
			style = append(style, pptxRunStyle(d, false)...)
		}
	}
	if size <= 0 {
		if ep := p.child("endParaRPr"); ep != nil {
			if n, err := strconv.ParseFloat(ep.at("sz"), 64); err == nil && n > 0 {
				size = round2(n / pptxPoint)
			}
		}
	}
	if size <= 0 {
		size = 24 // PowerPoint's default 18pt body size
	}
	switch align {
	case "ctr":
		style = append(style, "text-align:center")
	case "r":
		style = append(style, "text-align:right")
	case "just":
		style = append(style, "text-align:justify")
	}
	style = append(style, "font-size:"+px(size)+"px")
	if bold {
		style = append(style, "font-weight:bold")
	}
	b.WriteString("<p")
	if len(style) > 0 {
		b.WriteString(` style="` + strings.Join(style, ";") + `"`)
	}
	b.WriteString(">")
	empty := true
	for _, r := range p.kids {
		switch r.name {
		case "r":
			b.WriteString(runSpan(r))
			empty = false
		case "br":
			b.WriteString("<br/>")
		case "fld":
			if t := r.child("t"); t != nil {
				b.WriteString(esc(t.text))
				empty = false
			}
		}
	}
	if empty {
		b.WriteString("&#160;")
	}
	b.WriteString("</p>")
}

func pptxRunStyle(pr *xnode, includeSize bool) []string {
	if pr == nil {
		return nil
	}
	var style []string
	if includeSize {
		if n, err := strconv.ParseFloat(pr.at("sz"), 64); err == nil && n > 0 {
			style = append(style, "font-size:"+px(round2(n/pptxPoint))+"px")
		}
	}
	if pr.at("b") == "1" {
		style = append(style, "font-weight:bold")
	}
	if pr.at("i") == "1" {
		style = append(style, "font-style:italic")
	}
	if pr.at("u") != "" && pr.at("u") != "none" {
		style = append(style, "text-decoration:underline")
	}
	if fill := pr.child("solidFill"); fill != nil {
		if s := fill.child("srgbClr"); s != nil {
			if v := ooxmlColor(s.at("val")); v != "" {
				style = append(style, "color:"+v)
			}
		}
	}
	var families []string
	for _, tag := range []string{"latin", "ea"} {
		if f := pr.child(tag); f != nil {
			if v := strings.TrimSpace(f.at("typeface")); v != "" {
				fam := cssFamily(v)
				dup := false
				for _, seen := range families {
					if seen == fam {
						dup = true
						break
					}
				}
				if !dup {
					families = append(families, fam)
				}
			}
		}
	}
	if len(families) > 0 {
		style = append(style, "font-family:"+strings.Join(families, ","))
	}
	return style
}

func runSpan(r *xnode) string {
	t := r.child("t")
	if t == nil || t.text == "" {
		return ""
	}
	style := pptxRunStyle(r.child("rPr"), true)
	if len(style) == 0 {
		return esc(t.text)
	}
	return `<span style="` + strings.Join(style, ";") + `">` + esc(t.text) + "</span>"
}

func (c *pptx) loadTheme() map[string]string {
	if c.theme != nil {
		return c.theme
	}
	c.theme = map[string]string{}
	if len(c.slides) == 0 {
		return c.theme
	}
	at := c.slides[0]
	for i := 0; i < 4 && at != ""; i++ {
		at = c.parentOf(at)
		if strings.Contains(at, "slideMaster") {
			break
		}
	}
	if at == "" {
		return c.theme
	}
	dir, base := splitPart(at)
	rels, err := c.o.part(dir + "_rels/" + base + ".rels")
	if err != nil {
		return c.theme
	}
	themePart := ""
	for _, r := range rels.all("Relationship") {
		if strings.HasSuffix(r.at("Type"), "/theme") {
			themePart = joinPart(dir, r.at("Target"))
			break
		}
	}
	if themePart == "" {
		return c.theme
	}
	root, err := c.o.part(themePart)
	if err != nil {
		return c.theme
	}
	elems := root.child("themeElements")
	if elems == nil {
		return c.theme
	}
	scheme := elems.child("clrScheme")
	if scheme == nil {
		return c.theme
	}
	readColor := func(node *xnode) string {
		if node == nil {
			return ""
		}
		for _, k := range node.kids {
			switch k.name {
			case "srgbClr":
				if v := ooxmlColor(k.at("val")); v != "" {
					return v
				}
			case "sysClr":
				if v := ooxmlColor(k.at("lastClr")); v != "" {
					return v
				}
			}
		}
		return ""
	}
	for _, k := range scheme.kids {
		if v := readColor(k); v != "" {
			c.theme[k.name] = v
		}
	}
	aliases := map[string]string{
		"tx1": "dk1", "bg1": "lt1", "tx2": "dk2", "bg2": "lt2",
		"text1": "dk1", "background1": "lt1", "text2": "dk2", "background2": "lt2",
	}
	for alias, target := range aliases {
		if v := c.theme[target]; v != "" {
			c.theme[alias] = v
		}
	}
	return c.theme
}

func (c *pptx) colorFromFill(node *xnode) string {
	if node == nil {
		return ""
	}
	for _, k := range node.kids {
		switch k.name {
		case "srgbClr":
			if v := ooxmlColor(k.at("val")); v != "" {
				return v
			}
		case "sysClr":
			if v := ooxmlColor(k.at("lastClr")); v != "" {
				return v
			}
		case "schemeClr":
			name := k.at("val")
			if v, ok := c.loadTheme()[name]; ok {
				return v
			}
			fallback := map[string]string{
				"dk1": "#000000", "lt1": "#ffffff", "dk2": "#44546a", "lt2": "#e7e6e6",
				"accent1": "#4472c4", "accent2": "#ed7d31", "accent3": "#a5a5a5",
				"accent4": "#ffc000", "accent5": "#5b9bd5", "accent6": "#70ad47",
				"hlink": "#0563c1", "folHlink": "#954f72",
			}
			if v, ok := fallback[name]; ok {
				return v
			}
		case "prstClr":
			switch strings.ToLower(k.at("val")) {
			case "black":
				return "#000000"
			case "white":
				return "#ffffff"
			case "red":
				return "#ff0000"
			case "blue":
				return "#0000ff"
			case "green":
				return "#008000"
			case "yellow":
				return "#ffff00"
			case "gray", "grey":
				return "#808080"
			}
		}
	}
	return ""
}

func (c *pptx) fillStyle(parent *xnode) string {
	if parent == nil {
		return ""
	}
	if parent.child("noFill") != nil {
		return ""
	}
	if fill := parent.child("solidFill"); fill != nil {
		if col := c.colorFromFill(fill); col != "" {
			return "background-color:" + col
		}
	}
	if grad := parent.child("gradFill"); grad != nil {
		for _, gs := range grad.all("gs") {
			if col := c.colorFromFill(gs); col != "" {
				return "background-color:" + col
			}
		}
	}
	return ""
}

func (c *pptx) lineStyle(spPr *xnode) (string, float64) {
	if spPr == nil {
		return "", 0
	}
	ln := spPr.child("ln")
	if ln == nil || ln.child("noFill") != nil {
		return "", 0
	}
	fill := ln.child("solidFill")
	if fill == nil {
		return "", 0
	}
	col := c.colorFromFill(fill)
	if col == "" {
		return "", 0
	}
	w := 0.0
	if n, err := strconv.ParseFloat(ln.at("w"), 64); err == nil && n > 0 {
		w = round2(n / emuPerPixel)
	}
	if w <= 0 {
		w = 1
	}
	return col, w
}

// placeholder is the kind and the index of the placeholder a shape fills.
func placeholder(sp *xnode) (string, string) {
	nv := sp.child("nvSpPr")
	if nv == nil {
		return "", ""
	}
	pr := nv.child("nvPr")
	if pr == nil {
		return "", ""
	}
	ph := pr.child("ph")
	if ph == nil {
		return "", ""
	}
	kind := ph.at("type")
	if kind == "" {
		kind = "body"
	}
	return kind, ph.at("idx")
}

func (c *pptx) inherited(part, kind, idx string) pptxPlace {
	var out pptxPlace
	if kind == "" {
		return out
	}
	for i, at := 0, part; i < 3 && at != ""; i++ {
		at = c.parentOf(at)
		if at == "" {
			break
		}
		m := c.layout(at)
		merge := func(v pptxPlace) {
			if !out.frame.ok && v.frame.ok {
				out.frame = v.frame
			}
			mergePptxStyle(&out, v)
		}
		if v, ok := m[kind+"/"+idx]; ok {
			merge(v)
		} else if v, ok := m[kind+"/"]; ok {
			merge(v)
		}
		if key := pptxStyleKey(kind); key != "" {
			if v, ok := m["@"+key]; ok {
				merge(v)
			}
		}
	}
	return out
}

func pptxStyleKey(kind string) string {
	k := strings.ToLower(kind)
	switch {
	case strings.Contains(k, "title"):
		return "titleStyle"
	case k == "" || k == "body" || k == "subtitle" || k == "obj" || k == "tbl" ||
		k == "chart" || k == "dgm" || k == "media" || k == "clipart" || k == "pic":
		return "bodyStyle"
	default:
		return "otherStyle"
	}
}

func pptxStyleSize(d *xnode) float64 {
	if d == nil {
		return 0
	}
	if n, err := strconv.ParseFloat(d.at("sz"), 64); err == nil && n > 0 {
		return round2(n / pptxPoint)
	}
	return 0
}

func readPptxStyle(container *xnode, out *pptxPlace) {
	if container == nil {
		return
	}
	for lvl := 1; lvl <= 9; lvl++ {
		p := container.child("lvl" + strconv.Itoa(lvl) + "pPr")
		if p == nil {
			continue
		}
		if al := p.at("algn"); al != "" {
			out.aligns[lvl-1] = al
		}
		if d := p.child("defRPr"); d != nil {
			if n := pptxStyleSize(d); n > 0 {
				out.sizes[lvl-1] = n
			}
			if d.at("b") == "1" {
				out.boldLv[lvl-1] = true
			}
		}
	}
	if out.size == 0 {
		out.size = out.sizes[0]
	}
	if out.align == "" {
		out.align = out.aligns[0]
	}
	out.bold = out.bold || out.boldLv[0]
}

func overridePptxStyle(container *xnode, out *pptxPlace) {
	if container == nil {
		return
	}
	for lvl := 1; lvl <= 9; lvl++ {
		p := container.child("lvl" + strconv.Itoa(lvl) + "pPr")
		if p == nil {
			continue
		}
		if al := p.at("algn"); al != "" {
			out.aligns[lvl-1] = al
		}
		if d := p.child("defRPr"); d != nil {
			if n := pptxStyleSize(d); n > 0 {
				out.sizes[lvl-1] = n
			}
			if d.at("b") == "1" {
				out.boldLv[lvl-1] = true
			}
		}
	}
	if out.sizes[0] > 0 {
		out.size = out.sizes[0]
	}
	if out.aligns[0] != "" {
		out.align = out.aligns[0]
	}
	out.bold = out.bold || out.boldLv[0]
}

func mergePptxStyle(out *pptxPlace, v pptxPlace) {
	if out.size == 0 {
		out.size = v.size
	}
	if out.align == "" {
		out.align = v.align
	}
	out.bold = out.bold || v.bold
	for i := 0; i < 9; i++ {
		if out.sizes[i] == 0 {
			out.sizes[i] = v.sizes[i]
		}
		if out.aligns[i] == "" {
			out.aligns[i] = v.aligns[i]
		}
		out.boldLv[i] = out.boldLv[i] || v.boldLv[i]
	}
}

func pptxLevelPlace(from pptxPlace, lvl int) (size float64, align string, bold bool) {
	if lvl >= 0 && lvl < 9 {
		size, align, bold = from.sizes[lvl], from.aligns[lvl], from.boldLv[lvl]
	}
	if size == 0 {
		size = from.size
	}
	if align == "" {
		align = from.align
	}
	if !bold {
		bold = from.bold
	}
	return
}

// parentOf is the layout a slide is drawn on, or the master a layout is.
func (c *pptx) parentOf(part string) string {
	dir, base := splitPart(part)
	root, err := c.o.part(dir + "_rels/" + base + ".rels")
	if err != nil {
		return ""
	}
	for _, r := range root.all("Relationship") {
		t := r.at("Type")
		if strings.HasSuffix(t, "/slideLayout") || strings.HasSuffix(t, "/slideMaster") {
			return joinPart(dir, r.at("Target"))
		}
	}
	return ""
}

// layout reads the placeholders of one layout or master.
func (c *pptx) layout(part string) map[string]pptxPlace {
	if v, ok := c.place[part]; ok {
		return v
	}
	m := map[string]pptxPlace{}
	if root, err := c.o.part(part); err == nil {
		if tree := shapeTree(root); tree != nil {
			for _, sp := range tree.all("sp") {
				kind, idx := placeholder(sp)
				if kind == "" {
					continue
				}
				v := pptxPlace{frame: frameOf(sp)}
				if body := sp.child("txBody"); body != nil {
					readPptxStyle(body.child("lstStyle"), &v)
				}
				m[kind+"/"+idx] = v
			}
		}
		if tx := root.child("txStyles"); tx != nil {
			for _, key := range []string{"titleStyle", "bodyStyle", "otherStyle"} {
				if styleNode := tx.child(key); styleNode != nil {
					v := pptxPlace{}
					readPptxStyle(styleNode, &v)
					m["@"+key] = v
				}
			}
		}
	}
	c.place[part] = m
	return m
}

// frameOf is the rectangle a shape declares, zero when it declares none.
func frameOf(sp *xnode) pptxFrame {
	x := findChild(sp, "xfrm", 0)
	if x == nil {
		return pptxFrame{}
	}
	off, ext := x.child("off"), x.child("ext")
	if off == nil || ext == nil {
		return pptxFrame{}
	}
	w, h := emu(ext.at("cx")), emu(ext.at("cy"))
	if w <= 0 || h <= 0 {
		return pptxFrame{}
	}
	return pptxFrame{x: emuSigned(off.at("x")), y: emuSigned(off.at("y")), w: w, h: h, ok: true}
}

func emuSigned(v string) float64 {
	n, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return 0
	}
	return round2(n / emuPerPixel)
}

func findChild(n *xnode, name string, depth int) *xnode {
	if depth > ooxmlMaxDepth {
		return nil
	}
	for _, k := range n.kids {
		if k.name == name {
			return k
		}
		if v := findChild(k, name, depth+1); v != nil {
			return v
		}
	}
	return nil
}

// shapeText is all the text of one shape.
func shapeText(sp *xnode) string {
	body := sp.child("txBody")
	if body == nil {
		return ""
	}
	var b strings.Builder
	for _, p := range body.all("p") {
		for _, r := range p.all("r") {
			if t := r.child("t"); t != nil {
				b.WriteString(t.text)
			}
		}
		b.WriteString(" ")
	}
	return b.String()
}

func stripTags(s string) string {
	var b strings.Builder
	in := false
	for _, r := range s {
		switch {
		case r == '<':
			in = true
		case r == '>':
			in = false
		case !in:
			b.WriteRune(r)
		}
	}
	return b.String()
}
