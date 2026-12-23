package doc

import (
	"github.com/go-fast-docs/go-fast-core/charset"
	"math"
	"sort"
	"strconv"
	"unicode/utf16"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-msbin/internal/unit"
)

// piece is a run of the document's text: its characters, by number, and
// where they are in the WordDocument stream ([MS-DOC] 2.8.35, 2.9.177).
type piece struct {
	cp     int64 // the first character
	n      int64 // how many
	fc     int64 // where they begin in the stream
	narrow bool  // one byte each, in the Windows code page; otherwise two, UTF-16
	prm    uint16
}

// end is the character after the last of the piece.
func (p *piece) end() int64 { return p.cp + p.n }

// fcOf is where the character cp of the piece is in the stream.
func (p *piece) fcOf(cp int64) int64 {
	if p.narrow {
		return p.fc + (cp - p.cp)
	}
	return p.fc + 2*(cp-p.cp)
}

// width is the bytes of a character of the piece.
func (p *piece) width() int64 {
	if p.narrow {
		return 1
	}
	return 2
}

// maxPieces bounds the pieces of a document. A document saved fast many
// times has thousands.
const maxPieces = 1 << 22

// readPieces reads the piece table out of the Clx ([MS-DOC] 2.9.38): a
// run of property modifiers, each kept for the pieces that name it, and
// then the table. size is the length of the WordDocument stream: a piece
// that lies outside it is cut to what is inside. bytes says every piece
// is one byte to a character, as in a document of Word 6 or 95 without
// extended characters (fExtChar).
func readPieces(clx []byte, size int64, bytes bool) (pieces []piece, prcs [][]byte, damaged bool) {
	for len(clx) > 0 {
		switch clx[0] {
		case 0x01: // property modifiers: a length and that many bytes
			if len(clx) < 3 {
				return nil, nil, true
			}
			n := int(le.Uint16(clx[1:]))
			if n > len(clx)-3 {
				return nil, nil, true
			}
			prcs = append(prcs, clx[3:3+n])
			clx = clx[3+n:]
			continue
		case 0x02:
		default:
			return nil, nil, true
		}
		// The table: a length, then one more character position than
		// pieces, then the pieces, eight bytes each.
		if len(clx) < 5 {
			return nil, nil, true
		}
		n := int64(le.Uint32(clx[1:]))
		body := clx[5:]
		if n > int64(len(body)) {
			n, damaged = int64(len(body)), true
		}
		body = body[:n]
		count := (len(body) - 4) / 12
		if count <= 0 {
			return nil, prcs, true
		}
		if count > maxPieces {
			count, damaged = maxPieces, true
		}
		cps, pcds := body, body[4*(count+1):]
		for i := 0; i < count; i++ {
			from, to := int64(le.Uint32(cps[4*i:])), int64(le.Uint32(cps[4*i+4:]))
			pcd := pcds[8*i:]
			fc := le.Uint32(pcd[2:])
			p := piece{cp: from, n: to - from, prm: le.Uint16(pcd[6:])}
			// A piece of one-byte characters says so with a bit, and
			// gives twice where it is.
			if bytes {
				// Word 6 and 95: the piece is bytes at the place it gives.
				p.narrow, p.fc = true, int64(fc)
			} else if fc&0x40000000 != 0 {
				p.narrow, p.fc = true, int64(fc&0x3FFFFFFF)/2
			} else {
				p.fc = int64(fc & 0x3FFFFFFF)
			}
			if p.n <= 0 || from < 0 {
				damaged = true
				continue
			}
			if last := len(pieces) - 1; last >= 0 && from < pieces[last].end() {
				damaged = true // the pieces are not in order
				continue
			}
			// What lies past the end of the stream is not there.
			if avail := (size - p.fc) / p.width(); avail < p.n {
				damaged = true
				if avail <= 0 {
					continue
				}
				p.n = avail
			}
			pieces = append(pieces, p)
		}
		return pieces, prcs, damaged
	}
	return nil, prcs, true
}

// text is the text of a document: its pieces over the WordDocument
// stream.
type text struct {
	stream []byte
	pieces []piece
}

// find returns the index of the piece that holds the character cp, or -1.
func (t *text) find(cp int64) int {
	i := sort.Search(len(t.pieces), func(i int) bool { return t.pieces[i].end() > cp })
	if i < len(t.pieces) && t.pieces[i].cp <= cp {
		return i
	}
	return -1
}

// unit returns the character at cp as its 16-bit code, and whether there
// is one.
func (t *text) unit(cp int64) (uint16, bool) {
	i := t.find(cp)
	if i < 0 {
		return 0, false
	}
	p := &t.pieces[i]
	at := p.fcOf(cp)
	if p.narrow {
		return uint16(narrow[t.stream[at]]), true
	}
	return le.Uint16(t.stream[at:]), true
}

// TextAt returns the document's characters from cp, n of them, as they
// stand in its text (marks and field codes included; a character no piece
// holds is U+FFFD): what a Location's Chars and CharsLength name.
func (d *Doc) TextAt(cp, n int64) string {
	u := make([]uint16, 0, max(min(n, 1<<20), 0))
	for i := int64(0); i < n && i < 1<<20; i++ {
		c, ok := d.txt.unit(cp + i)
		if !ok {
			c = 0xFFFD
		}
		u = append(u, c)
	}
	return string(utf16.Decode(u))
}

// narrow is what the bytes of a piece of one-byte characters stand for:
// the Windows Western code page, whose 0x80 to 0x9F are punctuation, by
// go-fast-core's table of it (charset.C1), the one table of the series.
// The five bytes the code page gives no character (0x81, 0x8D, 0x8F,
// 0x90, 0x9D) are the code point of their value, which the text
// conventions write as U+FFFD and count (reader.putC1).
var narrow = func() (t [256]rune) {
	for i := range t {
		t[i] = rune(i)
		if c, ok := charset.C1(rune(i)); ok {
			t[i] = c
		}
	}
	return t
}()

// charsLoc is the Location of the n characters from cp; cut says it was
// cut. A character position is 32 bits in the file (the piece table's,
// [MS-DOC] 2.9.177), as Location.Chars is; but where a story begins is
// the sum of the counts of characters the file information block gives
// for the stories before it, and a malformed file can make a story, and
// a location in it, run past 2^32-1, the last position a file can state,
// where no piece holds a character. A location that runs past it is cut
// there, and one that begins past it is not given (the zero Location):
// none is wrapped. cp and n are not negative.
func charsLoc(cp, n int64) (loc gofastcore.Location, cut bool) {
	if cp+n <= math.MaxUint32 {
		return gofastcore.Location{Chars: uint32(cp), CharsLength: uint32(n)}, false
	}
	if cp >= math.MaxUint32 {
		return gofastcore.Location{}, true
	}
	return gofastcore.Location{Chars: uint32(cp), CharsLength: uint32(math.MaxUint32 - cp)}, true
}

// charsCut adds to the warnings about a document the input.repaired
// warning for the character locations the parts' readers cut, once for
// the document.
func charsCut(out []gofastcore.Warning, tallies []*unit.Tally) []gofastcore.Warning {
	n := 0
	for _, t := range tallies {
		n += t.CharsCut
	}
	if n > 0 {
		out = append(out, gofastcore.Warning{Code: gofastcore.WarnInputRepaired, Severity: gofastcore.SeverityWarning, Message: charsCutMessage(n)})
	}
	return out
}

// charsCutIn counts the locations of blocks, and of the rows of their
// tables, that end at the last position a file can state: where charsLoc
// cut any while they were read, those it cut. It counts what is given,
// not what was read: a reading of a story may be joined into one block,
// or left out where another gives the same text.
func charsCutIn(blocks []gofastcore.Block) (n int) {
	cut := func(l *gofastcore.Location) bool {
		return l.CharsLength > 0 && uint64(l.Chars)+uint64(l.CharsLength) == math.MaxUint32
	}
	for i := range blocks {
		b := &blocks[i]
		if cut(&b.Loc) {
			n++
		}
		if b.Table != nil {
			for j := range b.Table.RowLocs {
				if cut(&b.Table.RowLocs[j]) {
					n++
				}
			}
		}
	}
	return n
}

// charsCutMessage is the message of the input.repaired warning for n
// locations charsLoc cut.
func charsCutMessage(n int) string {
	what := " character locations that run past it end"
	if n == 1 {
		what = " character location that runs past it ends"
	}
	return "the counts of characters the file information block gives for the stories add up to 4294967295 or more, the last character position a Word file can state: " + strconv.Itoa(n) + what + " there"
}
