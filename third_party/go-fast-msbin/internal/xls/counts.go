package xls

import (
	"slices"
	"sort"

	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
)

// What cleaning changed in a text is counted for text that is given, and
// once. A workbook's text is read before it is known whether it is: the
// shared strings and the names formulas use before any sheet, a cell
// before its row is known to fit and a table to hold it. So what
// cleaning counted is kept with the text, for the few texts that have
// any, and counted where a block gives it:
//
//   - a shared string, and a name formulas use, once for the document,
//     however many cells and formulas give it: each part says which it
//     gives (unit.Tally.Given), and Summary counts them;
//   - the text of a cell that is its own, and its formula, where a table
//     gives the cell (sheet.reads, grid.Sheet.Given).

// counts32 is clean.Counts in 32 bits each: of one string, which is no
// longer than 64K characters, or one formula.
type counts32 struct{ removed, mapped, replaced uint32 }

func (c *counts32) add(n clean.Counts) {
	c.removed += uint32(n.Removed)
	c.mapped += uint32(n.Mapped)
	c.replaced += uint32(n.Replaced)
}

func (c counts32) counts() clean.Counts {
	return clean.Counts{Removed: int(c.removed), Mapped: int(c.mapped), Replaced: int(c.replaced)}
}

// dirtyString is what cleaning counted in a shared string, for one it
// changed. A workbook can have tens of millions of shared strings, so it
// is small.
type dirtyString struct {
	index uint32 // the number of the string
	counts32
}

// dirtyOf returns the place in Book.dirty of the shared string with the
// given number, plus one; 0 for one cleaning changed nothing in.
func (b *Book) dirtyOf(index uint32) int32 {
	i := sort.Search(len(b.dirty), func(i int) bool { return b.dirty[i].index >= index })
	if i < len(b.dirty) && b.dirty[i].index == index {
		return int32(i) + 1
	}
	return 0
}

// keepDirty keeps what cleaning counted in the shared string with the
// given number, which is past those kept before it.
func (b *Book) keepDirty(index uint32, n clean.Counts) {
	if n == (clean.Counts{}) {
		return
	}
	d := dirtyString{index: index}
	d.add(n)
	b.dirty = append(b.dirty, d)
}

// mark keeps what cleaning counted in a name formulas may give, and
// returns the number they mark it by (ptg.FormulaMarks), 0 for a name
// cleaning changed nothing in.
func (b *Book) mark(n clean.Counts) int32 {
	if n == (clean.Counts{}) {
		return 0
	}
	b.marks = append(b.marks, n)
	return int32(len(b.marks))
}

// counted is what cleaning counted in a text, and the texts counted once
// for the document that it gives.
type counted struct {
	clean.Counts
	shared int32   // a shared string (dirtyOf), or 0
	marks  []int32 // names (Book.mark)
}

func (c *counted) none() bool {
	return c.Counts == clean.Counts{} && c.shared == 0 && len(c.marks) == 0
}

// kept returns c to keep, or nil where there is nothing in it.
func kept(c counted) *counted {
	if c.none() {
		return nil
	}
	k := c
	return &k
}

func (c *counted) add(o counted) {
	c.Counts.Add(o.Counts)
	if o.shared != 0 {
		c.shared = o.shared
	}
	if len(o.marks) > 0 {
		c.marks = append(c.marks[:len(c.marks):len(c.marks)], o.marks...)
	}
}

// given is what a part gives that is counted once for the document: a
// shared string by its place in Book.dirty plus one, a name by the number
// formulas mark it by (Book.mark), negated.
type given []int32

func (g *given) add(c counted) {
	if c.shared != 0 {
		*g = append(*g, c.shared)
	}
	for _, m := range c.marks {
		*g = append(*g, -m)
	}
}

// list returns what was given, each once.
func (g given) list() []int32 {
	slices.Sort(g)
	return slices.Clip(slices.Compact(g))
}

// given returns what cleaning counted in the shared strings and in the
// names formulas use that the parts give.
func (b *Book) given(tallies []*unit.Tally) (shared, names clean.Counts) {
	if len(b.dirty) == 0 && len(b.marks) == 0 {
		return shared, names
	}
	strings, marks := make([]bool, len(b.dirty)), make([]bool, len(b.marks))
	for _, t := range tallies {
		for _, n := range t.Given {
			switch {
			case n > 0 && !strings[n-1]:
				strings[n-1] = true
				shared.Add(b.dirty[n-1].counts())
			case n < 0 && !marks[-n-1]:
				marks[-n-1] = true
				names.Add(b.marks[-n-1])
			}
		}
	}
	return shared, names
}

// give counts a text that a block of the sheet gives.
func (sh *sheet) give(c counted) {
	if sh.only == nil { // a reading for a chart gives nothing itself
		sh.cleaned.Add(c.Counts)
		sh.once.add(c)
	}
}

// cellRead is counted, kept for a cell: a sheet can have as many as it
// has cells, so the names, which few formulas have, are apart.
type cellRead struct {
	counts32
	shared int32
}

// readText returns what cleaning counted in the text of the cell whose
// record is being read, to add to.
func (sh *sheet) readText() *counted {
	if sh.textRead == nil {
		sh.textRead = new(counted)
	}
	return sh.textRead
}

// keepRead keeps c for a cell, and returns its number (grid.Cell.Read);
// given a number, it adds c to what is kept under it.
func (sh *sheet) keepRead(read int32, c *counted) int32 {
	if c == nil {
		return read
	}
	if read == 0 {
		sh.reads = append(sh.reads, cellRead{})
		read = int32(len(sh.reads))
	}
	r := &sh.reads[read-1]
	r.add(c.Counts)
	if c.shared != 0 {
		r.shared = c.shared
	}
	if len(c.marks) > 0 {
		if sh.readMarks == nil {
			sh.readMarks = map[int32][]int32{}
		}
		sh.readMarks[read] = append(sh.readMarks[read], c.marks...)
	}
	return read
}

// giveRead counts what is kept under a number: a table gives the cell.
func (sh *sheet) giveRead(read int32) {
	if read != 0 {
		r := &sh.reads[read-1]
		sh.give(counted{r.counts(), r.shared, sh.readMarks[read]})
	}
}
