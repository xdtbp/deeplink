package xls

import (
	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/headercode"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// A sheet's page headers and footers are what it prints at the top and
// the bottom of each page: the Header and Footer records ([MS-XLS]
// 2.4.136, 2.4.124) for every page, or for the odd pages and the pages
// after the first where the HeaderFooter record (2.4.137, Excel 2007 and
// later) says those differ, and that record's texts for the even pages
// and the first. They are header and footer blocks of the sheet's part,
// the headers before its cells and the footers after, as go-fast-ooxml
// gives a .xlsx sheet's headerFooter, which the renderers leave out
// unless asked for. Those of a custom view (between UserSViewBegin and
// UserSViewEnd, or with the view's identifier) are not the sheet's own.

const (
	recHeader         = 0x0014
	recFooter         = 0x0015
	recUserSViewBegin = 0x01AA
	recUserSViewEnd   = 0x01AB
	recHeaderFooter   = 0x089C
)

// The places of a sheet's page texts, in the order they are given: the
// headers, then the footers, each for every page (or the odd ones), the
// even pages and the first page, as go-fast-ooxml gives oddHeader,
// evenHeader and firstHeader.
const (
	pageHeaderOdd = iota
	pageHeaderEven
	pageHeaderFirst
	pageFooterOdd
	pageFooterEven
	pageFooterFirst
	pageTexts
)

// pageText is a header or footer of a sheet.
type pageText struct {
	text    string
	cleaned clean.Counts // what cleaning counted in it
	set     bool
	// hidden says the sheet does not use it: an even page's where odd
	// and even pages do not differ, a first page's where the first does
	// not differ.
	hidden bool
	// at and n are its record in the cursor's data: where it starts and
	// its length, with the CONTINUE records its text ran on into.
	at, n int
}

// headerFooter reads a Header or Footer record, which starts at offset
// rec of the cursor's data: a string, none where the record is empty.
// Excel 5 and 95 write its length in a byte.
func (sh *sheet) headerFooter(at int, b []byte, rec int) {
	if sh.inView || sh.pages[at].set {
		return
	}
	sh.pages[at].set = true
	if len(b) == 0 {
		return
	}
	c := &sh.c
	c.b = b
	var raw []byte
	if sh.b.biff5 {
		raw, _ = c.shortStr(reuse(sh.raw))
	} else {
		raw, _ = c.str(reuse(sh.raw))
	}
	sh.raw = raw
	sh.pages[at].text, sh.pages[at].cleaned = sh.pageText(raw)
	sh.pages[at].at, sh.pages[at].n = rec, c.next-rec
}

// headerFooterPages reads a HeaderFooter record: whether the even pages
// and the first page have their own header and footer, and their texts,
// each a string present only where its count is not zero. The record
// starts at offset rec of the cursor's data; each of its texts records
// the whole of it.
func (sh *sheet) headerFooterPages(b []byte, rec int) {
	if sh.inView || sh.sawPages || len(b) < 38 {
		return
	}
	for _, x := range b[12:28] {
		if x != 0 {
			return // a custom view's
		}
	}
	sh.sawPages = true
	flags := le.Uint16(b[28:])
	diffOddEven, diffFirst := flags&0x0001 != 0, flags&0x0002 != 0
	c := &sh.c
	c.b = b[38:]
	for i, at := range [4]int{pageHeaderEven, pageFooterEven, pageHeaderFirst, pageFooterFirst} {
		if le.Uint16(b[30+2*i:]) == 0 {
			continue
		}
		raw, ok := c.str(reuse(sh.raw))
		sh.raw = raw
		if !ok {
			return
		}
		p := &sh.pages[at]
		p.set = true
		p.text, p.cleaned = sh.pageText(raw)
		p.at, p.n = rec, c.next-rec
		if at == pageHeaderEven || at == pageFooterEven {
			p.hidden = !diffOddEven
		} else {
			p.hidden = !diffFirst
		}
	}
}

// pageText makes a header's or a footer's text from its code, which
// go-fast-core's headercode reads as go-fast-ooxml reads a .xlsx sheet's,
// and returns what cleaning counted in it, to count where a block gives
// it.
func (sh *sheet) pageText(raw []byte) (string, clean.Counts) {
	text, counts := clean.StringCounts([]byte(headercode.Text(string(raw))), clean.Prose)
	if text == "" {
		sh.cleaned.Add(counts) // nothing is left of it: no block gives it
	}
	return text, counts
}

// pageBlocks returns the sheet's headers or its footers as blocks, each
// taken from the text the workbook may hold. A header or footer stands
// at no cell: its location is the bytes of its record in the workbook's
// stream (Loc.Path, Loc.Offset, Loc.Length), as go-fast-odf gives the
// location of an element.
func (sh *sheet) pageBlocks(kind gofastcore.Kind) []gofastcore.Block {
	from := pageHeaderOdd
	if kind == gofastcore.KindFooter {
		from = pageFooterOdd
	}
	var out []gofastcore.Block
	for _, p := range sh.pages[from : from+3] {
		if p.text == "" {
			continue
		}
		if !sh.room.Take(gofastcore.BlockCost + len(p.text)) {
			if sh.g.Cut == "" {
				sh.g.Cut = warn.TextLimit
			}
			break
		}
		sh.cleaned.Add(p.cleaned)
		b := gofastcore.Block{Kind: kind, Text: p.text, Loc: sh.b.recordLoc(sh.base+p.at, p.n)}
		if p.hidden {
			b.SetDisplayWhole(gofastcore.DisplayHidden)
		}
		out = append(out, b)
	}
	return out
}
