package main

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	stdhtml "html"
	"io"
	"math"
	"path"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/text/encoding"
	"golang.org/x/text/encoding/charmap"
	"golang.org/x/text/encoding/japanese"
	"golang.org/x/text/encoding/korean"
	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/traditionalchinese"
)

type previewDeco struct {
	Header string
	Footer string
}

type previewRel struct {
	ID     string `xml:"Id,attr"`
	Target string `xml:"Target,attr"`
	Type   string `xml:"Type,attr"`
}

type previewRels struct {
	Items []previewRel `xml:"Relationship"`
}

func previewZipRead(zr *zip.ReadCloser, name string) []byte {
	for _, f := range zr.File {
		if strings.EqualFold(f.Name, name) {
			rc, err := f.Open()
			if err != nil {
				return nil
			}
			defer rc.Close()
			raw, _ := io.ReadAll(io.LimitReader(rc, 16<<20))
			return raw
		}
	}
	return nil
}

// previewExtractDocxDeco reads the default header and footer text of a DOCX.
// Page fields become {PAGE}; total-page fields become {PAGES}.
func previewExtractDocxDeco(docxPath string) previewDeco {
	var deco previewDeco
	zr, err := zip.OpenReader(docxPath)
	if err != nil {
		return deco
	}
	defer zr.Close()
	relsRaw := previewZipRead(zr, "word/_rels/document.xml.rels")
	if len(relsRaw) == 0 {
		return deco
	}
	var rels previewRels
	if err := xml.Unmarshal(relsRaw, &rels); err != nil {
		return deco
	}
	relTarget := map[string]string{}
	for _, rel := range rels.Items {
		relTarget[rel.ID] = rel.Target
	}
	docRaw := previewZipRead(zr, "word/document.xml")
	if len(docRaw) == 0 {
		return deco
	}
	headerID, footerID := previewDocxSectionRefs(docRaw)
	if id := headerID; id != "" {
		if target := relTarget[id]; target != "" {
			name := strings.TrimPrefix(target, "/")
			if !strings.HasPrefix(name, "word/") {
				name = path.Join("word", name)
			}
			deco.Header = previewDocxXMLText(previewZipRead(zr, name))
		}
	}
	if id := footerID; id != "" {
		if target := relTarget[id]; target != "" {
			name := strings.TrimPrefix(target, "/")
			if !strings.HasPrefix(name, "word/") {
				name = path.Join("word", name)
			}
			deco.Footer = previewDocxXMLText(previewZipRead(zr, name))
		}
	}
	return deco
}

func previewDocxSectionRefs(docRaw []byte) (headerID, footerID string) {
	dec := xml.NewDecoder(bytes.NewReader(docRaw))
	firstHeader, firstFooter := "", ""
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		se, ok := tok.(xml.StartElement)
		if !ok {
			continue
		}
		local := strings.ToLower(se.Name.Local)
		if local != "headerreference" && local != "footerreference" {
			continue
		}
		typ, id := "", ""
		for _, attr := range se.Attr {
			switch strings.ToLower(attr.Name.Local) {
			case "type":
				typ = strings.ToLower(attr.Value)
			case "id":
				id = attr.Value
			}
		}
		if id == "" {
			continue
		}
		if local == "headerreference" {
			if firstHeader == "" {
				firstHeader = id
			}
			if typ == "default" {
				headerID = id
			}
		} else {
			if firstFooter == "" {
				firstFooter = id
			}
			if typ == "default" {
				footerID = id
			}
		}
	}
	if headerID == "" {
		headerID = firstHeader
	}
	if footerID == "" {
		footerID = firstFooter
	}
	return
}

func previewDocxFieldPlaceholder(instr string) string {
	upper := strings.ToUpper(strings.TrimSpace(instr))
	if strings.Contains(upper, "NUMPAGES") {
		return "{PAGES}"
	}
	if strings.Contains(upper, "PAGE") {
		return "{PAGE}"
	}
	return ""
}

type previewFieldState struct {
	instr strings.Builder
	emit  bool
	skip  bool
}

func previewDocxXMLText(raw []byte) string {
	if len(raw) == 0 {
		return ""
	}
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var out strings.Builder
	var fields []*previewFieldState
	skipSimple := 0
	inText := false
	inInstr := false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "fldsimple":
				instr := ""
				for _, a := range t.Attr {
					if strings.ToLower(a.Name.Local) == "instr" {
						instr = a.Value
					}
				}
				if ph := previewDocxFieldPlaceholder(instr); ph != "" {
					out.WriteString(ph)
					skipSimple++
				}
			case "fldchar":
				typ := ""
				for _, a := range t.Attr {
					if strings.ToLower(a.Name.Local) == "fldchartype" {
						typ = strings.ToLower(a.Value)
					}
				}
				switch typ {
				case "begin":
					fields = append(fields, &previewFieldState{})
				case "separate":
					if len(fields) > 0 {
						f := fields[len(fields)-1]
						if ph := previewDocxFieldPlaceholder(f.instr.String()); ph != "" && !f.emit {
							out.WriteString(ph)
							f.emit = true
							f.skip = true
						}
					}
				case "end":
					if len(fields) > 0 {
						fields = fields[:len(fields)-1]
					}
				}
			case "instrtext":
				inInstr = true
			case "t":
				inText = true
			case "tab":
				if skipSimple == 0 && !previewAnyFieldSkip(fields) {
					out.WriteByte(' ')
				}
			case "br":
				if skipSimple == 0 && !previewAnyFieldSkip(fields) {
					out.WriteByte('\n')
				}
			}
		case xml.CharData:
			text := string(t)
			if inInstr {
				if len(fields) > 0 {
					fields[len(fields)-1].instr.WriteString(text)
				}
				continue
			}
			if inText && skipSimple == 0 && !previewAnyFieldSkip(fields) {
				out.WriteString(text)
			}
		case xml.EndElement:
			local := strings.ToLower(t.Name.Local)
			switch local {
			case "t":
				inText = false
			case "instrtext":
				inInstr = false
			case "fldsimple":
				if skipSimple > 0 {
					skipSimple--
				}
			case "p":
				if skipSimple == 0 && !previewAnyFieldSkip(fields) && out.Len() > 0 {
					// keep paragraphs separated
					if !strings.HasSuffix(out.String(), "\n") {
						out.WriteByte(' ')
					}
				}
			}
		}
	}
	return strings.TrimSpace(out.String())
}

func previewAnyFieldSkip(fields []*previewFieldState) bool {
	for _, f := range fields {
		if f.skip {
			return true
		}
	}
	return false
}

// previewDocxSVG renders one laid-out page as SVG with live <text> runs so the
// WebView's system fonts (including CJK) draw it, and appends header/footer.
func previewDocxSVG(sess *previewSession, index int) ([]byte, error) {
	page, err := sess.book.Page(index)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := page.WriteSVG(&buf); err != nil {
		return nil, err
	}
	svg := buf.String()
	b := page.Bounds()
	w := float64(b.X1 - b.X0)
	h := float64(b.Y1 - b.Y0)
	if w <= 0 || h <= 0 {
		return buf.Bytes(), nil
	}
	var overlay strings.Builder
	pageNo := index + 1
	pageLabel := fmt.Sprintf("%d", pageNo)
	pageTotal := fmt.Sprintf("%d", sess.pages)
	if sess.header != "" {
		header := strings.NewReplacer("{PAGE}", pageLabel, "{PAGES}", pageTotal).Replace(sess.header)
		header = strings.ReplaceAll(header, "\n", " ")
		header = strings.TrimSpace(header)
		if header != "" {
			fmt.Fprintf(&overlay,
				`<text x="%s" y="%s" font-family="sans-serif" font-size="9" fill="#666" text-anchor="middle">%s</text>`+"\n",
				svgNum(w/2), svgNum(30), svgEscapeXML(header))
		}
	}
	footerText := sess.footer
	hasPageField := strings.Contains(footerText, "{PAGE}") || strings.Contains(footerText, "{PAGES}")
	hasPageNumber := false
	if footerText != "" {
		footer := strings.NewReplacer("{PAGE}", pageLabel, "{PAGES}", pageTotal).Replace(footerText)
		footer = strings.ReplaceAll(footer, "\n", "  ")
		footer = strings.TrimSpace(footer)
		if footer != "" {
			fmt.Fprintf(&overlay,
				`<text x="%s" y="%s" font-family="sans-serif" font-size="9" fill="#666" text-anchor="middle">%s</text>`+"\n",
				svgNum(w/2), svgNum(h-22), svgEscapeXML(footer))
			if hasPageField {
				hasPageNumber = true
			}
		}
	}
	if !hasPageNumber {
		label := fmt.Sprintf("%d / %d", pageNo, sess.pages)
		fmt.Fprintf(&overlay,
			`<text x="%s" y="%s" font-family="sans-serif" font-size="9" fill="#888" text-anchor="end">%s</text>`+"\n",
			svgNum(w-36), svgNum(h-22), svgEscapeXML(label))
	}
	if overlay.Len() > 0 {
		if pos := strings.LastIndex(svg, "</svg>"); pos >= 0 {
			svg = svg[:pos] + overlay.String() + svg[pos:]
		} else {
			svg += overlay.String()
		}
	}
	return []byte(svg), nil
}

func svgNum(v float64) string {
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.2f", v), "0"), ".")
}

// previewPaginateLegacyDoc lays plain text extracted from a legacy .doc on
// simple A4-style paper pages, with margins and a page footer.
func previewPaginateLegacyDoc(text string) []string {
	const (
		pageW      = 595.0
		pageH      = 842.0
		marginX    = 56.0
		marginTop  = 56.0
		marginBot  = 64.0
		fontSize   = 11.0
		lineHeight = 17.0
	)
	maxWidth := pageW - 2*marginX
	maxLines := int(math.Floor((pageH - marginTop - marginBot) / lineHeight))
	if maxLines < 1 {
		maxLines = 1
	}
	paragraphs := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	var lines []string
	for _, para := range paragraphs {
		para = strings.TrimRight(para, " \t")
		if para == "" {
			lines = append(lines, "")
			continue
		}
		var cur strings.Builder
		curWidth := 0.0
		flush := func() {
			lines = append(lines, cur.String())
			cur.Reset()
			curWidth = 0
		}
		for _, r := range para {
			w := fontSize * 0.55
			if r > 0x2e7f {
				w = fontSize
			}
			if curWidth+w > maxWidth && cur.Len() > 0 {
				flush()
			}
			cur.WriteRune(r)
			curWidth += w
		}
		if cur.Len() > 0 {
			flush()
		}
	}
	pages := make([]string, 0, len(lines)/maxLines+1)
	for i := 0; i < len(lines); i += maxLines {
		end := i + maxLines
		if end > len(lines) {
			end = len(lines)
		}
		pages = append(pages, strings.Join(lines[i:end], "\n"))
	}
	if len(pages) == 0 {
		pages = append(pages, "")
	}
	return pages
}

func previewLegacyDocSVG(sess *previewSession, index int) ([]byte, error) {
	if index < 0 || index >= len(sess.legacyPages) {
		return nil, fmt.Errorf("page out of range")
	}
	const (
		pageW      = 595.0
		pageH      = 842.0
		marginX    = 56.0
		marginTop  = 72.0
		fontSize   = 11.0
		lineHeight = 17.0
	)
	var b strings.Builder
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" width="%s" height="%s" viewBox="0 0 %s %s">`,
		svgNum(pageW), svgNum(pageH), svgNum(pageW), svgNum(pageH))
	lines := strings.Split(sess.legacyPages[index], "\n")
	for i, line := range lines {
		if line == "" {
			continue
		}
		y := marginTop + float64(i)*lineHeight
		fmt.Fprintf(&b, `<text x="%s" y="%s" font-family="sans-serif" font-size="%s" fill="#111" xml:space="preserve">%s</text>`,
			svgNum(marginX), svgNum(y), svgNum(fontSize), svgEscapeXML(line))
	}
	label := fmt.Sprintf("%d / %d", index+1, len(sess.legacyPages))
	fmt.Fprintf(&b, `<text x="%s" y="%s" font-family="sans-serif" font-size="9" fill="#888" text-anchor="end">%s</text>`,
		svgNum(pageW-36), svgNum(pageH-22), svgEscapeXML(label))
	b.WriteString("</svg>")
	return []byte(b.String()), nil
}

func svgEscapeXML(s string) string {
	var b strings.Builder
	for _, r := range s {
		switch r {
		case '&':
			b.WriteString("&amp;")
		case '<':
			b.WriteString("&lt;")
		case '>':
			b.WriteString("&gt;")
		case '"':
			b.WriteString("&quot;")
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

var previewMarkupHiddenRe = regexp.MustCompile(`(?is)<!--.*?-->|<head\b[^>]*>.*?</head\s*>|<script\b[^>]*>.*?</script\s*>|<style\b[^>]*>.*?</style\s*>`)

func previewStripMarkup(raw string) string {
	raw = previewMarkupHiddenRe.ReplaceAllString(raw, " ")
	var b strings.Builder
	inTag := false
	lastSpace := true
	for _, r := range raw {
		if r == '<' {
			inTag = true
			continue
		}
		if r == '>' {
			inTag = false
			continue
		}
		if inTag {
			continue
		}
		if r == '\r' {
			continue
		}
		if r == '\n' || r == '\t' {
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
			continue
		}
		if r == ' ' && lastSpace {
			continue
		}
		lastSpace = r == ' '
		b.WriteRune(r)
	}
	return strings.TrimSpace(stdhtml.UnescapeString(b.String()))
}

func previewDecodeRTFBytes(raw []byte, codepage int) string {
	if len(raw) == 0 {
		return ""
	}
	var dec *encoding.Decoder
	switch codepage {
	case 936:
		dec = simplifiedchinese.GBK.NewDecoder()
	case 950:
		dec = traditionalchinese.Big5.NewDecoder()
	case 932:
		dec = japanese.ShiftJIS.NewDecoder()
	case 949:
		dec = korean.EUCKR.NewDecoder()
	case 1250:
		dec = charmap.Windows1250.NewDecoder()
	case 1251:
		dec = charmap.Windows1251.NewDecoder()
	default:
		dec = charmap.Windows1252.NewDecoder()
	}
	out, err := dec.Bytes(raw)
	if err != nil {
		return string(raw)
	}
	return string(out)
}

// previewStripRTF extracts readable text from a simple RTF document, used
// when a legacy .doc is actually RTF.
func previewStripRTF(raw string) string {
	var out strings.Builder
	visible := []bool{true}
	codepage := 1252
	ucSkip := 1
	var pending []byte
	flush := func() {
		if len(pending) == 0 {
			return
		}
		if visible[len(visible)-1] {
			out.WriteString(previewDecodeRTFBytes(pending, codepage))
		}
		pending = pending[:0]
	}
	const skipWords = " fonttbl colortbl stylesheet info pict object header footer listtable listoverridetable rsidtbl themedata colorschememapping latentstyles datastore xmlnstbl generator fldinst bkmkstart bkmkend "
	i := 0
	for i < len(raw) {
		if raw[i] == '\\' && i+1 < len(raw) && raw[i+1] == '\'' {
			if i+3 < len(raw) {
				if v, err := strconv.ParseUint(raw[i+2:i+4], 16, 8); err == nil {
					pending = append(pending, byte(v))
					i += 4
					continue
				}
			}
			i += 2
			continue
		}
		flush()
		c := raw[i]
		switch c {
		case '{':
			visible = append(visible, visible[len(visible)-1])
			i++
		case '}':
			if len(visible) > 1 {
				visible = visible[:len(visible)-1]
			}
			i++
		case '\\':
			i++
			if i >= len(raw) {
				break
			}
			ch := raw[i]
			switch ch {
			case '*':
				// A star marks the whole group as an ignorable destination.
				visible[len(visible)-1] = false
				i++
				continue
			case '\\', '{', '}':
				if visible[len(visible)-1] {
					out.WriteByte(ch)
				}
				i++
				continue
			case '\n', '\r':
				if visible[len(visible)-1] {
					out.WriteByte('\n')
				}
				i++
				continue
			}
			if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') {
				start := i
				for i < len(raw) && ((raw[i] >= 'a' && raw[i] <= 'z') || (raw[i] >= 'A' && raw[i] <= 'Z')) {
					i++
				}
				word := raw[start:i]
				sign := 1
				if i < len(raw) && raw[i] == '-' {
					sign = -1
					i++
				}
				numStart := i
				for i < len(raw) && raw[i] >= '0' && raw[i] <= '9' {
					i++
				}
				num, _ := strconv.Atoi(raw[numStart:i])
				if i < len(raw) && raw[i] == ' ' {
					i++
				}
				switch word {
				case "ansicpg":
					if num > 0 {
						codepage = num
					}
					continue
				case "uc":
					if num >= 0 && num <= 4 {
						ucSkip = num
					}
					continue
				}
				if strings.Contains(skipWords, " "+word+" ") {
					visible[len(visible)-1] = false
					continue
				}
				if !visible[len(visible)-1] {
					continue
				}
				switch word {
				case "par", "line", "sect", "page":
					out.WriteString("\n")
				case "tab":
					out.WriteByte('\t')
				case "u":
					r := rune(sign * num)
					if r < 0 {
						r += 65536
					}
					out.WriteRune(r)
					for skip := ucSkip; skip > 0 && i < len(raw); skip-- {
						if raw[i] == '\\' && i+3 < len(raw) && raw[i+1] == '\'' {
							i += 4
							continue
						}
						if raw[i] == '\\' || raw[i] == '{' || raw[i] == '}' {
							break
						}
						i++
					}
				}
				continue
			}
			i++
		case '\r':
			i++
		default:
			if visible[len(visible)-1] {
				out.WriteByte(c)
			}
			i++
		}
	}
	flush()
	return strings.TrimSpace(out.String())
}
