package xls

import (
	"sort"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/ptg"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// choiceList is a drop-down list: the cells it is for and its values. It
// is a data validation of type list.
type choiceList struct {
	ranges []grid.Rect
	values []string // the values, where the file writes them out
	source string   // otherwise the reference or formula they come from
	arrow  bool     // the drop-down arrow is shown
	// cleaned is what cleaning counted in source.
	cleaned counted
}

// validationMessage is the text a validation shows: its input message
// when a cell it is for is selected (its title and text) and its error
// message when what is typed is refused.
type validationMessage struct {
	ranges  []grid.Rect
	texts   [4]string       // in the order of validationAttrs
	cleaned [4]clean.Counts // what cleaning counted in each
}

// validationAttrs are the names go-fast-ooxml gives the texts of a
// validation, as a .xlsx file's attributes name them.
var validationAttrs = [...]string{"promptTitle", "prompt", "errorTitle", "error"}

// validation reads a Dv record: a rule for what cells may hold ([MS-XLS]
// 2.4.95). The texts of its messages are kept, of any kind of rule, and
// a list's values: the other kinds of rule offer nothing to choose
// from.
func (sh *sheet) validation(b []byte) {
	if len(b) < 4 {
		return
	}
	const (
		typeList      = 3
		fStrLookup    = 0x00000080 // the list is written out, its values parted by zeros
		fSuppressComb = 0x00000200 // the arrow is not shown
	)
	flags := le.Uint32(b)
	isList := flags&0xF == typeList
	c := &sh.c
	c.b = b[4:]
	// The titles of the prompt and of the error message, then their
	// texts. Excel writes an empty one as a single zero character.
	var msg validationMessage
	said := false
	for _, i := range [4]int{0, 2, 1, 3} {
		raw, ok := c.str(reuse(sh.raw))
		sh.raw = raw
		if !ok {
			return
		}
		if len(raw) == 1 && raw[0] == 0 {
			continue
		}
		out, n := clean.AppendCounts(reuse(sh.out), raw, clean.Ligatures)
		sh.out = out
		msg.texts[i], msg.cleaned[i] = strings.TrimSpace(string(out)), n
		if msg.texts[i] == "" {
			sh.cleaned.Add(n) // nothing is left of it: no block gives it
		}
		said = said || msg.texts[i] != ""
	}
	if said && len(sh.messages) >= warn.MaxChoiceLists {
		sh.lost.Add(warn.CapValidationMessages, 1)
		said = false
	}
	if isList && len(sh.lists) >= warn.MaxChoiceLists {
		sh.lost.Add(warn.CapChoiceLists, 1)
		isList = false
	}
	if !said && !isList {
		return
	}
	// The two formulas: each a length, two bytes not used, the tokens.
	formula := func() ([]byte, bool) {
		if len(c.b) < 4 {
			return nil, false
		}
		n := int(le.Uint16(c.b))
		if n > len(c.b)-4 {
			return nil, false
		}
		f := c.b[4 : 4+n]
		c.b = c.b[4+n:]
		return f, true
	}
	first, ok := formula()
	if !ok {
		return
	}
	if _, ok := formula(); !ok || len(c.b) < 2 {
		return
	}
	var ranges []grid.Rect
	refs := c.b[2:]
	for n := int(le.Uint16(c.b)); n > 0 && len(refs) >= 8; n, refs = n-1, refs[8:] {
		if sh.listRanges >= warn.MaxChoiceRanges {
			sh.lost.Add(warn.CapChoiceRanges, 1)
			continue
		}
		r := grid.Rect{R0: int32(le.Uint16(refs)), R1: int32(le.Uint16(refs[2:])), C0: int32(le.Uint16(refs[4:])), C1: int32(le.Uint16(refs[6:]))}
		if r.R0 <= r.R1 && r.C0 <= r.C1 && r.C1 < grid.MaxCols {
			ranges = append(ranges, r)
			sh.listRanges++
		}
	}
	if len(ranges) == 0 {
		return
	}
	if said {
		msg.ranges = ranges
		sh.messages = append(sh.messages, msg)
	}
	if !isList || len(first) == 0 {
		return
	}
	v := choiceList{arrow: flags&fSuppressComb == 0, ranges: ranges}
	if flags&fStrLookup != 0 && first[0] == 0x17 {
		// One string, the values parted by zero characters.
		text, ok := ptg.Formula(first, nil, &sh.b.formulas, ptg.Place{})
		if !ok || len(text) < 2 {
			return
		}
		inner := strings.ReplaceAll(text[1:len(text)-1], `""`, `"`)
		v.values = strings.Split(inner, "\x00")
	} else {
		// A reference or a formula, relative to the first cell the list
		// is for.
		at := v.ranges[0]
		text, cleaned, ok := formulaText(first, nil, &sh.b.formulas, ptg.Place{Row: at.R0, Col: at.C0})
		if !ok {
			sh.unreadFormulas++
			return
		}
		var n clean.Counts
		v.source, n = blockFormula(text)
		v.cleaned = cleaned
		v.cleaned.Add(n)
	}
	sh.lists = append(sh.lists, v)
}

// choices returns the sheet's drop-down lists as note blocks, each at the
// first cell it is for. A list written out in the file gives its values,
// one per line; one taken from cells or worked out by a formula gives the
// formula, since those values are in the text where the cells are. A list
// whose arrow the file hides, or whose cells are all in hidden rows or
// columns, is declared hidden. After them come the messages of the
// validations, as attribute notes that carry what the file declares of
// their cells.
func (sh *sheet) choices() []grid.Placed {
	var out []grid.Placed
	for i := range sh.lists {
		v := &sh.lists[i]
		var sb strings.Builder
		cleaned := v.cleaned // counted if a block gives the list
		if v.source != "" {
			text, counts := clean.StringCounts([]byte(v.source), clean.Prose)
			cleaned.Add(counts)
			if text != "" {
				sb.WriteString("=" + text)
			}
		}
		for _, value := range v.values {
			text, counts := clean.StringCounts([]byte(value), clean.Prose)
			cleaned.Add(counts)
			// A value is one line.
			text = strings.NewReplacer("\n", " ", "\t", " ").Replace(text)
			if text == "" {
				continue // an empty value offers nothing
			}
			if sb.Len() > 0 {
				sb.WriteByte('\n')
			}
			sb.WriteString(text)
		}
		if sb.Len() == 0 {
			sh.give(cleaned) // nothing is left of it: no block gives it
			continue
		}
		where := rangesName(v.ranges)
		if !sh.room.Take(gofastcore.BlockCost + sb.Len() + len(where)) {
			if sh.g.Cut == "" {
				sh.g.Cut = warn.TextLimit
			}
			break
		}
		sh.give(cleaned)
		b := gofastcore.Block{Kind: gofastcore.KindNote, Text: sb.String(), Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteChoices}}
		b.Loc.Range = where
		if !v.arrow || sh.allHidden(v.ranges) {
			b.Display = gofastcore.DisplayHidden
		}
		first := firstOf(v.ranges)
		out = append(out, grid.Placed{Row: first.R0, Col: first.C0, Block: b})
	}
	sh.lists = nil
	// The messages of validations: an attribute note for each text, at
	// the cells it is for, its attribute's name in Attrs["attribute"],
	// as go-fast-ooxml gives a .xlsx file's. The note sets no reason of
	// its own and carries what the file declares of the cells the
	// attribute is on, as their content does: hidden where every cell
	// of its ranges is in a hidden row or a hidden column, which are
	// the rows and columns the table's regions are made of (allHidden,
	// as for a list's choices above); on a hidden sheet it is hidden as
	// every block of the part is (Part.Finish). Cells of which some are
	// shown show the message.
	for _, m := range sh.messages {
		where := rangesName(m.ranges)
		first := firstOf(m.ranges)
		var display gofastcore.Display
		if sh.allHidden(m.ranges) {
			display = gofastcore.DisplayHidden
		}
		for i, text := range m.texts {
			if text == "" {
				continue
			}
			if !sh.room.Take(gofastcore.BlockCost + len(text) + len(where)) {
				if sh.g.Cut == "" {
					sh.g.Cut = warn.TextLimit
				}
				sh.messages = nil
				return out
			}
			sh.cleaned.Add(m.cleaned[i])
			b := gofastcore.Block{Kind: gofastcore.KindNote, Text: text, Display: display,
				Attrs: map[string]string{gofastcore.AttrNoteType: gofastcore.NoteAttribute, "attribute": validationAttrs[i]}}
			b.Loc.Range = where
			out = append(out, grid.Placed{Row: first.R0, Col: first.C0, Block: b})
		}
	}
	sh.messages = nil
	return out
}

// rangesName writes ranges as a sheet does: a cell by its name, a range
// as two, separated by spaces.
func rangesName(ranges []grid.Rect) string {
	var where strings.Builder
	for k, r := range ranges {
		if k > 0 {
			where.WriteByte(' ')
		}
		if r.R0 == r.R1 && r.C0 == r.C1 {
			where.WriteString(grid.CellName(r.R0, r.C0))
		} else {
			where.WriteString(grid.RangeName(r))
		}
	}
	return where.String()
}

// firstOf returns the range that begins first, row by row.
func firstOf(ranges []grid.Rect) grid.Rect {
	first := ranges[0]
	for _, r := range ranges[1:] {
		if r.R0 < first.R0 || r.R0 == first.R0 && r.C0 < first.C0 {
			first = r
		}
	}
	return first
}

// allHidden reports whether every cell of the ranges is in a hidden row or
// a hidden column. The hidden rows are in order with no row twice, and
// the hidden columns in order, as runs that do not touch.
func (sh *sheet) allHidden(ranges []grid.Rect) bool {
	rows, cols := sh.g.HiddenRows, sh.g.HiddenCols
	for _, r := range ranges {
		i := sort.Search(len(rows), func(i int) bool { return rows[i] >= r.R0 })
		j := i + int(r.R1-r.R0)
		if j < len(rows) && rows[i] == r.R0 && rows[j] == r.R1 {
			continue
		}
		k := sort.Search(len(cols), func(k int) bool { return cols[k].Hi >= r.C0 })
		if k < len(cols) && cols[k].Lo <= r.C0 && cols[k].Hi >= r.C1 {
			continue
		}
		return false
	}
	return true
}
