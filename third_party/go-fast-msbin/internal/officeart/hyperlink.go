package officeart

import (
	"github.com/go-fast-docs/go-fast-core/charset"
)

// The class identifiers a hyperlink names ([MS-OSHARED] 2.3.7), as they
// stand in the file: the hyperlink object's own (StdHlink, which comes
// before the object in a shape's pihlShape and in Excel's HLink record),
// and those of the two kinds of target that are read.
var (
	stdHlink    = [16]byte{0xD0, 0xC9, 0xEA, 0x79, 0xF9, 0xBA, 0xCE, 0x11, 0x8C, 0x82, 0x00, 0xAA, 0x00, 0x4B, 0xA9, 0x0B}
	urlMoniker  = [16]byte{0xE0, 0xC9, 0xEA, 0x79, 0xF9, 0xBA, 0xCE, 0x11, 0x8C, 0x82, 0x00, 0xAA, 0x00, 0x4B, 0xA9, 0x0B}
	fileMoniker = [16]byte{0x03, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46}
)

// HyperlinkTarget reads a hyperlink object ([MS-OSHARED] 2.3.7.1: a
// version, flags, and the strings and target the flags say follow) and
// returns where it leads: an address or a path, with "#place" where it
// names a place in the target, or only "#place" for a place in the
// document itself. It returns "" for a hyperlink it cannot read or whose
// target is of a kind that is not read. The target is as the file gives
// it: the caller cleans it.
func HyperlinkTarget(b []byte) string {
	if len(b) < 8 {
		return ""
	}
	const (
		hasMoniker     = 0x001
		hasLocation    = 0x008
		hasDisplayName = 0x010
		hasFrameName   = 0x080
		monikerAsStr   = 0x100
	)
	flags := le.Uint32(b[4:])
	p := b[8:]
	// A string of the hyperlink: a count of 16-bit units, the terminator
	// among them, and the units.
	str := func() (string, bool) {
		if len(p) < 4 {
			return "", false
		}
		n := int64(le.Uint32(p))
		if n*2 > int64(len(p)-4) {
			return "", false
		}
		s := wide(p[4 : 4+n*2])
		p = p[4+n*2:]
		return s, true
	}
	if flags&hasDisplayName != 0 {
		if _, ok := str(); !ok {
			return ""
		}
	}
	if flags&hasFrameName != 0 {
		if _, ok := str(); !ok {
			return ""
		}
	}
	target := ""
	switch {
	case flags&hasMoniker != 0 && flags&monikerAsStr != 0:
		s, ok := str()
		if !ok {
			return ""
		}
		target = s
	case flags&hasMoniker != 0:
		if len(p) < 16 {
			return ""
		}
		var class [16]byte
		copy(class[:], p)
		p = p[16:]
		switch class {
		case urlMoniker:
			// The length of what follows in bytes, and the address,
			// which ends at its terminator.
			if len(p) < 4 {
				return ""
			}
			n := int64(le.Uint32(p))
			if n > int64(len(p)-4) {
				return ""
			}
			target = wide(p[4 : 4+n])
			p = p[4+n:]
		case fileMoniker:
			// How many folders up, the path in a code page, and after
			// some fixed fields the path in Unicode if it needs it.
			if len(p) < 6 {
				return ""
			}
			up, n := int(le.Uint16(p)), int64(le.Uint32(p[2:]))
			if n > int64(len(p)-6) {
				return ""
			}
			ansi := p[6 : 6+n]
			p = p[6+n:]
			if len(p) < 28 {
				return ""
			}
			size := int64(le.Uint32(p[24:]))
			p = p[28:]
			path := ""
			if size >= 6 && size <= int64(len(p)) {
				path = wide(p[6:size])
				p = p[size:]
			} else {
				for i, ch := range ansi {
					if ch == 0 {
						ansi = ansi[:i]
						break
					}
				}
				path, _ = charset.DecodeCodePage(1252, ansi)
			}
			for ; up > 0 && up < 64; up-- {
				path = `..\` + path
			}
			target = path
		default:
			return "" // a target of a kind that is not read
		}
	}
	if flags&hasLocation != 0 {
		if loc, ok := str(); ok && loc != "" {
			target += "#" + loc
		}
	}
	return target
}

// Hyperlink returns where the shape leads when it is clicked: the target
// of its hyperlink (pihlShape, of the shape's properties in [MS-ODRAW]:
// the class identifier of a hyperlink object, then the object), as
// HyperlinkTarget gives it, or "" where it has none.
func (p *Props) Hyperlink() string {
	b, ok := p.bytesOf(PropHyperlink)
	if !ok || len(b) < 16 {
		return ""
	}
	if [16]byte(b[:16]) == stdHlink {
		b = b[16:]
	}
	return HyperlinkTarget(b)
}
