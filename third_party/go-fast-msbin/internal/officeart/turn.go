package officeart

import (
	"math"

	"github.com/go-fast-docs/go-fast-core/picture"
)

// The properties that say how a shape is turned and mirrored.
const (
	// PropRotation is how far it is turned: degrees clockwise, in 65536ths
	// ([MS-ODRAW] 2.3.18.5).
	PropRotation = 0x0004
	// PropShapeBools are the shape's booleans ([MS-ODRAW] 2.3.2.12),
	// fFlipHOverride and fFlipVOverride among them.
	PropShapeBools = 0x033F
	// PropCropTop and the three after it (bottom, left, right) are what is
	// cut off the picture at each side, in 65536ths of its height or width
	// ([MS-ODRAW] 2.3.23.1 to 2.3.23.4).
	PropCropTop = 0x0100
)

// Shown is how a shape shows its picture: without what it cuts off it, and
// then in a position. The cut is kept as the file says it (PropCropTop and
// those after it).
type Shown struct {
	cut  [4]int32
	Turn picture.Turn
}

// Cut returns what is cut off the picture.
func (s Shown) Cut() picture.Cut {
	part := func(i int) float64 { return float64(s.cut[i]) / 65536 }
	return picture.Cut{Top: part(0), Bottom: part(1), Left: part(2), Right: part(3)}
}

// Lies is how a shape lies in what holds it, and what it cuts off its
// picture, as the file says it.
type Lies struct {
	Flags    uint32   // of its Sp record (Flags)
	Rotation uint32   // PropRotation
	Bools    uint32   // PropShapeBools
	Crop     [4]int32 // PropCropTop and the three after it
}

// Flags returns the flags of an Sp record ([MS-ODRAW] 2.2.40).
func Flags(sp []byte) uint32 {
	if len(sp) < 8 {
		return 0
	}
	return le.Uint32(sp[4:])
}

// Read takes from p what it says of how the shape lies.
func (l *Lies) Read(p *Props) {
	if v, ok := p.Value(PropRotation); ok {
		l.Rotation = v
	}
	if v, ok := p.Value(PropShapeBools); ok {
		l.Bools = v
	}
	for i := range l.Crop {
		if v, ok := p.Value(PropCropTop + uint16(i)); ok {
			l.Crop[i] = int32(v)
		}
	}
}

// Shown returns how the shape shows its picture, turned by the groups it
// is in by degrees clockwise (Turn). The picture is cropped first: the
// four sides are those of the picture as it is stored.
func (l *Lies) Shown(degrees float64) Shown { return Shown{l.Crop, l.Turn(degrees)} }

// Cropped returns how the shape with the properties p shows its picture
// where no file tried turns or mirrors one: on a sheet, and in the line of
// a text. It is cropped, and a turn is not looked at.
func Cropped(p *Props) Shown {
	var l Lies
	l.Read(p)
	return Shown{cut: l.Crop}
}

// Turn returns the position nearest to how the shape shows its picture:
// mirrored first, then turned about its middle, and then turned by the
// groups it is in, by degrees clockwise.
//
// The flags fFlipH and fFlipV of the Sp record alone do not mirror a
// picture: the property fFlipHOverride or fFlipVOverride must say so
// beside them. Office 97 and 2000 do not know that property (notes 19 and
// 20 of [MS-ODRAW]) and can set the flags on a picture they show as it is
// stored: the thumbnail PowerPoint 2000 made of such a slide shows it so.
// Every picture found that a later program mirrors has both. A group
// that is mirrored is not followed.
func (l *Lies) Turn(degrees float64) picture.Turn {
	const (
		across, acrossSet = 0x40, 0x00800080 // fFlipH, fFlipHOverride and the bit that says it is set
		down, downSet     = 0x80, 0x00400040
	)
	sin, cos := math.Sincos((l.Degrees() + degrees) * math.Pi / 180)
	a, b, c, d := cos, sin, -sin, cos
	if l.Flags&across != 0 && l.Bools&acrossSet == acrossSet {
		a, b = -a, -b
	}
	if l.Flags&down != 0 && l.Bools&downSet == downSet {
		c, d = -c, -d
	}
	return picture.Of(a, b, c, d)
}

// Degrees returns how far the shape is turned clockwise in what holds it.
func (l *Lies) Degrees() float64 { return float64(int32(l.Rotation)) / 65536 }
