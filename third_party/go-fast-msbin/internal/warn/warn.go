// Package warn holds what the readers share in saying what a fixed bound
// left out, and the messages of warnings several of them raise. The
// codes are go-fast-core's: this library has none of its own.
package warn

import (
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/go-fast-docs/go-fast-core"
)

// ErrText is what a reader ends with when the document has taken all the
// text it may hold (gofastcore.Limits.MaxTextBytes).
var ErrText = errors.New(TextLimit)

// TextLimit says the text budget ran out, worded by go-fast-core as in
// every library; what it cut follows it in a message of its own.
var TextLimit = gofastcore.TextLimitMessage("")

// Unmapped is the message of gofastcore.WarnTextUnmappedGlyphs: n codes of
// a symbol font that have no character in Unicode.
func Unmapped(n int) string {
	return strconv.Itoa(n) + " characters of a symbol font that have no character in Unicode appear as U+FFFD"
}

// RowFit takes a table's room from the text budget as its rows are read:
// gofastcore.BlockCost for the block with its first row,
// gofastcore.RowCost for each row, and gofastcore.CellCost for each cell
// of the grid, filled or not (the cells' text is taken as it is read). A
// table that is read whole has taken BlockCost, RowCost for each of its
// rows and CellCost for each of its rows times its columns, whatever the
// widths of its rows.
type RowFit struct {
	Budget *gofastcore.TextBudget
	// Taken is what was taken from Budget.
	Taken int64
	// Sparse, where not zero, bounds the cells the grid is charged for
	// at 16 times the cells read (Add's cells) plus Sparse: for a reader
	// that writes a grid larger than that as text, not as a table.
	Sparse     int64
	rows, cols int64
	cells      int64
}

// Add takes the room of one more row, of width columns and holding cells
// cells, and reports whether it was there. Where it was not, the budget
// is spent and the row is not counted: the table ends with the rows
// before it.
func (f *RowFit) Add(width, cells int) bool {
	rows, cols := f.rows+1, max(f.cols, int64(width))
	grid := rows * cols
	if n := f.cells + int64(cells); f.Sparse > 0 && grid > 16*n+f.Sparse {
		grid = 16*n + f.Sparse
	}
	cost := gofastcore.BlockCost + gofastcore.RowCost*rows + gofastcore.CellCost*grid - f.Taken
	if cost > 0 {
		if f.Budget != nil && (cost > f.Budget.Left() || cost > math.MaxInt32) {
			f.Budget.Exhaust()
			return false
		}
		if !f.Budget.Take(int(cost)) {
			return false
		}
		f.Taken += cost
	}
	f.rows, f.cols, f.cells = rows, cols, f.cells+int64(cells)
	return true
}

// MaxTableCuts is how many tables a limit.exceeded warning names the
// rows of, as in go-fast-xml.
const MaxTableCuts = 8

// TableCuts gathers the tables the text budget ended in, for the
// limit.exceeded warning of their part, worded as go-fast-xml words it.
// A table known to have lost a row (the row being read when the budget
// ended, or rows it could not take) "is cut off after its row N". Of a
// table whose rows read are all there, it is only known that reading
// stopped before the rows of the file ended: it "has its rows up to row
// N". N counts the rows of the block, header rows with them. The tables
// are added in the order of their blocks.
type TableCuts struct {
	cut, open   []string
	nCut, nOpen int
}

// Cut adds a table that is cut off after its row rows.
func (c *TableCuts) Cut(rows int) {
	if c.nCut++; len(c.cut) < MaxTableCuts {
		c.cut = append(c.cut, strconv.Itoa(rows))
	}
}

// Open adds a table that has its rows up to row rows, reading having
// stopped there.
func (c *TableCuts) Open(rows int) {
	if c.nOpen++; len(c.open) < MaxTableCuts {
		c.open = append(c.open, strconv.Itoa(rows))
	}
}

// Message is what follows "the limit on text (Limits.MaxTextBytes) was
// reached; " in the warning: the tables, then tail, which says what is
// cut off ("the document is cut off there").
func (c *TableCuts) Message(tail string) string {
	first := func(named, all int) string {
		if all > named {
			return fmt.Sprintf(" (the first %d)", named)
		}
		return ""
	}
	var b strings.Builder
	switch n := c.nCut; {
	case n == 1:
		fmt.Fprintf(&b, "the table is cut off after its row %s; ", c.cut[0])
	case n > 1:
		fmt.Fprintf(&b, "%d tables are cut off: after their rows %s, in the order of their blocks%s; ", n, strings.Join(c.cut, ", "), first(len(c.cut), n))
	}
	switch n := c.nOpen; {
	case n == 1:
		fmt.Fprintf(&b, "reading stopped inside a table, which has its rows up to row %s; rows after it, if the file has any, are not read; ", c.open[0])
	case n > 1:
		fmt.Fprintf(&b, "reading stopped inside %d tables, which have their rows up to rows %s, in the order of their blocks%s; rows after those, if the file has any, are not read; ", n, strings.Join(c.open, ", "), first(len(c.open), n))
	}
	b.WriteString(tail)
	return b.String()
}

// UnmappedEquation is the message of gofastcore.WarnTextUnmappedGlyphs
// for n characters of equations that Unicode has no character for.
func UnmappedEquation(n int) string {
	return strconv.Itoa(n) + " characters of equations that Unicode has no character for are U+FFFD"
}
