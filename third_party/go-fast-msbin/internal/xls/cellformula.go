package xls

import (
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/ptg"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// The formulas of cells, read back as text with Options.Cells. A formula
// that cannot be read back is left out and counted: wrong text would be
// worse than none.

// formulaText reads a compiled formula back as text, in the shared
// model's form: valid UTF-8 with no control characters, which a string in
// a formula may hold. cleaned is what cleaning counted in it, and the
// names it gives, to count where the formula is given.
func formulaText(rgce, extra []byte, book *ptg.Book, at ptg.Place) (text string, cleaned counted, ok bool) {
	text, cleaned.marks, ok = ptg.FormulaMarks(rgce, extra, book, at)
	if !ok {
		return "", counted{}, false
	}
	if clean.Plain([]byte(text)) {
		return text, cleaned, true
	}
	text, cleaned.Counts = clean.StringCounts([]byte(text), clean.Verbatim)
	if len(text) > warn.MaxFormula {
		// The bound is on the formula as it is given: a code point from
		// U+0080 to U+009F is two bytes read and three written.
		return "", counted{}, false
	}
	return text, cleaned, true
}

// blockFormula is a formula as the text of a block has it: the ligatures a
// string in it may hold are written out, as in all block text; and what
// cleaning counted in doing so.
func blockFormula(text string) (string, clean.Counts) {
	return clean.StringCounts([]byte(text), clean.Ligatures)
}

// sharedFormula is a formula several cells share: written once, with
// references relative to the cell that uses it ([MS-XLS] 2.4.260).
type sharedFormula struct {
	rgce, extra []byte
}

// detailRef names the detail of a cell whose formula follows it.
type detailRef struct {
	at    pos
	base  pos  // the first cell of the range that shares the formula
	index int  // of its detail, or -1 while the cell has none
	blank bool // the detail is of a cell that shows nothing (sheet.blanks)
}

// What reading a formula back came to.
const (
	formulaRead   = iota
	formulaWaits  // it is shared, and the shared formula follows
	formulaUnread // it cannot be read back
	formulaNone   // the cell has no formula of its own: part of an array, or a what-if table
)

// recordFormula reads the formula of a Formula record back, for the cell at
// row and col: its text, what cleaning counted in it, and what reading
// it came to.
func (sh *sheet) recordFormula(b []byte, row, col int32) (string, counted, int) {
	if len(b) < 22 {
		return "", counted{}, formulaUnread
	}
	cce := int(le.Uint16(b[20:]))
	if cce > len(b)-22 {
		return "", counted{}, formulaUnread
	}
	rgce, extra := b[22:22+cce], b[22+cce:]
	if exp, ok := ptg.ExpOf(rgce); ok {
		base := pos{exp.Row, exp.Col}
		f, known := sh.shared[base]
		switch {
		case known && f.rgce == nil:
			// An array formula: the cell that begins it has it.
			return "", counted{}, formulaNone
		case known:
			return readAs(formulaText(f.rgce, f.extra, &sh.b.formulas, ptg.Place{Row: row, Col: col}))
		}
		sh.waiting = &detailRef{at: pos{row, col}, base: base, index: -1}
		return "", counted{}, formulaWaits
	}
	if len(rgce) > 0 && rgce[0] == 0x02 {
		return "", counted{}, formulaNone // a cell of a what-if table
	}
	return readAs(formulaText(rgce, extra, &sh.b.formulas, ptg.Place{Row: row, Col: col}))
}

// readAs is what formulaText returns, with what it came to.
func readAs(text string, cleaned counted, ok bool) (string, counted, int) {
	if !ok {
		return "", counted{}, formulaUnread
	}
	return text, cleaned, formulaRead
}

// cellFormula sets the formula of the cell being read, if it can be read
// back.
func (sh *sheet) cellFormula(b []byte, row, col int32) {
	sh.waiting = nil
	text, cleaned, state := sh.recordFormula(b, row, col)
	switch state {
	case formulaRead:
		sh.formula, sh.formulaRead = text, kept(cleaned)
	case formulaUnread:
		sh.unreadFormulas++
	}
}

// sharedFormula reads a ShrFmla record: the formula that the cell before
// it, and others of its range, share.
func (sh *sheet) sharedFormula(b []byte) {
	w := sh.waiting
	sh.waiting = nil
	if w == nil || len(b) < 10 {
		return
	}
	cce := int(le.Uint16(b[8:]))
	if cce > len(b)-10 {
		sh.unreadFormulas++
		return
	}
	if len(sh.shared) >= warn.MaxSharedFormulas {
		sh.lost.Add(warn.CapSharedFormulas, 1)
		return
	}
	if sh.shared == nil {
		sh.shared = map[pos]sharedFormula{}
	}
	f := sharedFormula{rgce: b[10 : 10+cce], extra: b[10+cce:]}
	sh.shared[w.base] = f
	sh.settle(w, f)
}

// arrayFormula reads an Array record: the formula of a range of cells
// that give its results together. The first cell has the formula, as an
// .xlsx file writes it; the others have none.
func (sh *sheet) arrayFormula(b []byte) {
	w := sh.waiting
	sh.waiting = nil
	if w == nil || len(b) < 14 {
		return
	}
	if sh.shared == nil {
		sh.shared = map[pos]sharedFormula{}
	}
	if len(sh.shared) < warn.MaxSharedFormulas {
		sh.shared[w.base] = sharedFormula{} // marks the range as an array's
	}
	if w.at != w.base {
		return
	}
	cce := int(le.Uint16(b[12:]))
	if cce > len(b)-14 {
		sh.unreadFormulas++
		return
	}
	sh.settle(w, sharedFormula{rgce: b[14 : 14+cce], extra: b[14+cce:]})
}

// settle gives the cell that was waiting its formula.
func (sh *sheet) settle(w *detailRef, f sharedFormula) {
	text, cleaned, ok := formulaText(f.rgce, f.extra, &sh.b.formulas, ptg.Place{Row: w.at.row, Col: w.at.col})
	if !ok {
		sh.unreadFormulas++
		return
	}
	switch {
	case w.blank && w.index < len(sh.blanks) && sh.blanks[w.index].at == w.at:
		d := &sh.blanks[w.index]
		d.formula, d.cell = text, sh.keepRead(d.cell, kept(cleaned))
		sh.pending += int64(len(text))
	case !w.blank && w.index >= 0 && w.index < len(sh.details) && sh.details[w.index].at == w.at:
		sh.details[w.index].formula = text
		c := &sh.g.Cells[sh.details[w.index].cell]
		c.Read = sh.keepRead(c.Read, kept(cleaned))
		sh.rowBytes += int64(len(text)) // as add counts the formula of a cell
	case sh.strWait && sh.strAt == w.at:
		sh.strFormula, sh.strRead = text, kept(cleaned) // its result is a string, which follows
	}
}

// sharedAfter reads the formula that the record after the current one
// gives the cell at row and col, for a reading of formulas alone (a macro
// sheet's). The cursor is left on that record.
func (sh *sheet) sharedAfter(row, col int32) (string, counted, int) {
	w := sh.waiting
	sh.waiting = nil
	c := &sh.c
	following, ok := c.peek()
	if w == nil || !ok {
		return "", counted{}, formulaUnread
	}
	switch following {
	case recShrFmla:
		c.record(c.next)
		b := c.b
		if len(b) < 10 || int(le.Uint16(b[8:])) > len(b)-10 {
			return "", counted{}, formulaUnread
		}
		cce := int(le.Uint16(b[8:]))
		f := sharedFormula{rgce: b[10 : 10+cce], extra: b[10+cce:]}
		if sh.shared == nil {
			sh.shared = map[pos]sharedFormula{}
		}
		if len(sh.shared) < warn.MaxSharedFormulas {
			sh.shared[w.base] = f
		}
		return readAs(formulaText(f.rgce, f.extra, &sh.b.formulas, ptg.Place{Row: row, Col: col}))
	case recArray:
		c.record(c.next)
		b := c.b
		if len(b) < 14 || int(le.Uint16(b[12:])) > len(b)-14 {
			return "", counted{}, formulaUnread
		}
		cce := int(le.Uint16(b[12:]))
		if sh.shared == nil {
			sh.shared = map[pos]sharedFormula{}
		}
		if len(sh.shared) < warn.MaxSharedFormulas {
			sh.shared[w.base] = sharedFormula{}
		}
		return readAs(formulaText(b[14:14+cce], b[14+cce:], &sh.b.formulas, ptg.Place{Row: row, Col: col}))
	}
	return "", counted{}, formulaNone
}
