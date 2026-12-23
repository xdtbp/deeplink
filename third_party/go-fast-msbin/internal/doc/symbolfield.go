package doc

import (
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-fast-docs/go-fast-core/charset"
	"github.com/go-fast-docs/go-fast-core/fieldcode"
	"github.com/go-fast-docs/go-fast-core/symbol"
)

// fltSymbol is the type number of SYMBOL ([MS-DOC] 2.9.90).
const fltSymbol = 0x39

// isSymbol reports whether the field is a SYMBOL field: by the type
// number the file stores for it, where it stores one [MS-DOC] lists, and
// otherwise by the first word of its code.
func (f *field) isSymbol() bool {
	if f.typed {
		return f.flt == fltSymbol
	}
	return fieldcode.Type(f.code) == "SYMBOL"
}

// symbolField puts the character of a SYMBOL field whose result holds no
// text in the text where the field stands, as go-fast-rtf does: Word
// writes such a field with an empty result, or with none, so the
// character is in the instruction alone. It is written as text typed
// there would be (fieldText).
func (r *reader) symbolField(code []byte, a attrs, c *chp) {
	// Text of one byte to a character is windows-1252 in a document of
	// Word 97 to 2003 ([MS-DOC] 2.9.73, FcCompressed), and so is the
	// byte of a field that names no other reading.
	text, _, missed, ok := symbolFieldText(string(code), 1252)
	if !ok {
		return
	}
	r.unmapped += missed
	r.fieldText(text, a, c)
}

// fieldText writes text a field shows that is not in its result, where
// the field ends: in the run of the field's end mark, with that run's
// formatting (a), its display reasons and the link it is in; in a run a
// tracked change removed (c), with the text removed.
func (r *reader) fieldText(text string, a attrs, c *chp) {
	if r.d.opts != nil && r.d.opts.Spans {
		a.href = r.linkHref()
	}
	if c.del {
		d := r.deletion(c)
		d.attr(a)
		for _, ch := range text {
			d.put(ch)
		}
		return
	}
	r.attr(a)
	for _, ch := range text {
		r.put(ch)
	}
}

// symbolFieldText reads the instruction of a SYMBOL field ([ECMA-376]
// part 1, 17.16.5, SYMBOL): the character's code, in decimal or in
// hexadecimal after "0x", and its switches. It gives the character the
// field shows, as go-fast-rtf's function of the same name does:
//
//   - with \f naming a font core's symbol knows (Symbol, Wingdings,
//     Wingdings 2, Wingdings 3, Webdings), the character the font draws
//     for the code, a code of 0x20 to 0xFF or of 0xF020 to 0xF0FF by its
//     low byte (symbol.Code), as text typed in the font is read; a code
//     the font gives no character for is U+FFFD, counted in
//     text.unmapped_glyphs;
//   - else with \u, the Unicode character of that code point;
//   - else with \j, the character the code is in code page 932
//     (Shift-JIS), one byte or two;
//   - else (\a, or no switch), the character the code, a byte, is in the
//     document's code page, ansi.
//
// \h (the line's height) and \s (the size) say nothing of the character.
// ok is false where the instruction gives no character: no code that can
// be read, or one that is not a byte where a byte is asked for. missed
// characters of text are U+FFFD: of the code page cp, or, where cp is
// not above 0, codes of a symbol font or half of a surrogate pair.
func symbolFieldText(code string, ansi int) (text string, cp, missed int, ok bool) {
	words := fieldWords(code)
	var (
		font                    string
		num                     int64 = -1
		unicode, ansiByte, sjis bool
	)
	for i := 1; i < len(words); i++ {
		w := words[i]
		if len(w) == 2 && w[0] == '\\' {
			switch w[1] | 0x20 {
			case 'f':
				if i+1 < len(words) {
					font = words[i+1]
					i++
				}
			case 's':
				i++
			case 'u':
				unicode = true
			case 'a':
				ansiByte = true
			case 'j':
				sjis = true
			}
			continue
		}
		if num < 0 {
			base, digits := 10, w
			if len(w) > 2 && w[0] == '0' && w[1]|0x20 == 'x' {
				base, digits = 16, w[2:]
			}
			n, err := strconv.ParseUint(digits, base, 32)
			if err != nil {
				return "", 0, 0, false
			}
			num = int64(n)
		}
	}
	if num < 0 {
		return "", 0, 0, false
	}
	if sym := symbol.ByName(font); sym != symbol.None && num <= 0xFFFF {
		if b, isCode := symbol.Code(rune(num)); isCode {
			if c, mapped := sym.Rune(b); mapped {
				return string(c), 0, 0, true
			}
			return string(utf8.RuneError), charset.Symbol, 1, true
		}
	}
	switch {
	case unicode:
		switch {
		case num >= 0xD800 && num < 0xE000:
			return string(utf8.RuneError), -1, 1, true // half of a pair alone
		case num > 0x10FFFF:
			return string(utf8.RuneError), 0, 0, true
		}
		return string(rune(num)), 0, 0, true
	case sjis && !ansiByte:
		cp = 932
	default:
		cp = ansi
	}
	var raw []byte
	switch {
	case num <= 0xFF:
		raw = []byte{byte(num)}
	case cp == 932 && num <= 0xFFFF:
		raw = []byte{byte(num >> 8), byte(num)}
	default:
		return "", 0, 0, false
	}
	text, missed = charset.DecodeCodePage(cp, raw)
	return text, cp, missed, true
}

// fieldWords splits a field instruction into its words; a quoted string
// is one word, without its quotes, and a doubled backslash in it is one.
func fieldWords(code string) []string {
	var out []string
	var cur strings.Builder
	in, any := false, false
	for i := 0; i < len(code); i++ {
		c := code[i]
		switch {
		case c == '"':
			in, any = !in, true
		case c == '\\' && in && i+1 < len(code) && code[i+1] == '\\':
			cur.WriteByte('\\')
			i++
		case (c == ' ' || c == '\t' || c == '\n') && !in:
			if any {
				out = append(out, cur.String())
				cur.Reset()
				any = false
			}
		default:
			cur.WriteByte(c)
			any = true
		}
		if len(out) > 64 {
			break
		}
	}
	if any {
		out = append(out, cur.String())
	}
	return out
}
