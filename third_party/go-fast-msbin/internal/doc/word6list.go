package doc

import (
	"bytes"
	"sort"
	"strings"

	"github.com/go-fast-docs/go-fast-core/charset"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/label"
	"github.com/go-fast-docs/go-fast-core/numbering"
	"github.com/go-fast-docs/go-fast-core/symbol"
)

// The lists of a document of Word 6 or 95. A paragraph of a list says
// which kind of list it is in (sprmPNLvlAnm) and how its label is made
// (sprmPAnld, [the autonumber descriptor]): for a bullet, the character
// itself and its font; for a number, only its format, the text around
// it and where it starts. The number is counted by Word when it lays
// the page out, and is not in the file.
//
// Bullets are read, and the numbers of numbered lists are counted as
// Word was seen to count them (count6). A label of text alone, where an
// outline level's or a numbered list's descriptor gives no number, is
// read as it is (textLabel6). The numbers of outline levels
// are not: their counting is not known here, and a number counted
// otherwise than Word counts it would be a wrong one. A paragraph the
// file says is numbered and that is given without a number is counted
// in input.unread_content (numberedDeclared6).

// The changes to a paragraph's properties that are read.
const (
	sprm6Anld    = 12 // sprmPAnld: how the label is made
	sprm6ListLvl = 13 // sprmPNLvlAnm: the kind of list
)

// The kinds of list a paragraph says it is in: 1 to 9 are the levels of
// outline numbering, 10 a numbered list, 11 a list of bullets, and 12 a
// paragraph of a list that has no label of its own.
const (
	lvl6Numbers = 10
	lvl6Bullets = 11
	lvl6NoLabel = 12
)

// What the label is made of: the autonumber descriptor, the first 52
// bytes of [MS-DOC] ANLD80, with the text in bytes of the document's
// code page.
const (
	anldNfc    = 0  // the format of the number; 255 for none: a bullet
	anldBefore = 1  // the characters of text before the number
	anldAfter  = 2  // the characters of text after it
	anldFlags  = 3  // the alignment, and fPrev: the higher levels' numbers come first
	anldFont   = 6  // the font of the label, or a number past the fonts for the paragraph's
	anldStart  = 10 // iStartAt: the first number
	anldTable  = 16 // fNumber1, fNumberAcross, fRestartHdn: numbers in tables, and restarts after headings
	anldText   = 20 // the text before and after the number
	anldSize   = 52
	nfcBullet  = 255
	anldPrev   = 0x04
)

// pap6Size returns the size of what a change to a paragraph's properties
// sets: -1 where a byte gives its length, -2 for a number that is not
// known here, at which the reading of a list of changes ends.
func pap6Size(op byte) int {
	switch op {
	case 4, 5, 6, 7, 8, 9, 10, 11, 13, 14, 24, 25, 29, 37, 44, 50, 51:
		return 1
	case 2, 16, 17, 18, 19, 20, 21, 22, 26, 27, 28, 30, 31, 32, 33, 34, 35, 36, 38, 39, 40, 41, 42, 43, 45, 46, 47, 48, 49:
		return 2
	case 3, 12, 15, 52:
		return -1
	}
	return -2
}

// sprm6Ttp is sprmPFTtp: the paragraph mark ends a row of a table.
const sprm6Ttp = 25

// cellText6 returns the text the paragraph whose mark is at the stream
// offset fc gives a table cell: a paragraph of a list of bullets keeps
// its bullet in front of its text, as a Word 97 cell's list items keep
// their labels, and the bullet alone where the paragraph has no text; a
// paragraph whose label is text alone (textLabel6) keeps that label so.
// The mark that ends a row has none. In a note, as in the body there,
// no bullet is given.
func (r *reader6) cellText6(fc int64, text string) string {
	d := r.d
	if r.inNote {
		return text
	}
	g := d.papx6(fc)
	if ttp6(g) {
		return text
	}
	mark, ok := d.bullet6(g)
	if !ok {
		mark, ok = d.textLabel6(g, d.istd(fc))
	}
	if !ok {
		return text
	}
	// The label is text of the cell, cleaned and counted with it.
	mark, n := r.marker(mark)
	r.cleaned.Add(n)
	if text == "" {
		return mark
	}
	return mark + " " + text
}

// ttp6 reports whether the changes g say the paragraph mark ends a row.
func ttp6(g []byte) bool {
	ttp := false
	for len(g) > 0 {
		n := pap6Size(g[0])
		if n == -1 {
			if len(g) < 2 {
				break
			}
			n = 1 + int(g[1])
		}
		if n < 0 || 1+n > len(g) {
			break
		}
		if g[0] == sprm6Ttp {
			ttp = g[1] != 0
		}
		g = g[1+n:]
	}
	return ttp
}

// papx6 returns the changes to the properties of the paragraph whose
// last character is at the stream offset fc, or nil.
func (d *Doc6) papx6(fc int64) []byte {
	g, _ := d.papxRun6(fc)
	return g
}

// papxRun6 returns what papx6 does, and where the run of the stream
// those changes cover ends: a paragraph ends at the last character of
// its run. end is -1 where there is no run.
func (d *Doc6) papxRun6(fc int64) (g []byte, end int64) {
	t := &d.bins
	i := sort.Search(len(t.pns), func(i int) bool { return int64(t.fcs[i+1]) > fc })
	if i >= len(t.pns) || int64(t.fcs[i]) > fc {
		return nil, -1
	}
	at := int64(t.pns[i]) * 512
	if at+512 > int64(len(d.stream)) {
		return nil, -1
	}
	page := d.stream[at : at+512]
	n := int(page[511])
	if n == 0 || 4*(n+1)+7*n > 511 {
		return nil, -1
	}
	j := sort.Search(n, func(j int) bool { return int64(le.Uint32(page[4*j+4:])) > fc })
	if j >= n || int64(le.Uint32(page[4*j:])) > fc {
		return nil, -1
	}
	end = int64(le.Uint32(page[4*j+4:]))
	// The run's entry: where its properties are in the page, in pairs of
	// bytes. They begin with their length in pairs and the style, in two
	// bytes; the changes follow.
	off := 2 * int(page[4*(n+1)+7*j])
	if off == 0 || off+3 > 511 {
		return nil, end
	}
	last := off + 1 + 2*int(page[off])
	if last > 512 || last < off+3 {
		return nil, end
	}
	return page[off+3 : last], end
}

// list6 returns which kind of list the changes g say a paragraph is in,
// 0 for none, and its label's descriptor, or nil.
func list6(g []byte) (kind byte, anld []byte) {
	kind, _, anld = listOwn6(g)
	return kind, anld
}

// listOwn6 returns what list6 does, and whether the changes g set the
// kind of list at all.
func listOwn6(g []byte) (kind byte, set bool, anld []byte) {
	for len(g) > 0 {
		n := pap6Size(g[0])
		if n == -1 {
			if len(g) < 2 {
				break
			}
			n = 1 + int(g[1])
		}
		if n < 0 || 1+n > len(g) {
			break // the end, or a change that is not known here
		}
		switch g[0] {
		case sprm6ListLvl:
			kind, set = g[1], true
		case sprm6Anld:
			anld = g[2 : 1+n]
		}
		g = g[1+n:]
	}
	return kind, set, anld
}

// listOf6 returns which kind of list a paragraph with the changes g, in
// the style istd, is in, and its label's descriptor: each by the
// paragraph's own changes or, where they do not say, by its style's or
// those of the styles that one is based on, as a heading style that
// numbers its headings says it.
func (d *Doc6) listOf6(g []byte, istd int) (kind byte, anld []byte) {
	kind, set, anld := listOwn6(g)
	for depth := 0; (!set || anld == nil) && istd >= 0 && istd < len(d.styles) && depth <= maxStyleDepth; depth++ {
		k, s, a := listOwn6(d.styles[istd].papx)
		if !set && s {
			kind, set = k, true
		}
		if anld == nil {
			anld = a
		}
		istd = d.styles[istd].base
	}
	return kind, anld
}

// numberedDeclared6 reports whether the file says the paragraph with the
// changes g, in the style istd, is numbered: it is in an outline level
// or a numbered list (kinds 1 to 10), as listOf6 finds it; and its
// label's descriptor numbers (its format is not 255, which a bullet's
// is, or a label of text alone: textLabel6), or there is none, and the
// file does not say how. It is what input.unread_content counts where
// no number is given (Read).
func (d *Doc6) numberedDeclared6(g []byte, istd int) bool {
	kind, anld := d.listOf6(g, istd)
	if kind < 1 || kind > lvl6Numbers {
		return false
	}
	return len(anld) == 0 || anld[anldNfc] != nfcBullet
}

// textLabel6 returns the label of a paragraph of an outline level or a
// numbered list (kinds 1 to 10, as listOf6 finds them) whose descriptor
// gives text and no number (format 255): its text before and after the
// place of the number, which is all of the label, and is in the file. In
// a symbol font each character is a code, given as label.Bullet gives
// it. ok is false for any other paragraph, and for a label with nothing
// to show.
func (d *Doc6) textLabel6(g []byte, istd int) (marker string, ok bool) {
	kind, anld := d.listOf6(g, istd)
	if kind < 1 || kind > lvl6Numbers || len(anld) < anldSize || anld[anldNfc] != nfcBullet {
		return "", false
	}
	n := int(anld[anldBefore]) + int(anld[anldAfter])
	if n == 0 || n > anldSize-anldText {
		return "", false
	}
	raw := anld[anldText : anldText+n]
	if font := d.anldFont(anld); symbol.ByName(font) != symbol.None {
		var b strings.Builder
		for _, c := range raw {
			if c != ' ' {
				b.WriteString(label.Bullet(string(rune(c)), font))
			}
		}
		marker = b.String()
	} else {
		marker, _ = charset.DecodeCodePage(d.cp, raw)
		marker = clean.TrimSpace(marker)
	}
	if marker == "" || strings.ContainsFunc(marker, isControl6) {
		return "", false
	}
	return marker, true
}

// bullet6 returns the bullet of a paragraph with the changes g: the
// character a reader sees. ok is false for a paragraph that is not one
// of a list of bullets.
func (d *Doc6) bullet6(g []byte) (mark string, ok bool) {
	kind, anld := list6(g)
	if kind != lvl6Bullets || len(anld) < anldSize || anld[anldNfc] != nfcBullet || anld[anldBefore] == 0 {
		return "", false
	}
	// The bullet is the first character of the label's text, a byte in
	// the label's font: a code of a symbol font, or a character of the
	// document's code page.
	c := anld[anldText]
	font := d.anldFont(anld)
	if symbol.ByName(font) != symbol.None {
		return label.Bullet(string(rune(c)), font), true
	}
	text, _ := charset.DecodeCodePage(d.cp, []byte{c})
	return label.Bullet(text, font), true
}

// anldFont returns the name of the font of the label the descriptor anld
// makes, or "" for the paragraph's.
func (d *Doc6) anldFont(anld []byte) string {
	if ftc := int(le.Uint16(anld[anldFont:])); ftc < len(d.fonts) {
		return d.fonts[ftc]
	}
	return ""
}

// count6 counts the numbers of a story's numbered paragraphs, as Word
// shows them in PDFs it made of the Word 6 and 95 documents of the
// corpus. A run is the paragraphs of lists of numbers, bullets and no
// labels (kinds 10 to 12) that follow one another: its numbered
// paragraphs count from the first number of their descriptor, across
// the others. A paragraph with text that is in none of these lists, an
// outline level's among them, ends the run, and the next counts from its
// first number again. Its labels are the descriptor's format and text.
//
// What Word was not seen to do gives no number, rather than one that may
// be wrong, up to the next paragraph that ends the run: a numbered
// paragraph that is empty or in a table, a run that goes on after an
// empty paragraph or a table, a paragraph whose descriptor is not the
// run's, and the numbering a descriptor sets for tables, after headings
// or with the higher levels' numbers.
type count6 struct {
	state byte
	next  int    // the number of the run's next paragraph
	anld  []byte // the run's descriptor
}

// The states of a run.
const (
	run6None    = iota // no run: a numbered paragraph begins one
	run6Known          // a run whose next number is known
	run6Unknown        // a run whose numbers are not known here
)

// para counts a paragraph with the changes g, and returns its label: ok
// is false for none. alone is false for a paragraph that is empty or in
// a table.
func (c *count6) para(d *Doc6, g []byte, alone bool) (marker string, ok bool) {
	kind, anld := list6(g)
	switch {
	case kind == lvl6Bullets || kind == lvl6NoLabel:
		return "", false // in the run, if there is one
	case kind != lvl6Numbers && alone:
		c.state = run6None // it ends the run
		return "", false
	case kind != lvl6Numbers:
		if c.state == run6None {
			return "", false
		}
	case alone && c.state != run6Unknown:
		n := c.next
		if c.state == run6None && len(anld) >= anldSize {
			n = int(le.Uint16(anld[anldStart:]))
		}
		if c.state == run6Known && !bytes.Equal(anld, c.anld) {
			break
		}
		if marker, ok = d.number6(anld, n); ok {
			c.state, c.next, c.anld = run6Known, n+1, anld
			return marker, true
		}
	}
	c.state = run6Unknown
	return "", false
}

// number6 returns the label of the number n made as the descriptor anld
// says: ok is false for a descriptor whose numbering is not known here.
func (d *Doc6) number6(anld []byte, n int) (marker string, ok bool) {
	if len(anld) < anldSize || anld[anldFlags]&anldPrev != 0 ||
		anld[anldTable] != 0 || anld[anldTable+1] != 0 || anld[anldTable+2] != 0 {
		return "", false
	}
	// The formats Word 6 numbers with: 1, I, i, A and a. None is a
	// language's words, so the language of the paragraph is not asked
	// (as labelLanguage asks it for a Word 97 list).
	code := anld[anldNfc]
	if code > 4 || symbol.ByName(d.anldFont(anld)) != symbol.None {
		return "", false
	}
	before, after := int(anld[anldBefore]), int(anld[anldAfter])
	if before+after > anldSize-anldText {
		return "", false
	}
	num := numbering.FormatNumber(n, numbering.FormatOfCode(int(code)))
	if num == "" {
		return "", false
	}
	text := anld[anldText:]
	pre, _ := charset.DecodeCodePage(d.cp, text[:before])
	post, _ := charset.DecodeCodePage(d.cp, text[before:before+after])
	marker = clean.TrimSpace(pre + num + post)
	if strings.ContainsFunc(marker, isControl6) {
		return "", false
	}
	return marker, true
}

// isControl6 reports whether a character of a label's text is a control
// character with no meaning as text (a C0 control, U+007F): a label that
// holds one is not given. A code point from U+0080 to U+009F is not one:
// it is what a byte its code page gives no character decodes to, and is
// read as the series reads it in every text, where the label is given
// (reader6.marker).
func isControl6(c rune) bool { return c < 0x20 || c == 0x7F }
