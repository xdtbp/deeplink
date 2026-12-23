package doc

import (
	"math/bits"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/charset"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// The headers, footers and comments of a document of Word 6 or 95, as
// the files of the corpus lay them out, checked against their LibreOffice
// twins.
//
// The stories of the headers' text follow the notes' text. The first
// are those of the lines above notes, one for each flag of the
// document's grpfIhdt (DOP, its second byte); then, section by section,
// one for each flag of the section's grpfIhdt (sprmSGprfIhdt), in the
// order of the flags: the header of even pages, of odd pages, the footer
// of even pages, of odd pages, the header and the footer of the first
// page, from the low bit (0x01 the header of even pages): in every file
// of the corpus that has headers, odd-page headers and footers alone are
// 0x0A, and the one file whose pages face has 0x0C, footers of even and
// odd pages; and the stories the flags account for are all the stories
// there are. A section with no flag for a kind has
// no story of that kind: it shows the one of the section before it.
//
// A comment's reference is a PLC of character positions with a record
// of 20 bytes each (ATRD): the author's initials, a length and nine characters, and at byte 10
// the author's number among the names of the owners of comments
// (fcGrpStAtnOwners, strings each a length and its characters). The one
// file of the corpus with comments names its three comments' authors so
// (its LibreOffice twin gives the same names).

// Places in the file information block of this version.
const (
	fib6Sed       = 0x88  // the sections: a PLC with a descriptor of 12 bytes each
	fib6AndTxt    = 0x80  // where the comments' texts begin, in their story
	fib6Dop       = 0x150 // the document's properties
	fib6AtnOwners = 0x178 // the names of the comments' authors
)

// The changes to a section that are read.
const (
	sprm6TitlePage = 143 // sprmSFTitlePage: the first page has its own header and footer
	sprm6Ihdt      = 153 // sprmSGprfIhdt: which headers and footers the section has
)

// sep6Size returns the size of what a change to a section sets, as
// pap6Size does: -1 where a byte gives its length, -2 for a number that
// is not known here.
func sep6Size(op byte) int {
	switch {
	case op == 133:
		return -1
	case op == 136 || op == 137:
		return 3
	case op == 140 || op == 141 || op == 144 || op == 145 || op == 148 || op == 149 ||
		op >= 154 && op <= 157 || op == 160 || op == 161 || op >= 164 && op <= 171:
		return 2
	case op >= 131 && op <= 162:
		return 1
	}
	return -2
}

// section6 is what is read of a section.
type section6 struct {
	ihdt  byte // its headers and footers, a flag each
	title bool // its first page has its own header and footer
}

// readSections6 reads the sections. A section's changes (SEPX) are a
// count of their bytes, in two bytes, and the changes.
func (d *Doc6) readSections6(plcSed []byte) {
	_, data := plc(plcSed, 12)
	for i := 0; 12*i+12 <= len(data) && i < maxSections6; i++ {
		var s section6
		fc := int64(le.Uint32(data[12*i+2:]))
		if fc != 0xFFFFFFFF && fc+2 <= int64(len(d.stream)) {
			n := int64(le.Uint16(d.stream[fc:]))
			g := d.stream[fc+2 : min(fc+2+n, int64(len(d.stream)))]
			for len(g) > 0 {
				n := sep6Size(g[0])
				if n == -1 {
					if len(g) < 2 {
						break
					}
					n = 1 + int(g[1])
				}
				if n < 0 || 1+n > len(g) {
					break
				}
				switch g[0] {
				case sprm6Ihdt:
					s.ihdt = g[1]
				case sprm6TitlePage:
					s.title = g[1] != 0
				}
				g = g[1+n:]
			}
		}
		d.sections = append(d.sections, s)
	}
}

// maxSections6 bounds the sections read.
const maxSections6 = 1 << 12

// story6 is a story of the headers' text that is a header or a footer.
type story6 struct {
	section int
	kind    int // 0 to 5, in the order of the flags
	lo, hi  int64
}

// headerStories returns the stories of the headers and footers, in the
// order they are stored, and the stories past those the flags account
// for, which are not known to be either.
func (d *Doc6) headerStories() (stories []story6, others [][2]int64) {
	at := 0
	if len(d.dop) >= 2 {
		at = bits.OnesCount8(d.dop[1]) // the lines above notes
	}
	base := d.ccpText + d.ccpFtn
	story := func(i int) (lo, hi int64, ok bool) {
		if i+1 >= len(d.hdd) {
			return 0, 0, false
		}
		lo, hi = base+d.hdd[i], base+min(d.hdd[i+1], d.ccpHdd)
		return lo, hi, lo < hi
	}
	for s, sec := range d.sections {
		for kind := range 6 {
			if sec.ihdt&(1<<kind) == 0 {
				continue
			}
			if lo, hi, ok := story(at); ok {
				stories = append(stories, story6{section: s, kind: kind, lo: lo, hi: hi})
			}
			at++
		}
	}
	// The story after the last is the mark Word places past them all.
	for i := at; i+2 < len(d.hdd); i++ {
		if lo, hi, ok := story(i); ok {
			others = append(others, [2]int64{lo, hi})
		}
	}
	return stories, others
}

// switchedOff6 reports whether a header or footer story is one the
// document's own settings switch off, as Doc.switchedOff says for Word
// 97: an even-page one where the pages do not face, a first-page one
// where no section that shows it has a first page of its own. A section
// shows its own story of a kind or, where it has none, the one the
// section before it shows.
func (d *Doc6) switchedOff6(st story6) bool {
	switch st.kind {
	case 0, 2:
		return len(d.dop) > 0 && d.dop[0]&1 == 0
	case 4, 5:
		for s := st.section; s < len(d.sections); s++ {
			if s > st.section && d.sections[s].ihdt&(1<<st.kind) != 0 {
				break
			}
			if d.sections[s].title {
				return false
			}
		}
		return true
	}
	return false
}

// readComments6 reads where the comments are referred to and their
// texts, and their authors' names.
func (d *Doc6) readComments6(part func(at int) []byte) {
	var data []byte
	d.atn.refs, data = plc(part(fib6AndRef), 20)
	if len(d.atn.refs) > 0 {
		d.atn.refs = d.atn.refs[:len(d.atn.refs)-1]
	}
	if len(d.atn.refs) > maxNotes {
		d.lost.Add(warn.CapNotes, int64(len(d.atn.refs)-maxNotes))
		d.atn.refs = d.atn.refs[:maxNotes]
	}
	d.atnAuthor = make([]uint16, len(d.atn.refs))
	for i := range d.atnAuthor {
		d.atnAuthor[i] = 0xFFFF
		if 20*i+12 <= len(data) {
			d.atnAuthor[i] = le.Uint16(data[20*i+10:])
		}
	}
	d.atn.text, _ = plc(part(fib6AndTxt), 0)
	past := 0
	for b := part(fib6AtnOwners); len(b) > 0; {
		n := int(b[0])
		if 1+n > len(b) {
			break
		}
		if len(d.authors) >= maxNotes {
			past++
			b = b[1+n:]
			continue
		}
		text, _ := charset.DecodeCodePage(d.cp, b[1:1+n])
		// As the file has it: it is cleaned, and what cleaning does to
		// it counted, where it is given with a comment (comments).
		d.authors = append(d.authors, text)
		b = b[1+n:]
	}
	d.lost.Add(warn.CapAuthors, int64(past))
}

// comments6 returns the comments referred to in the paragraph whose
// characters are cp0 up to end: their text as the lines of one block,
// and their author's name.
func (r *reader6) comments6(cp0, end int64) []gofastcore.Block {
	d := r.d
	var out []gofastcore.Block
	base := d.ccpText + d.ccpFtn + d.ccpHdd
	from, to := d.atn.between(cp0, end+1)
	for i := from; i < to && i+1 < len(d.atn.text); i++ {
		lo, hi := base+d.atn.text[i], base+d.atn.text[i+1]
		if hi > base+d.ccpAtn || hi <= lo {
			continue
		}
		c := &reader6{d: d, ctx: r.ctx, room: r.room, inNote: true}
		text, spans, display, beside := joinLines(&r.joined, c.story(lo, hi))
		r.merge(c)
		if text != "" {
			b := gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Spans: spans, Display: display,
				Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteComment},
				Loc:   r.loc(lo, hi-lo)}
			if who := int(d.atnAuthor[i]); who < len(d.authors) {
				name, n := clean.StringCounts([]byte(d.authors[who]), clean.Prose)
				if author := clean.Label(name); author != "" {
					r.cleaned.Add(n)
					b.Attrs[gofastcore.AttrAuthor] = author
				}
			}
			out = append(out, b)
		}
		out = append(out, beside...)
	}
	return out
}

// loc is the Location of the n characters from cp (charsLoc), noting
// that it cut one.
func (r *reader6) loc(cp, n int64) gofastcore.Location {
	loc, cut := charsLoc(cp, n)
	r.charsCut = r.charsCut || cut
	return loc
}

// merge adds what a reader of a story inside the one r reads found.
func (r *reader6) merge(c *reader6) {
	r.cut = r.cut || c.cut
	r.cutTables = append(r.cutTables, c.cutTables...)
	r.undecoded += c.undecoded
	r.unmapped += c.unmapped
	for _, cp := range c.cps {
		r.addCP(cp)
	}
	r.lost.Merge(&c.lost)
	r.cleaned.Add(c.cleaned)
	if r.keepCounts {
		r.textCounts = append(r.textCounts, c.textCounts...)
	}
	r.charsCut = r.charsCut || c.charsCut
	r.external += c.external
	r.programs += c.programs
	r.unnumbered += c.unnumbered
	r.buttons += c.buttons
	r.scripts += c.scripts
	r.prints += c.prints
}

// headersFooters6 reads the headers and footers as Word 97's are read
// (reader.headersFooters): a header or footer is given once for each
// text it has, declared hidden where no story that is shown has it; a
// table in one is one block, its rows on lines and its cells parted by
// tabs; a note in one (a field's code) is given each time a story has it.
func (r *reader6) headersFooters6() (headers, footers []gofastcore.Block) {
	type given struct {
		header bool
		at     int
		shown  bool
	}
	seen := map[string]*given{}
	stories, _ := r.d.headerStories()
	for _, st := range stories {
		kind := gofastcore.KindHeader
		if st.kind == 2 || st.kind == 3 || st.kind == 5 {
			kind = gofastcore.KindFooter
		}
		off := r.d.switchedOff6(st)
		c := &reader6{d: r.d, ctx: r.ctx, room: r.room, inNote: true, keepCounts: true}
		// add gives the block b, made of the block from of the story.
		add := func(b, from gofastcore.Block) {
			if b.Kind == gofastcore.KindNote {
				if off {
					b.SetDisplayWhole(gofastcore.DisplayHidden)
				}
				if kind == gofastcore.KindHeader {
					headers = append(headers, b)
				} else {
					footers = append(footers, b)
				}
				return
			}
			if b.Text == "" {
				return
			}
			key := kind.String() + "\x00" + b.Text
			if g := seen[key]; g != nil {
				g.shown = g.shown || !off
				c.cleaned = warn.Less(c.cleaned, takeCounts(&c.textCounts, &from))
				return
			}
			b.Kind, b.Level, b.Marker, b.Ordered, b.Attrs = kind, 0, "", false, nil
			if kind == gofastcore.KindHeader {
				seen[key] = &given{header: true, at: len(headers), shown: !off}
				headers = append(headers, b)
			} else {
				seen[key] = &given{at: len(footers), shown: !off}
				footers = append(footers, b)
			}
		}
		for _, b := range c.story(st.lo, st.hi) {
			if b.Kind != gofastcore.KindTable {
				add(b, b)
				continue
			}
			r.joined.AddTable(b.Table, b.DisplayWhole())
			text, spans, display := r.joined.Finish()
			add(gofastcore.Block{Kind: kind, Text: text, Spans: spans, Display: display, Loc: b.Loc}, b)
		}
		r.merge(c)
	}
	for _, g := range seen {
		switch {
		case g.shown:
		case g.header:
			headers[g.at].SetDisplayWhole(gofastcore.DisplayHidden)
		default:
			footers[g.at].SetDisplayWhole(gofastcore.DisplayHidden)
		}
	}
	return headers, footers
}
