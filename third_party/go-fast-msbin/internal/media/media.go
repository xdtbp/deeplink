// Package media makes the image blocks of pictures the three formats keep
// through the drawing layer.
package media

import (
	"bytes"
	"context"
	"errors"
	"image"
	_ "image/gif" // sizes of pictures are read from their headers
	_ "image/jpeg"
	_ "image/png"
	"sync"

	"github.com/go-fast-docs/go-fast-core"
	"github.com/go-fast-docs/go-fast-core/metafile"
	"github.com/go-fast-docs/go-fast-core/picture"
	"github.com/go-fast-docs/go-fast-msbin/internal/officeart"
)

// ErrBudget says the limit on decoded bytes was reached while a picture
// the file keeps compressed was expanded.
var ErrBudget = errors.New("the limit on decoded bytes was reached")

// errDamaged says that a drawing cannot be expanded.
var errDamaged = errors.New("a drawing that cannot be expanded")

// Pictures are the pictures of a document. Their zero value is ready for
// use, by several goroutines.
type Pictures struct {
	// Marks says which of them are shown in another way than they are
	// stored in.
	Marks picture.Marks
	files metafile.Files
}

// memory keeps what drawings were expanded into for the next, of any
// document: nothing that is read of one has its bytes. What is larger than
// maxKept is not kept.
var memory sync.Pool

const maxKept = 4 << 20

// Picture is a picture as the file stores it. Format is the format its
// header is in, as go-fast-core's picture.Format has it ("png", "jpeg"),
// "" where the standard library can read none. Info is what a drawing of
// Windows (WMF, EMF) holds, nil for any other.
type Picture struct {
	gofastcore.Image
	Format string
	Info   *metafile.Info
}

// Read describes the picture of a record: its name, which is id and the
// extension of its type; its type; its size in pixels where the format is one
// the standard library can read a header of; and with ImagesData its bytes,
// as a file of its type holds them. A picture that the file keeps compressed
// is expanded for its bytes, and what it expands to is taken from the decode
// budget of ctx.
//
// A drawing of Windows is read for what it holds whatever mode is, once for
// each place in the file: at names the place of its record, as entries of the
// store can name one record, or records over one another; it is "" for a
// record inside its entry, which no other has. What is gone over for it is
// taken from the decode budget, compressed or not. One that cannot be expanded
// is damaged.
//
// The error is ErrBudget if the budget ran out, and nil otherwise: a picture
// that cannot be read is still named. body, if it is not nil, returns the body
// of a record that has none, and is called where the bytes are needed.
func (p *Pictures) Read(ctx context.Context, id, at string, blip officeart.Rec, body func() []byte, mode gofastcore.ImageMode) (*Picture, error) {
	img := &Picture{Image: gofastcore.Image{ID: id}}
	if blip.Type == 0 {
		return img, nil
	}
	pic, err := officeart.Blip(blip, false, 0, nil)
	img.MIME = pic.MIME
	if pic.Ext != "" {
		img.ID += "." + pic.Ext
	}
	if err != nil {
		return img, nil
	}
	decoded := gofastcore.DecodeBudgetFrom(ctx)
	compressed := false
	expand := func(into []byte) ([]byte, error) {
		left := int64(1) << 40
		if decoded != nil {
			left = decoded.Left()
		}
		if left < 0 {
			return nil, ErrBudget // before the body is read
		}
		if body != nil {
			blip.Body, body = body(), nil
		}
		pic, err := officeart.Blip(blip, true, left, into)
		if errors.Is(err, officeart.ErrBudget) || err == nil && pic.Compressed && !decoded.Take(int64(len(pic.Data))) {
			return nil, ErrBudget
		}
		if err != nil {
			return nil, errDamaged
		}
		compressed = pic.Compressed
		return pic.Data, nil
	}
	// The size in pixels of a drawing is not in a header the standard library
	// reads.
	var data []byte
	if mode == gofastcore.ImagesData || pic.Ext != "pict" && !officeart.IsDrawing(blip) {
		if data, err = expand(nil); errors.Is(err, ErrBudget) {
			return img, err
		}
	}
	if officeart.IsDrawing(blip) {
		if at == "" {
			at = img.ID
		}
		into, _ := memory.Get().(*[]byte)
		if into == nil {
			into = new([]byte)
		}
		img.Info, err = p.files.Read(ctx, at, func() ([]byte, error) {
			file, err := data, err
			if file == nil && err == nil {
				if file, err = expand(*into); compressed && cap(file) <= maxKept {
					*into = file
				}
			}
			if err != nil {
				return nil, err
			}
			// No less is taken than the record has: where records lie over
			// one another, each is gone over.
			over := len(blip.Body)
			if compressed {
				over -= len(file)
			}
			if over > 0 && !decoded.Take(int64(over)) {
				return nil, ErrBudget
			}
			return file, nil
		})
		memory.Put(into)
		switch {
		case errors.Is(err, ErrBudget):
			return img, ErrBudget
		case errors.Is(err, errDamaged):
			img.Info = &metafile.Info{MIME: pic.MIME, Damaged: true}
		}
	}
	if cfg, name, err := image.DecodeConfig(bytes.NewReader(data[:min(len(data), 1<<20)])); err == nil {
		img.Width, img.Height, img.Format = cfg.Width, cfg.Height, picture.Format(name, cfg)
	}
	if mode == gofastcore.ImagesData {
		img.Data = data
	}
	return img, nil
}

// Place makes b, a block that shows the picture, describe it as the document
// shows it, and returns the note with the text it draws, which follows b, and
// whether there is one: go-fast-core's metafile.Info.Place. b has no image
// with ImagesNone. What there is to say of a drawing is added to drawn.
func (p *Pictures) Place(pic *Picture, b *gofastcore.Block, c picture.Cut, t picture.Turn, drawn **metafile.Remarks) (note gofastcore.Block, ok bool) {
	if pic.Info == nil {
		if b.Image != nil {
			p.Marks.Place(b.Image, pic.Format, c, t)
		}
		return note, false
	}
	var r metafile.Remarks
	if r.Add(pic.ID, pic.Info); !r.Empty() {
		if *drawn == nil {
			*drawn = &metafile.Remarks{}
		}
		(*drawn).Join(&r)
	}
	return pic.Info.Place(&p.Marks, b, pic.ID, c, t)
}
