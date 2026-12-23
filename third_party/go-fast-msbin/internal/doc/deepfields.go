package doc

import "github.com/go-fast-docs/go-fast-core/fieldcode"

// deepFields are the fields nested past maxFieldDepth inside those read,
// the innermost last, in a document of any version. Their results are
// text and their codes are not kept, and what is kept of each is a bit:
// whether its result has begun. So a file that nests fields without end
// costs a bit for each, and the text in them is not checked against
// every field around it.
//
// What a field does (fieldcode.Kind) is still read, so that one that
// brings in another file or runs something is counted: by its type
// number where the caller knows it, else by the first word of its code,
// read while the field is the innermost and before a field nested in it
// begins. Whether it is an INCLUDEPICTURE field is kept too, a bit, so
// that a picture in its result is counted with it.
type deepFields struct {
	n      int      // how many
	result []uint64 // of each, whether its result has begun
	code   int      // how many have not
	incl   []uint64 // of each, whether it is an INCLUDEPICTURE field
	// inIncl is how many INCLUDEPICTURE fields are in their results.
	inIncl int
	// The start of the code of the innermost, while its type is being
	// read.
	prefix  []byte
	reading bool
}

// maxDeepPrefix bounds the start of a code its type is read from:
// spaces, then a word of at most fieldcode.MaxType bytes.
const maxDeepPrefix = 2 * fieldcode.MaxType

// begin begins a field; read says its type is to be read from its code,
// include that it is known to be an INCLUDEPICTURE field. It returns
// what the field before it, whose type was being read, does.
func (f *deepFields) begin(read, include bool) fieldcode.Kind {
	k := f.settle()
	if f.n/64 >= len(f.result) {
		f.result = append(f.result, 0)
		f.incl = append(f.incl, 0)
	}
	f.result[f.n/64] &^= 1 << (f.n % 64)
	f.setIncl(f.n, include)
	f.n++
	f.code++
	f.reading = read
	return k
}

// sep begins the result of the innermost. It returns what the field
// whose type was being read does.
func (f *deepFields) sep() fieldcode.Kind {
	k := f.settle()
	if i := f.n - 1; f.result[i/64]&(1<<(i%64)) == 0 {
		f.result[i/64] |= 1 << (i % 64)
		f.code--
		if f.incl[i/64]&(1<<(i%64)) != 0 {
			f.inIncl++
		}
	}
	return k
}

// end ends the innermost. It returns what the field whose type was
// being read does.
func (f *deepFields) end() fieldcode.Kind {
	k := f.settle()
	f.n--
	switch i := f.n; {
	case f.result[i/64]&(1<<(i%64)) == 0:
		f.code--
	case f.incl[i/64]&(1<<(i%64)) != 0:
		f.inIncl--
	}
	return k
}

func (f *deepFields) setIncl(i int, include bool) {
	if include {
		f.incl[i/64] |= 1 << (i % 64)
	} else {
		f.incl[i/64] &^= 1 << (i % 64)
	}
}

// add adds a byte of the code of the innermost field whose code is
// being read, one of these.
func (f *deepFields) add(c byte) {
	if f.reading && len(f.prefix) < maxDeepPrefix {
		f.prefix = append(f.prefix, c)
	}
}

// settle ends the reading of the type of the innermost, and returns what
// it says.
func (f *deepFields) settle() fieldcode.Kind {
	if !f.reading {
		return fieldcode.Other
	}
	f.reading = false
	typ := fieldcode.Type(f.prefix)
	f.prefix = f.prefix[:0]
	if typ == "INCLUDEPICTURE" {
		f.setIncl(f.n-1, true)
	}
	return fieldcode.KindOf(typ)
}

// reset forgets them all, as fields that were none.
func (f *deepFields) reset() {
	f.n, f.code, f.inIncl, f.reading, f.prefix = 0, 0, 0, false, f.prefix[:0]
}
