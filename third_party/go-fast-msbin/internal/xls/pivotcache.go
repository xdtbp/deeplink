package xls

import (
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-msbin/internal/stored"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// A pivot table is drawn from a cache: the records of its source, kept in
// the workbook so that the table can be laid out again without the
// source ([MS-XLS] 2.2.5.3). The workbook's globals list each cache
// (SXStreamID), the kind of its source (SXVS) and where that is (a range
// of a sheet, DConRef; a defined name, DConName; a built-in name,
// DConBin; the ranges of a consolidation, SXTbl and DConRefs; a query of
// a database, DbQuery); its fields and records are a stream of their own
// in the _SX_DB_CUR storage. When the source is a range of the workbook,
// the records are a copy of cells that are read anyway. When it is
// another workbook, a database, scenarios, or a sheet or name the
// workbook no longer has, the records are data the file holds and shows
// nowhere: they are read into the stored part, as a table with stored
// pivot_cache, the names of the cache's fields as its header row and a
// row for each record (or, for a cache that keeps no records, the values
// each field takes, a column each), as go-fast-ooxml reads a .xlsx
// file's. A cache whose source is outside the file counts once in
// input.external_reference.

// Records of the globals that describe a cache, and of a cache's stream.
const (
	recSXStreamID = 0x00D5
	recSXVS       = 0x00E3
	recDConRef    = 0x0051
	recDConName   = 0x0052
	recDConBin    = 0x01B5
	recSXDB       = 0x00C6
	recSXFDB      = 0x00C7
	recSXDBB      = 0x00C8
	recSXNum      = 0x00C9
	recSxBool     = 0x00CA
	recSxErr      = 0x00CB
	recSXInt      = 0x00CC
	recSXString   = 0x00CD
	recSXDtr      = 0x00CE
	recSxNil      = 0x00CF
	recSXRng      = 0x00D8
)

// The kinds of source (SXVS's sxvs).
const (
	sxvsSheet         = 0x0001
	sxvsExternal      = 0x0002
	sxvsConsolidation = 0x0004
	sxvsScenario      = 0x0008
)

// pivotCache is a cache the workbook lists: its stream, and where its
// source is.
type pivotCache struct {
	stream  uint16
	vs      uint16
	sheets  []string // the sheets of the workbook its ranges are on
	name    string   // a defined name of the workbook it is
	outside bool     // its source, or one of its ranges, is another workbook
	sourced bool     // a range or name was read for it
	gone    bool     // its source is not in the workbook
}

// dconFile reads a DConFile ([MS-XLS] 2.5.69) of cch characters from b:
// a sheet of the workbook ("\x02" and its name), or a path to another
// file. self reports the first.
func (b *Book) dconFile(c *cursor, raw []byte, cch int) (sheet string, self, ok bool) {
	var text []byte
	if b.biff5 {
		text, ok = c.bytes(raw, cch)
	} else {
		if len(c.b) < 1 {
			return "", false, false
		}
		wide := c.b[0]&1 != 0
		c.b = c.b[1:]
		text, ok = c.chars(raw, cch, wide)
	}
	if !ok || len(text) == 0 {
		return "", false, false
	}
	if text[0] == 0x02 {
		return string(text[1:]), true, true
	}
	return "", false, true
}

// cacheRecord reads a record of the globals that describes the cache
// listed last.
func (b *Book) cacheRecord(typ uint16, c *cursor) {
	if typ == recSXStreamID {
		if len(c.b) < 2 {
			return
		}
		if len(b.caches) >= warn.MaxPivotCaches {
			b.lost.Add(warn.CapPivotCaches, 1)
			b.cacheFull = true
			return
		}
		b.cacheFull = false
		b.caches = append(b.caches, pivotCache{stream: le.Uint16(c.b)})
		return
	}
	if len(b.caches) == 0 || b.cacheFull {
		return
	}
	pc := &b.caches[len(b.caches)-1]
	switch typ {
	case recSXVS:
		if len(c.b) >= 2 {
			pc.vs = le.Uint16(c.b)
		}
	case recDConRef:
		// A range: its rows and columns, then the file and sheet.
		if len(c.b) < 8 || pc.sourced && pc.vs != sxvsConsolidation || len(pc.sheets) >= 256 {
			return
		}
		cch := int(le.Uint16(c.b[6:]))
		c.b = c.b[8:]
		sheet, self, ok := b.dconFile(c, nil, cch)
		if !ok {
			return
		}
		pc.sourced = true
		if self {
			pc.sheets = append(pc.sheets, sheet)
		} else {
			pc.outside = true
		}
	case recDConName:
		if pc.sourced {
			return
		}
		raw, ok := c.str(nil)
		if !ok || len(c.b) < 2 {
			return
		}
		pc.sourced = true
		pc.name = string(raw)
		if cch := int(le.Uint16(c.b)); cch > 0 {
			c.b = c.b[2:]
			if _, self, ok := b.dconFile(c, nil, cch); ok && !self {
				pc.outside = true
			}
		}
	case recDConBin:
		// A name Excel defines: in the workbook unless a file is named.
		if pc.sourced || len(c.b) < 6 {
			return
		}
		pc.sourced = true
		if cch := int(le.Uint16(c.b[4:])); cch > 0 {
			c.b = c.b[6:]
			if _, self, ok := b.dconFile(c, nil, cch); ok && !self {
				pc.outside = true
			}
		}
	}
}

// judgeCaches decides, for each cache, whether its source is in the
// workbook, and counts once each whose source is outside the file.
func (b *Book) judgeCaches() {
	if len(b.caches) == 0 {
		return
	}
	sheets := map[string]bool{}
	for _, r := range b.refs {
		sheets[strings.ToLower(r.name)] = true
	}
	names := map[string]bool{}
	for _, n := range b.names {
		name := strings.ToLower(n.name)
		names[name] = true
		if i := strings.LastIndexByte(name, '!'); i >= 0 {
			names[name[i+1:]] = true // a name local to a sheet
		}
	}
	for i := range b.caches {
		pc := &b.caches[i]
		switch pc.vs {
		case sxvsExternal:
			pc.gone, pc.outside = true, true
		case sxvsScenario:
			pc.gone = true
		case sxvsSheet, sxvsConsolidation:
			if pc.outside {
				pc.gone = true
				break
			}
			for _, sh := range pc.sheets {
				if !sheets[strings.ToLower(sh)] {
					pc.gone = true
				}
			}
			if pc.name != "" && !names[strings.ToLower(pc.name)] {
				pc.gone = true
			}
		}
		if pc.outside {
			b.external++
		}
	}
}

// goneCaches reports whether a cache's source is not in the workbook.
func (b *Book) goneCaches() bool {
	for _, pc := range b.caches {
		if pc.gone {
			return true
		}
	}
	return false
}

// readCaches reads the caches whose source is gone into the stored part.
func (b *Book) readCaches(p *stored.Part) {
	if b.cfg.PivotCache == nil {
		return
	}
	b.cacheDates = 0
	defer func() {
		if b.cacheDates > 0 {
			p.Warn(gofastcore.SeverityInfo, gofastcore.WarnInputRepaired, cacheDatesMessage(b.cacheDates))
		}
	}()
	for _, pc := range b.caches {
		if !pc.gone || p.Full() {
			continue
		}
		data, path := b.cfg.PivotCache(pc.stream, b.biff5)
		if data == nil {
			continue
		}
		block, ok, cut := b.cacheTable(data, pc.stream, p)
		if ok {
			// Its location is the cache's stream, which holds its
			// records and nothing else.
			block.Loc.Path = path
			p.Blocks = append(p.Blocks, block)
		}
		if cut {
			p.Cut()
		}
	}
}

// cacheDatesMessage says that n dates of the caches are kept as written,
// in the words the dates of a Word document's notes are said in.
func cacheDatesMessage(n int) string {
	if n == 1 {
		return "1 date of a pivot cache is not a date that can be read; it is kept as written in the cache's table"
	}
	return strconv.Itoa(n) + " dates of pivot caches are not dates that can be read; they are kept as written in the caches' tables"
}

// cacheField is a field of a cache: its name, the values records refer
// to by number, and how its records give it.
type cacheField struct {
	name   string
	items  []string
	read   map[int]clean.Counts // what cleaning counted in items, for those no record has given yet
	atoms  bool                 // records name one of items, in SXDBB
	short  bool                 // by a number of two bytes
	group  int                  // values of a grouping field before items, which records do not name
	catm   int                  // items still to come
	source bool                 // of the source's data, and so in each record
}

// atom is a value a record names by number: its field, and its place
// among the field's items.
type atom struct{ field, item int }

// cacheTable reads a cache's stream ([MS-XLS] 2.1.7.12): a table with the
// names of its fields in the header row and a row for each record,
// taking from the part's budget as it goes. cut reports that a limit ran
// out.
func (b *Book) cacheTable(data []byte, id uint16, p *stored.Part) (block gofastcore.Block, ok, cut bool) {
	c := cursor{data: data, cp: b.c5()}
	typ, ok := c.record(0)
	if !ok || typ != recSXDB || len(c.b) < 16 || le.Uint16(c.b[4:]) != id {
		return block, false, false
	}
	sourceFields := int(int16(le.Uint16(c.b[10:])))
	var fields []cacheField
	items, skip := 0, 0
	var rows [][]string
	var row []string
	// What cleaning counted in the names of the fields, and in the values
	// of row: counted where the table gives them, and a value the records
	// name by number once. atoms are those of row.
	var namesRead, rowRead clean.Counts
	var atoms []atom
	next := 0 // the field of the record whose value comes next
	inRecords := false
	full := false
	cols := 0
	head := func() bool {
		// The header row, once the fields are known.
		if cols > 0 || full {
			return !full
		}
		cols = len(fields)
		if cols == 0 {
			full = true
			return false
		}
		text := 0
		names := make([]string, cols)
		for i := range fields {
			names[i] = fields[i].name
			text += len(names[i])
		}
		if !p.Room().Take(gofastcore.BlockCost + gofastcore.RowCost + gofastcore.CellCost*cols + text) {
			cut, full = true, true
			return false
		}
		rows = append(rows, names)
		p.Lost.Cleaned(namesRead)
		return true
	}
	flush := func() {
		if row == nil || full {
			row = nil
			return
		}
		n := gofastcore.RowCost + gofastcore.CellCost*cols
		for _, v := range row {
			n += len(v)
		}
		if !p.Room().Take(n) || b.cells.Add(-int64(cols)) < 0 {
			cut, full = true, true
		} else {
			rows = append(rows, row)
			for _, a := range atoms {
				f := &fields[a.field]
				rowRead.Add(f.read[a.item]) // zero once counted
				delete(f.read, a.item)
			}
			p.Lost.Cleaned(rowRead)
		}
		row, rowRead, atoms = nil, clean.Counts{}, atoms[:0]
	}
	// startRow begins a record, and sets next to its first value given
	// in place.
	startRow := func() {
		flush()
		if full || !head() {
			return
		}
		row = make([]string, cols)
		next = 0
		for next < len(fields) && (!fields[next].source || fields[next].atoms) {
			next++
		}
	}
	for !full {
		typ, ok := c.record(c.next)
		if !ok || typ == recEOF {
			break
		}
		switch typ {
		case recSXFDB:
			if inRecords || len(c.b) < 16 {
				continue
			}
			if len(fields) >= warn.MaxPivotFields {
				p.Lost.Add(warn.CapPivotFields, 1)
				continue
			}
			flags := le.Uint16(c.b)
			f := cacheField{atoms: flags&0x0001 != 0, short: flags&0x0200 != 0,
				group: int(le.Uint16(c.b[8:])), catm: int(le.Uint16(c.b[12:])), source: len(fields) < sourceFields}
			if flags&0x8000 != 0 {
				f.group = 0 // a calculated field: its formula follows, no values
			}
			c.b = c.b[14:]
			raw, _ := c.str(nil)
			var n clean.Counts
			f.name, n = clean.StringCounts(raw, clean.Prose)
			namesRead.Add(n)
			fields = append(fields, f)
		case recSXRng:
			skip = 3 // its bounds: three numbers, or two dates and a step
		case recSXInt:
			if skip > 0 {
				skip--
			}
		case recSXDBB:
			inRecords = true
			startRow()
			if row == nil {
				continue
			}
			blob := c.b
			for i := range fields {
				f := &fields[i]
				if !f.source || !f.atoms {
					continue
				}
				var k int
				if f.short {
					if len(blob) < 2 {
						break
					}
					k, blob = int(le.Uint16(blob)), blob[2:]
				} else {
					if len(blob) < 1 {
						break
					}
					k, blob = int(blob[0]), blob[1:]
				}
				if k < len(f.items) {
					row[i] = f.items[k]
					if len(f.read) > 0 {
						atoms = append(atoms, atom{i, k})
					}
				}
			}
		case recSXNum, recSxBool, recSxErr, recSXString, recSXDtr, recSxNil:
			if skip > 0 {
				skip--
				continue
			}
			v, n, kept := b.cacheValue(typ, &c)
			if !inRecords && len(fields) > 0 {
				f := &fields[len(fields)-1]
				switch {
				case f.group > 0:
					f.group--
					continue
				case f.catm > 0:
					f.catm--
					if items >= warn.MaxPivotItems {
						p.Lost.Add(warn.CapPivotItems, 1)
					} else {
						items++
						f.items = append(f.items, v)
						if n != (clean.Counts{}) {
							if f.read == nil {
								f.read = map[int]clean.Counts{}
							}
							f.read[len(f.items)-1] = n
						}
						if kept {
							b.cacheDates++
						}
					}
					continue
				}
			}
			// A value a record gives in place.
			if !inRecords || row == nil || next >= len(fields) {
				inRecords = true
				startRow()
				if row == nil {
					continue
				}
			}
			row[next] = v
			rowRead.Add(n)
			if kept {
				b.cacheDates++
			}
			next++
			for next < len(fields) && (!fields[next].source || fields[next].atoms) {
				next++
			}
		}
	}
	flush()
	if !full && len(rows) == 0 {
		// No records: the values each field takes, a column each.
		if head() {
			longest := 0
			for _, f := range fields {
				longest = max(longest, len(f.items))
			}
			for i := 0; i < longest && !full; i++ {
				row = make([]string, cols)
				for j, f := range fields {
					if i < len(f.items) {
						row[j] = f.items[i]
						if len(f.read) > 0 {
							atoms = append(atoms, atom{j, i})
						}
					}
				}
				flush()
			}
		}
	}
	if len(rows) == 0 {
		return block, false, cut
	}
	block = gofastcore.Block{Kind: gofastcore.KindTable, Table: &gofastcore.Table{Rows: rows, HeaderRows: 1},
		Attrs: map[string]string{gofastcore.AttrStored: gofastcore.StoredPivotCache}}
	return block, true, cut
}

// c5 is the code page of a cursor over a stream of the workbook: that of
// the strings of Excel 5 and 95, zero for later ones.
func (b *Book) c5() int {
	if b.biff5 {
		return b.cp
	}
	return 0
}

// cacheValue reads a value of a cache (SXOPER) as text, as go-fast-ooxml
// writes a .xlsx cache's: a number as Go's shortest form of fifteen
// digits, a truth value as TRUE or FALSE, an error as Excel writes it, a
// date in ISO 8601 (a date at midnight is a date), nothing for none. A
// date that is not a date that can be read (a year 0 or past 9999, a
// month 0 or 13, a day its month does not have, an hour past 23, a
// minute or a second past 59) is not made into another date: it is kept
// as written, its six numbers (year, month, day, hour, minute, second)
// in decimal in the order of the file with a space between them, and
// kept says so. cleaned is what cleaning counted in a text.
func (b *Book) cacheValue(typ uint16, c *cursor) (text string, cleaned clean.Counts, kept bool) {
	body := c.b
	switch typ {
	case recSXNum:
		if len(body) >= 8 {
			f := math.Float64frombits(le.Uint64(body))
			return strconv.FormatFloat(f, 'g', 15, 64), cleaned, false
		}
	case recSxBool:
		if len(body) >= 2 {
			if le.Uint16(body) != 0 {
				return textTrue, cleaned, false
			}
			return textFalse, cleaned, false
		}
	case recSxErr:
		if len(body) >= 2 {
			return errorText(body[0]), cleaned, false
		}
	case recSXString:
		if len(body) >= 2 {
			raw, _ := c.str(nil)
			text, cleaned = clean.StringCounts(raw, clean.Prose)
			return text, cleaned, false
		}
	case recSXDtr:
		if len(body) >= 8 {
			y, mo, da := int(le.Uint16(body)), int(le.Uint16(body[2:])), int(body[4])
			h, mi, se := int(body[5]), int(body[6]), int(body[7])
			// A time alone is on day 0 of January 1900, which is the last
			// day of 1899.
			alone := y == 1900 && mo == 1 && da == 0
			if (!alone && (y < 1 || y > 9999 || !unit.ValidDate(y, mo, da))) || h > 23 || mi > 59 || se > 59 {
				// Not a date that can be read: it is not made into
				// another date, and kept as written.
				var written []byte
				for i, v := range [...]int{y, mo, da, h, mi, se} {
					if i > 0 {
						written = append(written, ' ')
					}
					written = strconv.AppendInt(written, int64(v), 10)
				}
				return string(written), cleaned, true
			}
			t := time.Date(y, time.Month(mo), da, h, mi, se, 0, time.UTC)
			return strings.TrimSuffix(t.Format("2006-01-02T15:04:05"), "T00:00:00"), cleaned, false
		}
	}
	return "", cleaned, false
}
