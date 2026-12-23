package xls

import (
	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// textObject reads the text of a drawing object (the TxO record and the
// CONTINUE records after it, [MS-XLS] 2.4.329). The text of a note is
// kept under the object's number, for the Note record that names it.
func (sh *sheet) textObject(b []byte) {
	if !sh.objNote || len(b) < 14 {
		return
	}
	sh.objNote = false
	cch := int(le.Uint16(b[10:]))
	c := &sh.c
	if cch == 0 || !c.cont() || len(c.b) == 0 {
		return
	}
	if len(sh.noteText) >= warn.MaxComments {
		return // counted when its note is met
	}
	wide := c.b[0]&1 != 0
	c.b = c.b[1:]
	raw, _ := c.chars(reuse(sh.raw), cch, wide)
	sh.raw = raw
	if sh.noteText == nil {
		sh.noteText = map[uint16]string{}
	}
	text, counts := clean.StringCounts(raw, clean.Prose)
	sh.noteText[sh.objID] = text
	sh.readNote(sh.objID, counts)
}

// readNote keeps what cleaning counted in the text of a note, which is
// counted where a block gives it (comments).
func (sh *sheet) readNote(obj uint16, counts clean.Counts) {
	if counts == (clean.Counts{}) {
		return
	}
	if sh.noteRead == nil {
		sh.noteRead = map[uint16]clean.Counts{}
	}
	had := sh.noteRead[obj]
	had.Add(counts)
	sh.noteRead[obj] = had
}

// note reads a Note record: the cell a comment is on, the object that
// holds its text and its author ([MS-XLS] 2.4.179).
func (sh *sheet) note(b []byte) {
	if len(b) < 8 {
		return
	}
	if len(sh.notes) >= warn.MaxComments {
		sh.lost.Add(warn.CapComments, 1)
		return
	}
	n := comment{row: int32(le.Uint16(b)), col: int32(le.Uint16(b[2:])), obj: le.Uint16(b[6:])}
	c := &sh.c
	c.b = b[8:]
	if raw, ok := c.str(reuse(sh.raw)); ok {
		author, counts := clean.StringCounts(raw, clean.Prose)
		n.author, n.cleaned = sh.lost.Name(author), counts
		sh.raw = raw
	}
	sh.notes = append(sh.notes, n)
}

// note5 reads a Note record of Excel 5 or 95: the cell a comment is on,
// the length of its text and the text, which goes on in Note records
// with a row of 0xFFFF where it is longer than a record.
func (sh *sheet) note5(b []byte) {
	if len(b) < 6 {
		return
	}
	row, length := le.Uint16(b), int(le.Uint16(b[4:]))
	c := &sh.c
	c.b = b[6:]
	raw, _ := c.bytes(reuse(sh.raw), min(length, len(c.b)))
	sh.raw = raw
	text, counts := clean.StringCounts(raw, clean.Prose)
	if row == 0xFFFF {
		// More of the text of the note before.
		if n := len(sh.notes); n > 0 && sh.noteText != nil {
			sh.noteText[sh.notes[n-1].obj] += text
			sh.readNote(sh.notes[n-1].obj, counts)
		}
		return
	}
	if len(sh.notes) >= warn.MaxComments {
		sh.lost.Add(warn.CapComments, 1)
		return
	}
	// The text is kept as that of an object numbered by the note's place.
	n := comment{row: int32(row), col: int32(le.Uint16(b[2:])), obj: uint16(len(sh.notes))}
	if sh.noteText == nil {
		sh.noteText = map[uint16]string{}
	}
	sh.noteText[n.obj] = text
	sh.readNote(n.obj, counts)
	sh.notes = append(sh.notes, n)
}

// comments returns the comments of the sheet as notes at their cells.
func (sh *sheet) comments() []grid.Placed {
	var out []grid.Placed
	for _, n := range sh.notes {
		text := sh.noteText[n.obj]
		if text == "" {
			sh.cleaned.Add(sh.noteRead[n.obj]) // nothing is left of it: no block gives it
			continue
		}
		if n.col >= grid.MaxCols {
			continue
		}
		if !sh.room.Take(gofastcore.BlockCost + len(text)) {
			if sh.g.Cut == "" {
				sh.g.Cut = warn.TextLimit
			}
			break
		}
		b := gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteComment}}
		sh.cleaned.Add(sh.noteRead[n.obj])
		if n.author != "" {
			sh.cleaned.Add(n.cleaned)
			b.Attrs[gofastcore.AttrAuthor] = n.author
		}
		b.Loc.Range = grid.CellName(n.row, n.col)
		out = append(out, grid.Placed{Row: n.row, Col: n.col, Block: b})
	}
	return out
}

// hyperlink reads an HLink record: a range of cells and where they link
// to, an address outside the file or a place in the workbook ([MS-XLS]
// 2.4.140: the range, the class identifier of a hyperlink object, and the
// object, [MS-OSHARED] 2.3.7.1).
func (sh *sheet) hyperlink(b []byte) {
	if len(b) < 32 {
		return
	}
	if len(sh.links)+len(sh.linkAt) >= warn.MaxLinks {
		sh.lost.Add(warn.CapLinks, 1)
		return
	}
	at := grid.Rect{R0: int32(le.Uint16(b)), R1: int32(le.Uint16(b[2:])), C0: int32(le.Uint16(b[4:])), C1: int32(le.Uint16(b[6:]))}
	if at.R0 > at.R1 || at.C0 > at.C1 {
		return
	}
	target := officeart.HyperlinkTarget(b[24:])
	href := sh.lost.Address(target)
	if href == "" {
		return
	}
	if n := int64(at.R1-at.R0+1) * int64(at.C1-at.C0+1); n > linkSpread {
		sh.links = append(sh.links, link{at, href})
		return
	}
	if sh.linkAt == nil {
		sh.linkAt = map[pos]string{}
	}
	// A cell given two links has the later: the one a file adds after
	// another is the one it means.
	for r := at.R0; r <= at.R1; r++ {
		for c := at.C0; c <= at.C1; c++ {
			sh.linkAt[pos{r, c}] = href
		}
	}
}

// hrefOf returns where the cell at p links to, or "".
func (sh *sheet) hrefOf(p pos) string {
	if h, ok := sh.linkAt[p]; ok {
		return h
	}
	for i := len(sh.links) - 1; i >= 0; i-- {
		if l := &sh.links[i]; p.row >= l.at.R0 && p.row <= l.at.R1 && p.col >= l.at.C0 && p.col <= l.at.C1 {
			return l.href
		}
	}
	return ""
}
