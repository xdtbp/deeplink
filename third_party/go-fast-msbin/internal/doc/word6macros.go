package doc

import (
	"github.com/go-fast-docs/go-fast-core/charset"
	"github.com/go-fast-docs/go-fast-core/clean"
)

// A template of Word 6 or 95 keeps its WordBasic macros in its
// WordDocument stream. The file information block says where the
// command table is (fcCmds and lcbCmds, the 25th pair of an offset and a
// length, at 0x118 and 0x11C), and the table, as Word 97's descendant of
// it ([MS-DOC] Tcg, Tcg255), begins with 0xFF and is a run of records,
// each named by its first byte, that ends with 0x40. A document with no
// macros, menus or toolbars of its own has a table of those two bytes
// alone, or none. What is read of it here is which macros the template
// has: their names and descriptions, and whether each is execute-only. A
// macro's code is WordBasic in a tokenized form, and is not read.
//
// The records are coded as the templates of these versions looked at
// write them, which [MS-DOC] does not describe (it describes Word 97's):
//
//	0x01  the macros (PlfMcd): a count of two bytes, then a descriptor
//	      of 24 bytes each (Mcd): +0 a version byte (0x55; Word 97's is
//	      0x56), +1 the key the code is XORed with, 0 where it is not (a
//	      macro made execute-only has one), +2 the macro's number in the
//	      table of names (ibst), +4 the index of its name in the string
//	      table (ibstName), +6 the index of its description there, 0xFFFF
//	      for none, +12 the length of its code and +20 where the code is
//	      in the stream.
//	0x05  the template's menu entries: a count of two bytes, then 12
//	      bytes each.
//	0x10  the string table (TcgSttbf): its length in two bytes, which
//	      counts them, then strings of a length byte and that many bytes,
//	      each followed by two bytes.
//	0x11  the names of the macros (MacroNames): a count of two bytes,
//	      then each a number of two bytes (ibst), a length byte, that many
//	      bytes and a zero.
//	0x12  the template's toolbars: three bytes (0, 0 and 6), the sizes
//	      in two bytes each of a toolbar's head, of a button of a toolbar
//	      the template defines and of a change to a built-in toolbar's
//	      buttons, and the number of toolbars in two bytes. Each toolbar
//	      is its head, whose first two bytes are 0xFFFF for one the
//	      template defines, a count of two bytes, and that many buttons
//	      or changes; then each toolbar the template defines has its name,
//	      a length byte and that many bytes.
//
// Of the menus and toolbars only their lengths are read, to step over
// them. A record of any other kind, whose length this reader does not
// know, ends the reading of the table, which is then counted as
// damaged, as a table that runs past its length or past the stream is.

// The place of fcCmds and lcbCmds in the file information block of
// Word 6 and 95.
const fib6Cmds = 0x118

// macro6 is a WordBasic macro a template declares.
type macro6 struct {
	// name is the macro's name as the string table gives it, or the
	// table of names where that does not; desc is its description.
	name, desc string
	// executeOnly says its code is XORed with a key: a macro made
	// execute-only.
	executeOnly bool
	// at and n are its code in the stream: where it starts, and its
	// length. The code is not read.
	at, n int64
	// cleaned is what cleaning its name and its description counted.
	cleaned clean.Counts
}

// mcd6 is a macro's descriptor, as the table gives it.
type mcd6 struct {
	key            byte
	ibst           uint16
	ibstName, desc uint16
	at, n          int64 // its code in the stream
}

// readMacros6 reads the macros the document's command table declares,
// with the code page cp of the names. damaged says the table could not
// be read to its end, or declares a macro whose code lies outside the
// stream; the macros read before that are kept. A macro is counted only
// where its code lies within the stream.
func readMacros6(stream []byte, cp int) (macros []macro6, damaged bool) {
	if len(stream) < fib6Cmds+8 {
		return nil, false
	}
	fc, lcb := int64(le.Uint32(stream[fib6Cmds:])), int64(le.Uint32(stream[fib6Cmds+4:]))
	if lcb == 0 {
		return nil, false
	}
	if fc+lcb > int64(len(stream)) || lcb < 2 {
		return nil, true
	}
	t := stream[fc : fc+lcb]
	if t[0] != 0xFF {
		return nil, true
	}
	var (
		mcds  []mcd6
		sttbf [][]byte
		names = map[uint16][]byte{}
	)
	u16 := func(at int) (int, bool) {
		if at+2 > len(t) {
			return 0, false
		}
		return int(le.Uint16(t[at:])), true
	}
	at, ended := 1, false
walk:
	for at < len(t) {
		kind := t[at]
		at++
		switch kind {
		case 0x40:
			ended = true
			break walk
		case 0x01:
			n, ok := u16(at)
			if !ok {
				break walk
			}
			at += 2
			for range n {
				if at+24 > len(t) {
					break walk
				}
				m := t[at : at+24]
				at += 24
				size, where := int64(le.Uint32(m[12:])), int64(le.Uint32(m[20:]))
				if where+size > int64(len(stream)) {
					damaged = true
					continue
				}
				mcds = append(mcds, mcd6{key: m[1], ibst: le.Uint16(m[2:]), ibstName: le.Uint16(m[4:]), desc: le.Uint16(m[6:]), at: where, n: size})
			}
		case 0x05:
			n, ok := u16(at)
			if !ok || at+2+12*n > len(t) {
				break walk
			}
			at += 2 + 12*n
		case 0x10:
			size, ok := u16(at)
			if !ok || size < 2 || at+size > len(t) {
				break walk
			}
			end := at + size
			for p := at + 2; p < end; {
				n := int(t[p])
				if p+1+n+2 > end {
					break walk
				}
				sttbf = append(sttbf, t[p+1:p+1+n])
				p += 1 + n + 2
			}
			at = end
		case 0x11:
			n, ok := u16(at)
			if !ok {
				break walk
			}
			at += 2
			for range n {
				if at+3 > len(t) {
					break walk
				}
				ibst, size := le.Uint16(t[at:]), int(t[at+2])
				if at+3+size+1 > len(t) {
					break walk
				}
				if _, seen := names[ibst]; !seen {
					names[ibst] = t[at+3 : at+3+size]
				}
				at += 3 + size + 1
			}
		case 0x12:
			next, ok := skipToolbars6(t, at)
			if !ok {
				break walk
			}
			at = next
		default:
			break walk
		}
	}
	if !ended {
		damaged = true
	}
	for _, m := range mcds {
		mac := macro6{executeOnly: m.key != 0, at: m.at, n: m.n}
		text := func(b []byte) string {
			s, _ := charset.DecodeCodePage(cp, b)
			s, n := clean.StringCounts([]byte(s), clean.Prose)
			mac.cleaned.Add(n)
			return s
		}
		if int(m.ibstName) < len(sttbf) {
			mac.name = text(sttbf[m.ibstName])
		}
		if mac.name == "" {
			mac.name = text(names[m.ibst])
		}
		if m.desc != 0xFFFF && int(m.desc) < len(sttbf) {
			mac.desc = text(sttbf[m.desc])
		}
		macros = append(macros, mac)
	}
	return macros, damaged
}

// skipToolbars6 steps over the toolbars of a command table, whose record
// begins after its first byte at at in t: it returns where the next
// record begins, or false where the toolbars run past the table.
func skipToolbars6(t []byte, at int) (int, bool) {
	if at+11 > len(t) {
		return 0, false
	}
	head, own, change := int(le.Uint16(t[at+3:])), int(le.Uint16(t[at+5:])), int(le.Uint16(t[at+7:]))
	count := int(le.Uint16(t[at+9:]))
	if head < 2 {
		return 0, false
	}
	at += 11
	defined := 0
	for range count {
		if at+head+2 > len(t) {
			return 0, false
		}
		size := change
		if le.Uint16(t[at:]) == 0xFFFF {
			size = own
			defined++
		}
		n := int(le.Uint16(t[at+head:]))
		at += head + 2 + n*size
		if at > len(t) {
			return 0, false
		}
	}
	for range defined {
		if at >= len(t) || at+1+int(t[at]) > len(t) {
			return 0, false
		}
		at += 1 + int(t[at])
	}
	return at, true
}
