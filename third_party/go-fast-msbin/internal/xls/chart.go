package xls

import (
	"github.com/go-fast-docs/go-fast-core/charset"
	"math"
	"sort"
	"strings"
	"unicode/utf16"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/clean"
	"github.com/go-fast-docs/go-fast-core/numfmt"
	"github.com/go-fast-docs/go-fast-msbin/internal/chart"
	"github.com/go-fast-docs/go-fast-msbin/internal/grid"
	"github.com/go-fast-docs/go-fast-msbin/internal/ptg"
	"github.com/go-fast-docs/go-fast-msbin/internal/warn"
)

// A chart is a substream of records of its own ([MS-XLS] 2.1.7.20.1): a
// chart sheet's, or inside a worksheet's after the object that places it.
// What is read is what go-fast-ooxml reads of a chart: its type, the
// titles of the chart and its axes, the names of its series, and its
// categories and values: the cells a series names, as the sheet shows
// them, or what the chart keeps from when it was last drawn where a
// series names none or the cells are not this workbook's.

// Records of a chart that are read.
const (
	recChSeries     = 0x1003
	recChSeriesText = 0x100D
	recChFormat     = 0x1014 // a group of series drawn as one type
	recChBar        = 0x1017
	recChLine       = 0x1018
	recChPie        = 0x1019
	recChArea       = 0x101A
	recChScatter    = 0x101B
	recChChartLine  = 0x101C
	recChText       = 0x1025
	recChObjectLink = 0x1027
	recChBegin      = 0x1033
	recChEnd        = 0x1034
	recCh3D         = 0x103A
	recChRadar      = 0x103E
	recChSurface    = 0x103F
	recChRadarArea  = 0x1040
	recChAuxTrend   = 0x104B // the series is a trend line of another
	recChAI         = 0x1051 // what a series takes its name, values or categories from
	recChAuxErrBar  = 0x105B // the series is the error bars of another
	recChBopPop     = 0x1061 // a pie with a second plot of some of its slices
	recChSIIndex    = 0x1065 // which of a series' data the values after it are
)

// The records of the datasheet of a Microsoft Graph chart, and the
// bounds on it.
const (
	recGraphNumber = 0x0003
	recGraphLabel  = 0x0004
	maxGraphRows   = 4000
	maxGraphCols   = 4000
)

// cached is a value a chart keeps of the cells it was drawn from.
type cached struct {
	num   float64
	text  string
	isNum bool
	set   bool
}

// chartSeries is a series as its records give it.
type chartSeries struct {
	name                 string
	valFormat, catFormat uint16 // number formats, by number
	aux                  bool   // a trend line or error bars: not a series of data
	// The cells its values, its categories and its bubble sizes are
	// taken from, where the series says so with one range, and the
	// range as a formula writes it, its sheet named (refText).
	refs    [4]cellRange
	refText [4]string
	// cleaned is what cleaning counted in its name and in refText.
	cleaned counted
}

// cacheSeries names the values a chart keeps of one series, by kind and
// by number.
type cacheSeries struct {
	kind   int
	series uint16
}

// cellRange is a range of cells of one sheet; ok says there is one.
type cellRange struct {
	sheet int // the sheet's place among the BoundSheet records
	at    grid.Rect
	ok    bool
}

// rangeOf reads a formula that is one reference to a cell or a range, on
// this sheet or another of the workbook ([MS-XLS] 2.5.198: PtgRef,
// PtgArea, PtgRef3d, PtgArea3d). A formula of any other kind gives no
// range.
func (sh *sheet) rangeOf(rgce []byte) cellRange {
	if len(rgce) == 0 {
		return cellRange{}
	}
	r := cellRange{sheet: sh.index}
	body := rgce[1:]
	switch rgce[0] & 0x1F {
	case 0x1A, 0x1B: // on the sheets an entry of the table of sheet references names
		if len(body) < 2 {
			return cellRange{}
		}
		x := int(le.Uint16(body))
		f := &sh.b.formulas
		if x >= len(f.XTI) {
			return cellRange{}
		}
		xti := f.XTI[x]
		if xti.Link < 0 || int(xti.Link) >= len(f.Links) || f.Links[xti.Link].Kind != ptg.LinkSelf || xti.First != xti.Last || xti.First < 0 {
			return cellRange{}
		}
		r.sheet = int(xti.First)
		body = body[2:]
	case 0x04, 0x05:
	default:
		return cellRange{}
	}
	switch rgce[0] & 0x1F {
	case 0x04, 0x1A:
		if len(body) != 4 {
			return cellRange{}
		}
		row, col := int32(le.Uint16(body)), int32(le.Uint16(body[2:])&0xFF)
		r.at = grid.Rect{R0: row, R1: row, C0: col, C1: col}
	default:
		if len(body) != 8 {
			return cellRange{}
		}
		r.at = grid.Rect{R0: int32(le.Uint16(body)), R1: int32(le.Uint16(body[2:])), C0: int32(le.Uint16(body[4:]) & 0xFF), C1: int32(le.Uint16(body[6:]) & 0xFF)}
	}
	r.ok = r.at.R0 <= r.at.R1 && r.at.C0 <= r.at.C1
	return r
}

// readChart reads the chart whose BOF record the cursor is on, to its EOF
// record, and returns it; nil where the records break off.
func (sh *sheet) readChart() *chart.Chart {
	c := &sh.c
	var out chart.Chart
	var series []chartSeries
	// The values kept, by kind (1 values, 2 categories, 3 bubble sizes),
	// then by series, then by point.
	var cache [4]map[uint16][]cached
	// What cleaning counted in the texts among them, for the few with any:
	// counted where the chart shows the series they are of.
	var cacheRead map[cacheSeries]clean.Counts
	var datasheet map[[2]uint16]cached // the cells of a Microsoft Graph chart's datasheet
	var sheetRead clean.Counts         // what cleaning counted in them
	var cleaned counted                // and in what the chart gives, which its blocks count (chartBlocks)
	total := 0
	index := 0 // the kind the values being read are of
	// The records that the groups being read belong to.
	var owners []uint16
	last := uint16(0)
	inSeries := -1 // the series whose group is being read
	// A text being read: its string, and what it is the title of.
	var text string
	var textRead clean.Counts // what cleaning counted in it
	link := -1
	textDepth := -1
	kind, threeD := "", false
	formatDepth := -1
	var scratch []byte
	depth := 0
	for n := 0; ; n++ {
		typ, ok := c.record(c.next)
		if !ok {
			sh.cutOff = true
			return nil
		}
		if n&4095 == 4095 && sh.ctx.Err() != nil {
			sh.cancelled = true
			return nil
		}
		b := c.b
		switch typ {
		case recGraphNumber, recGraphLabel:
			// A cell of the datasheet of a Microsoft Graph chart, which
			// keeps its data in a sheet of its own ([MS-OGRAPH]): its row
			// and column, three bytes of format, and a number, or a text
			// with its length and whether it is in 16 bits.
			if len(b) < 8 {
				break
			}
			at := [2]uint16{le.Uint16(b), le.Uint16(b[2:])}
			if at[0] > maxGraphRows || at[1] > maxGraphCols {
				break
			}
			if len(datasheet) >= maxChartCells {
				if _, had := datasheet[at]; !had {
					out.Cut = true
					break
				}
			}
			if datasheet == nil {
				datasheet = map[[2]uint16]cached{}
			}
			if typ == recGraphNumber {
				if len(b) >= 15 {
					datasheet[at] = cached{num: math.Float64frombits(le.Uint64(b[7:])), isNum: true, set: true}
				}
				break
			}
			if len(b) < 9 {
				break
			}
			raw := b[9:]
			var text string
			if b[8]&1 != 0 {
				raw = raw[:min(2*int(b[7]), len(raw)&^1)]
				u := make([]uint16, len(raw)/2)
				for i := range u {
					u[i] = le.Uint16(raw[2*i:])
				}
				text = string(utf16.Decode(u))
			} else {
				text, _ = charset.DecodeCodePage(sh.b.cp, raw[:min(int(b[7]), len(raw))])
			}
			text, counts := clean.StringCounts([]byte(text), clean.Prose)
			sheetRead.Add(counts)
			datasheet[at] = cached{text: text, set: true}
		case recBOF:
			depth++
			continue
		case recEOF:
			if depth > 0 {
				depth--
				continue
			}
		}
		if depth > 0 {
			continue
		}
		if typ == recEOF {
			break
		}
		switch typ {
		case recChBegin:
			owners = append(owners, last)
			switch last {
			case recChText:
				if textDepth < 0 {
					textDepth, text, textRead, link = len(owners), "", clean.Counts{}, -1
				}
			case recChFormat:
				formatDepth, kind, threeD = len(owners), "", false
			}
		case recChEnd:
			if len(owners) == textDepth {
				title := sh.lost.Label(text)
				switch link {
				case 1:
					out.Title = title
				case 2:
					out.AxisY = title
				case 3:
					out.AxisX = title
				}
				if link >= 1 && link <= 3 {
					cleaned.Add(textRead)
				}
				textDepth = -1
			}
			if len(owners) == formatDepth {
				if kind != "" {
					if threeD {
						kind += "3d"
					}
					out.Kind(kind)
				}
				formatDepth = -1
			}
			if len(owners) > 0 {
				if owners[len(owners)-1] == recChSeries {
					inSeries = -1
				}
				owners = owners[:len(owners)-1]
			}
		case recChSeries:
			if len(series) >= chart.MaxSeries {
				sh.lost.Add(warn.CapChartSeries, 1)
				inSeries = -1
			} else {
				series = append(series, chartSeries{})
				inSeries = len(series) - 1
			}
		case recChAuxTrend, recChAuxErrBar:
			if inSeries >= 0 {
				series[inSeries].aux = true
			}
		case recChAI:
			// Which of the series' data it is for, and the number format
			// of the values ([MS-XLS] 2.4.29).
			if inSeries >= 0 && len(b) >= 8 && len(owners) > 0 && owners[len(owners)-1] == recChSeries {
				switch b[0] {
				case 1:
					series[inSeries].valFormat = le.Uint16(b[4:])
				case 2:
					series[inSeries].catFormat = le.Uint16(b[4:])
				}
				// A reference to cells of the workbook: the formula
				// follows its length.
				if cce := int(le.Uint16(b[6:])); b[0] >= 1 && b[0] <= 3 && b[1] == 2 && cce <= len(b)-8 {
					rgce := b[8 : 8+cce]
					r := sh.rangeOf(rgce)
					series[inSeries].refs[b[0]] = r
					text, n := sh.refText(rgce, r)
					series[inSeries].refText[b[0]] = text
					series[inSeries].cleaned.add(n)
				}
			}
		case recChSeriesText:
			// Two bytes not used, then a string with its length in a byte.
			if len(b) < 4 {
				break
			}
			c.b = b[2:]
			raw, _ := c.shortStr(reuse(scratch))
			scratch = raw
			s, counts := clean.StringCounts(raw, clean.Prose)
			switch {
			case textDepth >= 0:
				text, textRead = s, counts
			case inSeries >= 0 && len(owners) > 0 && owners[len(owners)-1] == recChSeries:
				series[inSeries].name = sh.lost.Label(s)
				series[inSeries].cleaned.Add(counts)
			}
		case recChObjectLink:
			if textDepth >= 0 && len(b) >= 2 {
				link = int(le.Uint16(b))
			}
		case recChBar:
			kind = "bar"
		case recChLine:
			kind = "line"
		case recChArea:
			kind = "area"
		case recChRadar, recChRadarArea:
			kind = "radar"
		case recChSurface:
			kind = "surface"
		case recChBopPop:
			kind = "ofpie"
		case recChPie:
			// A pie with a hole is a doughnut.
			kind = "pie"
			if len(b) >= 4 && le.Uint16(b[2:]) != 0 {
				kind = "doughnut"
			}
		case recChScatter:
			kind = "scatter"
			if len(b) >= 6 && le.Uint16(b[4:])&1 != 0 {
				kind = "bubble"
			}
		case recCh3D:
			threeD = formatDepth >= 0
		case recChChartLine:
			// Lines from the highest to the lowest value of each category
			// make a line chart a stock chart.
			if formatDepth >= 0 && kind == "line" && len(b) >= 2 && le.Uint16(b) == 1 {
				kind = "stock"
			}
		case recChSIIndex:
			index = 0
			if len(b) >= 2 && le.Uint16(b) >= 1 && le.Uint16(b) <= 3 {
				index = int(le.Uint16(b))
			}
		case recNumber, recLabel, recBoolErr, recRK:
			// A value the chart keeps: its row is the point, its column
			// the series.
			if index == 0 || len(b) < 6 {
				break
			}
			point, col := int(le.Uint16(b)), le.Uint16(b[2:])
			if int(col) >= chart.MaxSeries || point >= chart.MaxPoints {
				sh.lost.Add(warn.CapChartPoints, 1)
				break
			}
			var v cached
			switch {
			case typ == recNumber && len(b) >= 14:
				v = cached{num: math.Float64frombits(le.Uint64(b[6:])), isNum: true, set: true}
			case typ == recRK && len(b) >= 10:
				v = cached{num: rk(le.Uint32(b[6:])), isNum: true, set: true}
			case typ == recLabel:
				c.b = b[6:]
				raw, _ := c.str(reuse(scratch))
				scratch = raw
				s, counts := clean.StringCounts(raw, clean.Prose)
				if counts != (clean.Counts{}) {
					if cacheRead == nil {
						cacheRead = map[cacheSeries]clean.Counts{}
					}
					at := cacheSeries{index, col}
					had := cacheRead[at]
					had.Add(counts)
					cacheRead[at] = had
				}
				v = cached{text: s, set: true}
			case typ == recBoolErr && len(b) >= 8:
				v = cached{text: textFalse, set: true}
				switch {
				case b[7] != 0:
					v.text = errorText(b[6])
				case b[6] != 0:
					v.text = textTrue
				}
			}
			if !v.set {
				break
			}
			if cache[index] == nil {
				cache[index] = map[uint16][]cached{}
			}
			points := cache[index][col]
			if grow := point + 1 - len(points); grow > 0 {
				if total+grow > warn.MaxChartTotal {
					out.Cut = true
					break
				}
				total += grow
				points = append(points, make([]cached, grow)...)
			}
			points[point] = v
			cache[index][col] = points
		}
		if typ != recChBegin {
			last = typ
		}
	}

	// The series, with what the chart keeps of each. The column of a
	// series among the values kept is its place among the series.
	show := func(points []cached, format uint16) []string {
		if len(points) == 0 {
			return nil
		}
		f := numfmt.General()
		if code, ok := sh.b.codes[int(format)]; ok {
			f = sh.b.format(code)
		} else if format != 0 {
			f = sh.b.format(numfmt.Builtin(int(format)))
		}
		out := make([]string, len(points))
		for i, p := range points {
			switch {
			case !p.set:
			case p.isNum:
				sh.out, _ = f.Number(reuse(sh.out), p.num, sh.b.date1904)
				out[i] = strings.TrimSpace(string(sh.out))
			default:
				out[i] = p.text
			}
		}
		return out
	}
	// kept gives the values the chart keeps of one series, and counts
	// what cleaning counted in them, once.
	kept := func(kind int, series uint16, format uint16) []string {
		at := cacheSeries{kind, series}
		if n, ok := cacheRead[at]; ok {
			cleaned.Add(n)
			delete(cacheRead, at)
		}
		return show(cache[kind][series], format)
	}
	// Where a series says which cells its data is, the cells are what the
	// chart shows, as they show it; what the chart keeps of them is used
	// where it does not say, or the cells are not this workbook's.
	found, cut := sh.lookup(series)
	out.Cut = out.Cut || cut
	// cells gives the cells of a range in order, down a column or along a
	// row: each level of it, the outermost first. A range of several
	// columns and rows is categories in levels: where its points run down
	// the columns, each column is a level; where they run along the rows,
	// each row is. They run as the series' values do, in a column or in a
	// row; where the values say neither, along the longer side, down for a
	// square.
	cells := func(r cellRange, values cellRange) [][]string {
		at := r.at
		down := true
		switch v := values.at; {
		case at.C1 == at.C0: // one column
		case at.R1 == at.R0: // one row
			down = false
		case values.ok && v.C0 == v.C1 && v.R1 > v.R0: // values down a column
		case values.ok && v.R0 == v.R1 && v.C1 > v.C0: // values along a row
			down = false
		default:
			down = at.R1-at.R0 >= at.C1-at.C0
		}
		// The points along one side, the levels along the other.
		p0, p1, l0, l1 := at.R0, at.R1, at.C0, at.C1
		if !down {
			p0, p1, l0, l1 = at.C0, at.C1, at.R0, at.R1
		}
		levels := int(l1 - l0 + 1)
		if levels > warn.MaxChartLevels {
			// The innermost levels are kept, as go-fast-ooxml keeps them.
			sh.lost.Add(warn.CapChartLevels, int64(levels-warn.MaxChartLevels))
			l0 = l1 - warn.MaxChartLevels + 1
			levels = warn.MaxChartLevels
		}
		n := int(p1 - p0 + 1)
		if n > chart.MaxPoints {
			sh.lost.Add(warn.CapChartPoints, int64(n-chart.MaxPoints))
			n = chart.MaxPoints
		}
		if levels*n > warn.MaxChartTotal {
			out.Cut = true
			n = warn.MaxChartTotal / levels
		}
		out := make([][]string, levels)
		for l := range out {
			level := make([]string, n)
			for i := range level {
				p, q := p0+int32(i), l0+int32(l)
				if !down {
					p, q = q, p
				}
				level[i] = found[cellKey{r.sheet, pos{p, q}}]
			}
			out[l] = level
		}
		return out
	}
	// Where a series says which cells its data is, the cells are what the
	// chart shows, as they show it; what the chart keeps of them is used
	// where it does not say, or the cells are not this workbook's.
	data := func(i, kind int, format uint16) []string {
		s := &series[i]
		if r := s.refs[kind]; r.ok && found != nil {
			// The values of a range of several columns and rows are those
			// of its last column.
			if r.at.R1 > r.at.R0 && r.at.C1 > r.at.C0 {
				r.at.C0 = r.at.C1
			}
			return cells(r, cellRange{})[0]
		}
		return kept(kind, uint16(i), format)
	}
	// The categories, in levels.
	categories := func(i int, format uint16) [][]string {
		s := &series[i]
		if r := s.refs[2]; r.ok && found != nil {
			return cells(r, s.refs[1])
		}
		of := uint16(i)
		if cache[2][of] == nil {
			of = 0 // the series share the categories of the first
		}
		if cats := kept(2, of, format); cats != nil {
			return [][]string{cats}
		}
		return nil
	}
	if len(datasheet) > 0 {
		// A Microsoft Graph chart: its datasheet is its data. The first
		// row names what runs across, the first column what runs down;
		// each row below the first is given as a series.
		rows, cols := map[uint16]bool{}, map[uint16]bool{}
		for at := range datasheet {
			if at[0] > 0 {
				rows[at[0]] = true
			}
			if at[1] > 0 {
				cols[at[1]] = true
			}
		}
		order := func(set map[uint16]bool) []uint16 {
			out := make([]uint16, 0, len(set))
			for v := range set {
				out = append(out, v)
			}
			sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
			return out
		}
		across := order(cols)
		if len(across) > chart.MaxPoints {
			sh.lost.Add(warn.CapChartPoints, int64(len(across)-chart.MaxPoints))
			across = across[:chart.MaxPoints]
		}
		cell := func(r, c uint16) string {
			if v := show([]cached{datasheet[[2]uint16{r, c}]}, 0); len(v) == 1 {
				return v[0]
			}
			return ""
		}
		cats := make([]string, len(across))
		for i, c := range across {
			cats[i] = cell(0, c)
		}
		// No more rows than keep the table within what a chart may hold.
		down := order(rows)
		if most := warn.MaxChartTotal / max(len(across), 1); len(down) > most {
			out.Cut = true
			down = down[:most]
		}
		for _, r := range down {
			vals := make([]string, len(across))
			for i, c := range across {
				vals[i] = cell(r, c)
			}
			out.Series = append(out.Series, chart.Series{Name: cell(r, 0), Cats: [][]string{cats}, Vals: [][]string{vals}})
		}
		cleaned.Add(sheetRead)
		sh.chartRead = cleaned
		return &out
	}
	for i, s := range series {
		if s.aux {
			continue
		}
		cleaned.add(s.cleaned)
		ser := chart.Series{Name: s.name, CatRef: s.refText[2]}
		ser.Cats = categories(i, s.catFormat)
		if vals := data(i, 1, s.valFormat); vals != nil {
			ser.Vals = append(ser.Vals, vals)
		} else {
			ser.Vals = append(ser.Vals, []string{})
		}
		ser.ValRefs = append(ser.ValRefs, s.refText[1])
		if sizes := data(i, 3, s.valFormat); sizes != nil {
			ser.Vals = append(ser.Vals, sizes)
			ser.ValRefs = append(ser.ValRefs, s.refText[3])
		}
		out.Series = append(out.Series, ser)
	}
	sh.chartRead = cleaned
	return &out
}

// chartBlocks adds a chart's blocks at the given cell, or with no place
// for a chart that is a sheet of its own.
func (sh *sheet) chartBlocks(ch *chart.Chart, row, col int32, placed, hidden bool) {
	if ch == nil || sh.shapesFull {
		return
	}
	if sh.charts >= warn.MaxCharts {
		sh.lost.Add(warn.CapCharts, 1)
		return
	}
	sh.charts++
	blocks, _, cut := ch.Blocks(sh.room, "")
	if ch.Cut {
		sh.lost.Add(warn.CapChartTotal, 1) // once for the chart, as go-fast-ooxml counts it
	}
	if len(blocks) > 0 {
		// The texts of the chart are counted where it gives a block,
		// though the limit on text leave rows of its table out. Those it
		// takes from cells are counted with the cells.
		sh.give(sh.chartRead)
	}
	for _, b := range blocks {
		if hidden {
			b.Display = gofastcore.DisplayHidden
		}
		if placed {
			b.Loc.Range = grid.CellName(row, col)
		} else {
			b.Loc = sh.chartLoc
		}
		sh.floating = append(sh.floating, grid.Placed{Row: row, Col: col, Block: b})
	}
	if cut {
		sh.shapesFull = true
		if sh.g.Cut == "" {
			sh.g.Cut = warn.TextLimit
		}
	}
}

// cellKey names a cell of the workbook: its sheet's place among the
// BoundSheet records, and its place on the sheet.
type cellKey struct {
	sheet int
	at    pos
}

// maxLookup bounds the bytes of sheets' records read over again for the
// charts of one sheet: a chart's data is looked up in the sheets it
// names, each read once for each chart.
const maxLookup = warn.MaxChartLookup

// maxChartCells bounds the cells kept for one chart: those of a Microsoft
// Graph datasheet, and those looked up in one sheet. A variable for the
// tests.
var maxChartCells = warn.MaxChartTotal

// lookup reads what the cells that the series of a chart take their data
// from show. It returns nil where no series names cells, or the bound on
// reading sheets over again was reached; cut says that the bound on the
// cells kept (maxChartCells) left some out.
func (sh *sheet) lookup(series []chartSeries) (found map[cellKey]string, cut bool) {
	// The ranges wanted of each sheet.
	want := map[int][]grid.Rect{}
	for i := range series {
		for k := 1; k <= 3; k++ {
			if r := series[i].refs[k]; r.ok && !series[i].aux {
				want[r.sheet] = append(want[r.sheet], r.at)
			}
		}
	}
	if len(want) == 0 {
		return nil, false
	}
	found = map[cellKey]string{}
	for index, rects := range want {
		if index < 0 || index >= len(sh.b.places) {
			continue
		}
		place := sh.b.places[index]
		if sh.lookedUp += int64(place.size); sh.lookedUp > maxLookup {
			sh.lost.Add(warn.CapChartLookup, 1)
			return nil, false
		}
		// The sheet is read as a sheet is, and only the cells of the
		// ranges are kept.
		other := &sheet{b: sh.b, ctx: sh.ctx, index: index, unread: map[string]int{}, rowAt: -1, last: pos{-1, -1}}
		other.c.cp = sh.b.cp
		other.only = rects
		other.found = map[pos]string{}
		other.read(sh.b.at(&other.c, place.pos))
		for at, text := range other.found {
			found[cellKey{index, at}] = text
		}
		cut = cut || other.foundCut
	}
	return found, cut
}

// refText writes a series' reference to cells of the workbook as a
// formula would ("Sheet1!$B$2:$B$9"), its sheet named also where the
// formula leaves it out (a reference to the chart's own sheet); "" for
// none or one that cannot be read back. It returns what cleaning counted
// in it too.
func (sh *sheet) refText(rgce []byte, r cellRange) (string, counted) {
	if !r.ok {
		return "", counted{}
	}
	text, cleaned, ok := formulaText(rgce, nil, &sh.b.formulas, ptg.Place{})
	if !ok || text == "" || strings.ContainsAny(text, "[(,") {
		return "", counted{}
	}
	if !strings.Contains(text, "!") {
		sheets := sh.b.formulas.Sheets
		if r.sheet < 0 || r.sheet >= len(sheets) {
			return "", counted{}
		}
		text = ptg.SheetRef(sheets[r.sheet]) + "!" + text
	}
	return text, cleaned
}
