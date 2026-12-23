// Package numtext writes a number the file stores as text: a cell's
// stored value (Options.Cells) and a number of a property set. Both are
// written as ECMAScript writes a number (Number::toString), as
// encoding/json and go-fast-core's JSON writer write a float64: the
// fewest digits that read back as the same float64, in decimal from 1e-6
// up to 1e21 ("1234567", "0.000012345"), and with an exponent outside
// ("1e+21", "1e-7").
package numtext

import (
	"math"
	"strconv"
)

// Append appends v to dst. NaN and the infinities, which no reader here
// gives, are written as strconv writes them.
func Append(dst []byte, v float64) []byte {
	format := byte('f')
	if a := math.Abs(v); a != 0 && (a < 1e-6 || a >= 1e21) {
		format = 'e'
	}
	n := len(dst)
	dst = strconv.AppendFloat(dst, v, format, -1, 64)
	if format == 'e' {
		// e-07 becomes e-7, as ECMAScript writes it.
		if m := len(dst); m-n >= 4 && dst[m-4] == 'e' && dst[m-3] == '-' && dst[m-2] == '0' {
			dst[m-2] = dst[m-1]
			dst = dst[:m-1]
		}
	}
	return dst
}

// String returns v as Append writes it.
func String(v float64) string {
	var buf [32]byte
	return string(Append(buf[:0], v))
}
