// Package qrcode implements a zero-dependency pure Go standard library ISO/IEC 18004
// QR Code encoder (Byte mode, Error Correction Level M, Versions 1..20) and quiet-zone
// PNG renderer shared across native QR-code login providers (such as Bilibili and NetEase).
package qrcode

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
)

// qrVersionSpec defines ISO/IEC 18004 Version 1..20 Error Correction Level M parameters
// and alignment pattern center coordinates (Annex E / Table 9).
type qrVersionSpec struct {
	version      int
	totalCW      int
	ecPerBlock   int
	g1Blocks     int
	g1DataCW     int
	g2Blocks     int
	g2DataCW     int
	alignCenters []int
}

func (s qrVersionSpec) totalDataCodewords() int {
	return s.g1Blocks*s.g1DataCW + s.g2Blocks*s.g2DataCW
}

func (s qrVersionSpec) charCountBits() int {
	if s.version <= 9 {
		return 8
	}
	return 16
}

// Level M (15% recovery) specs for versions 1..20 (supports up to 666 UTF-8 bytes in Byte mode).
var qrSpecsLevelM = []qrVersionSpec{
	{version: 1, totalCW: 26, ecPerBlock: 10, g1Blocks: 1, g1DataCW: 16, g2Blocks: 0, g2DataCW: 0, alignCenters: nil},
	{version: 2, totalCW: 44, ecPerBlock: 16, g1Blocks: 1, g1DataCW: 28, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 18}},
	{version: 3, totalCW: 70, ecPerBlock: 26, g1Blocks: 1, g1DataCW: 44, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 22}},
	{version: 4, totalCW: 100, ecPerBlock: 18, g1Blocks: 2, g1DataCW: 32, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 26}},
	{version: 5, totalCW: 134, ecPerBlock: 24, g1Blocks: 2, g1DataCW: 43, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 30}},
	{version: 6, totalCW: 172, ecPerBlock: 16, g1Blocks: 4, g1DataCW: 27, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 34}},
	{version: 7, totalCW: 196, ecPerBlock: 18, g1Blocks: 4, g1DataCW: 31, g2Blocks: 0, g2DataCW: 0, alignCenters: []int{6, 22, 38}},
	{version: 8, totalCW: 242, ecPerBlock: 22, g1Blocks: 2, g1DataCW: 38, g2Blocks: 2, g2DataCW: 39, alignCenters: []int{6, 24, 42}},
	{version: 9, totalCW: 292, ecPerBlock: 22, g1Blocks: 3, g1DataCW: 36, g2Blocks: 2, g2DataCW: 37, alignCenters: []int{6, 26, 46}},
	{version: 10, totalCW: 346, ecPerBlock: 26, g1Blocks: 4, g1DataCW: 43, g2Blocks: 1, g2DataCW: 44, alignCenters: []int{6, 28, 50}},
	{version: 11, totalCW: 404, ecPerBlock: 30, g1Blocks: 1, g1DataCW: 50, g2Blocks: 4, g2DataCW: 51, alignCenters: []int{6, 30, 54}},
	{version: 12, totalCW: 466, ecPerBlock: 22, g1Blocks: 6, g1DataCW: 36, g2Blocks: 2, g2DataCW: 37, alignCenters: []int{6, 32, 58}},
	{version: 13, totalCW: 532, ecPerBlock: 22, g1Blocks: 8, g1DataCW: 37, g2Blocks: 1, g2DataCW: 38, alignCenters: []int{6, 34, 62}},
	{version: 14, totalCW: 581, ecPerBlock: 24, g1Blocks: 4, g1DataCW: 40, g2Blocks: 5, g2DataCW: 41, alignCenters: []int{6, 26, 46, 66}},
	{version: 15, totalCW: 655, ecPerBlock: 24, g1Blocks: 5, g1DataCW: 41, g2Blocks: 5, g2DataCW: 42, alignCenters: []int{6, 26, 48, 70}},
	{version: 16, totalCW: 733, ecPerBlock: 28, g1Blocks: 7, g1DataCW: 45, g2Blocks: 3, g2DataCW: 46, alignCenters: []int{6, 26, 50, 74}},
	{version: 17, totalCW: 815, ecPerBlock: 28, g1Blocks: 10, g1DataCW: 46, g2Blocks: 1, g2DataCW: 47, alignCenters: []int{6, 30, 54, 78}},
	{version: 18, totalCW: 901, ecPerBlock: 26, g1Blocks: 9, g1DataCW: 43, g2Blocks: 4, g2DataCW: 44, alignCenters: []int{6, 30, 56, 82}},
	{version: 19, totalCW: 991, ecPerBlock: 26, g1Blocks: 3, g1DataCW: 44, g2Blocks: 11, g2DataCW: 45, alignCenters: []int{6, 30, 58, 86}},
	{version: 20, totalCW: 1085, ecPerBlock: 26, g1Blocks: 3, g1DataCW: 41, g2Blocks: 13, g2DataCW: 42, alignCenters: []int{6, 34, 62, 90}},
}

// GF(256) lookup tables for Reed-Solomon encoding with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D).
var (
	qrGFExp [512]byte
	qrGFLog [256]byte
)

func init() {
	v := 1
	for i := 0; i < 255; i++ {
		qrGFExp[i] = byte(v)
		qrGFLog[v] = byte(i)
		v <<= 1
		if v >= 256 {
			v ^= 0x11D
		}
	}
	for i := 255; i < 512; i++ {
		qrGFExp[i] = qrGFExp[i-255]
	}
}

func qrGFMul(a, b byte) byte {
	if a == 0 || b == 0 {
		return 0
	}
	return qrGFExp[int(qrGFLog[a])+int(qrGFLog[b])]
}

func qrRSGeneratorPoly(degree int) []byte {
	poly := []byte{1}
	for i := 0; i < degree; i++ {
		next := make([]byte, len(poly)+1)
		root := qrGFExp[i]
		for j, coef := range poly {
			next[j] ^= coef
			next[j+1] ^= qrGFMul(coef, root)
		}
		poly = next
	}
	return poly
}

func qrRSRemainder(data []byte, ecCount int) []byte {
	gen := qrRSGeneratorPoly(ecCount)
	rem := make([]byte, ecCount)
	for _, b := range data {
		factor := b ^ rem[0]
		copy(rem, rem[1:])
		rem[ecCount-1] = 0
		if factor != 0 {
			for j := 0; j < ecCount; j++ {
				rem[j] ^= qrGFMul(gen[j+1], factor)
			}
		}
	}
	return rem
}

type qrMatrix struct {
	version int
	size    int
	modules []bool
	isFunc  []bool
}

func newQRMatrix(version int) *qrMatrix {
	size := 17 + 4*version
	return &qrMatrix{
		version: version,
		size:    size,
		modules: make([]bool, size*size),
		isFunc:  make([]bool, size*size),
	}
}

func (m *qrMatrix) idx(x, y int) int {
	return y*m.size + x
}

func (m *qrMatrix) get(x, y int) bool {
	return m.modules[m.idx(x, y)]
}

func (m *qrMatrix) setFunc(x, y int, dark bool) {
	i := m.idx(x, y)
	m.modules[i] = dark
	m.isFunc[i] = true
}

func (m *qrMatrix) clone() *qrMatrix {
	cp := &qrMatrix{
		version: m.version,
		size:    m.size,
		modules: make([]bool, len(m.modules)),
		isFunc:  make([]bool, len(m.isFunc)),
	}
	copy(cp.modules, m.modules)
	copy(cp.isFunc, m.isFunc)
	return cp
}

// encodeQRMatrix encodes payload into an ISO/IEC 18004 QR code boolean matrix (Byte mode, Level M).
func encodeQRMatrix(payload []byte) (*qrMatrix, error) {
	if len(payload) == 0 {
		return nil, errors.New("qr: empty payload")
	}

	spec, ok := selectQRSpecLevelM(len(payload))
	if !ok {
		return nil, fmt.Errorf("qr: payload too large (%d bytes)", len(payload))
	}

	dataCW := buildQRByteModeDataCodewords(payload, spec)
	allCW := interleaveQRBlocks(dataCW, spec)

	base := newQRMatrix(spec.version)
	base.drawFunctionPatterns(spec)
	base.placeCodewords(allCW)

	bestPenalty := int(^uint(0) >> 1)
	var best *qrMatrix
	for mask := 0; mask < 8; mask++ {
		cand := base.clone()
		cand.applyMask(mask)
		cand.drawFormatBits(0, mask) // EC level M = 00
		if spec.version >= 7 {
			cand.drawVersionBits()
		}
		p := cand.penaltyScore()
		if p < bestPenalty {
			bestPenalty = p
			best = cand
		}
	}
	return best, nil
}

// EncodePNG encodes text into a crisp black-on-white PNG with a standard 4-module quiet zone
// and returns both raw PNG bytes and its `data:image/png;base64,...` URI.
func EncodePNG(text string) ([]byte, string, error) {
	mat, err := encodeQRMatrix([]byte(text))
	if err != nil {
		return nil, "", err
	}

	const quietModules = 4
	totalModules := mat.size + quietModules*2
	scale := 280 / totalModules
	if scale < 4 {
		scale = 4
	}
	if scale > 8 {
		scale = 8
	}
	imgSize := totalModules * scale

	palette := color.Palette{color.White, color.Black}
	img := image.NewPaletted(image.Rect(0, 0, imgSize, imgSize), palette)
	// Palette index 0 is White (default zero-value), so only dark modules need drawing.
	for y := 0; y < mat.size; y++ {
		for x := 0; x < mat.size; x++ {
			if !mat.get(x, y) {
				continue
			}
			px0 := (x + quietModules) * scale
			py0 := (y + quietModules) * scale
			for dy := 0; dy < scale; dy++ {
				rowOff := (py0+dy)*img.Stride + px0
				for dx := 0; dx < scale; dx++ {
					img.Pix[rowOff+dx] = 1
				}
			}
		}
	}

	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		return nil, "", fmt.Errorf("qr: encode png: %w", err)
	}
	raw := buf.Bytes()
	dataURI := "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw)
	return raw, dataURI, nil
}

func selectQRSpecLevelM(payloadLen int) (qrVersionSpec, bool) {
	for _, spec := range qrSpecsLevelM {
		neededBits := 4 + spec.charCountBits() + payloadLen*8
		if neededBits <= spec.totalDataCodewords()*8 {
			return spec, true
		}
	}
	return qrVersionSpec{}, false
}

type qrBitBuffer struct {
	data []byte
	bits int
}

func (b *qrBitBuffer) appendBits(val uint32, length int) {
	for i := length - 1; i >= 0; i-- {
		bit := (val >> uint(i)) & 1
		if b.bits%8 == 0 {
			b.data = append(b.data, 0)
		}
		if bit != 0 {
			b.data[b.bits/8] |= 1 << uint(7-(b.bits%8))
		}
		b.bits++
	}
}

func buildQRByteModeDataCodewords(payload []byte, spec qrVersionSpec) []byte {
	totalDataCW := spec.totalDataCodewords()
	totalDataBits := totalDataCW * 8

	var bb qrBitBuffer
	bb.data = make([]byte, 0, totalDataCW)
	// Mode indicator: Byte mode = 0100.
	bb.appendBits(0x4, 4)
	bb.appendBits(uint32(len(payload)), spec.charCountBits())
	for _, c := range payload {
		bb.appendBits(uint32(c), 8)
	}

	// Terminator: up to 4 zero bits.
	term := totalDataBits - bb.bits
	if term > 4 {
		term = 4
	}
	if term > 0 {
		bb.appendBits(0, term)
	}
	// Pad to byte boundary.
	if rem := bb.bits % 8; rem != 0 {
		bb.appendBits(0, 8-rem)
	}
	// Pad codewords alternating 0xEC and 0x11.
	padBytes := [2]byte{0xEC, 0x11}
	for i := 0; len(bb.data) < totalDataCW; i++ {
		bb.data = append(bb.data, padBytes[i&1])
	}
	return bb.data
}

func interleaveQRBlocks(dataCW []byte, spec qrVersionSpec) []byte {
	numBlocks := spec.g1Blocks + spec.g2Blocks
	dataBlocks := make([][]byte, 0, numBlocks)
	ecBlocks := make([][]byte, 0, numBlocks)

	offset := 0
	for i := 0; i < spec.g1Blocks; i++ {
		blk := dataCW[offset : offset+spec.g1DataCW]
		offset += spec.g1DataCW
		dataBlocks = append(dataBlocks, blk)
		ecBlocks = append(ecBlocks, qrRSRemainder(blk, spec.ecPerBlock))
	}
	for i := 0; i < spec.g2Blocks; i++ {
		blk := dataCW[offset : offset+spec.g2DataCW]
		offset += spec.g2DataCW
		dataBlocks = append(dataBlocks, blk)
		ecBlocks = append(ecBlocks, qrRSRemainder(blk, spec.ecPerBlock))
	}

	maxDataLen := spec.g1DataCW
	if spec.g2Blocks > 0 && spec.g2DataCW > maxDataLen {
		maxDataLen = spec.g2DataCW
	}

	out := make([]byte, 0, spec.totalCW)
	for i := 0; i < maxDataLen; i++ {
		for _, blk := range dataBlocks {
			if i < len(blk) {
				out = append(out, blk[i])
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for _, ec := range ecBlocks {
			out = append(out, ec[i])
		}
	}
	return out
}

func (m *qrMatrix) drawFunctionPatterns(spec qrVersionSpec) {
	// 1. Timing patterns along row 6 and column 6.
	for i := 0; i < m.size; i++ {
		dark := i%2 == 0
		m.setFunc(i, 6, dark)
		m.setFunc(6, i, dark)
	}

	// 2. Three 7x7 finder patterns + 1-module white separators.
	m.drawFinderPattern(3, 3)
	m.drawFinderPattern(m.size-4, 3)
	m.drawFinderPattern(3, m.size-4)

	// 3. Alignment patterns (5x5), skipping the three corners occupied by finder patterns.
	centers := spec.alignCenters
	lastIdx := len(centers) - 1
	for iy, cy := range centers {
		for ix, cx := range centers {
			if (ix == 0 && iy == 0) || (ix == lastIdx && iy == 0) || (ix == 0 && iy == lastIdx) {
				continue
			}
			m.drawAlignmentPattern(cx, cy)
		}
	}

	// 4. Reserve format information areas (placeholder overwritten after masking) and dark module.
	m.drawFormatBits(0, 0)
	m.setFunc(8, m.size-8, true)

	// 5. Reserve version information areas for version >= 7.
	if m.version >= 7 {
		m.drawVersionBits()
	}
}

func (m *qrMatrix) drawFinderPattern(cx, cy int) {
	for dy := -4; dy <= 4; dy++ {
		for dx := -4; dx <= 4; dx++ {
			x, y := cx+dx, cy+dy
			if x < 0 || x >= m.size || y < 0 || y >= m.size {
				continue
			}
			dist := absInt(dx)
			if ay := absInt(dy); ay > dist {
				dist = ay
			}
			dark := dist != 2 && dist != 4
			m.setFunc(x, y, dark)
		}
	}
}

func (m *qrMatrix) drawAlignmentPattern(cx, cy int) {
	for dy := -2; dy <= 2; dy++ {
		for dx := -2; dx <= 2; dx++ {
			dist := absInt(dx)
			if ay := absInt(dy); ay > dist {
				dist = ay
			}
			m.setFunc(cx+dx, cy+dy, dist != 1)
		}
	}
}

func qrFormatInfoBits(ecIndicator, mask int) uint32 {
	data := uint32((ecIndicator&0x3)<<3 | (mask & 0x7))
	rem := data
	for i := 0; i < 10; i++ {
		rem = (rem << 1) ^ ((rem >> 9) * 0x537)
	}
	return ((data << 10) | rem) ^ 0x5412
}

func (m *qrMatrix) drawFormatBits(ecIndicator, mask int) {
	bits := qrFormatInfoBits(ecIndicator, mask)

	// Copy 1: around top-left finder pattern (MSB bit 14 -> LSB bit 0).
	for i := 0; i <= 5; i++ {
		m.setFunc(i, 8, ((bits>>uint(14-i))&1) != 0)
	}
	m.setFunc(7, 8, ((bits>>8)&1) != 0)
	m.setFunc(8, 8, ((bits>>7)&1) != 0)
	m.setFunc(8, 7, ((bits>>6)&1) != 0)
	for i := 0; i <= 5; i++ {
		m.setFunc(8, 5-i, ((bits>>uint(5-i))&1) != 0)
	}

	// Copy 2: bottom-left vertical (bits 14..8) and top-right horizontal (bits 7..0).
	for i := 0; i <= 6; i++ {
		m.setFunc(8, m.size-1-i, ((bits>>uint(14-i))&1) != 0)
	}
	for i := 0; i <= 7; i++ {
		m.setFunc(m.size-8+i, 8, ((bits>>uint(7-i))&1) != 0)
	}
}

func qrVersionInfoBits(version int) uint32 {
	rem := uint32(version)
	for i := 0; i < 12; i++ {
		rem = (rem << 1) ^ ((rem >> 11) * 0x1F25)
	}
	return (uint32(version) << 12) | rem
}

func (m *qrMatrix) drawVersionBits() {
	bits := qrVersionInfoBits(m.version)
	for i := 0; i < 18; i++ {
		dark := ((bits >> uint(i)) & 1) != 0
		a := m.size - 11 + i%3
		b := i / 3
		m.setFunc(a, b, dark) // top-right 3x6
		m.setFunc(b, a, dark) // bottom-left 6x3
	}
}

func (m *qrMatrix) placeCodewords(codewords []byte) {
	bitIdx := 0
	totalBits := len(codewords) * 8
	upward := true

	for right := m.size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for step := 0; step < m.size; step++ {
			y := step
			if upward {
				y = m.size - 1 - step
			}
			for dx := 0; dx < 2; dx++ {
				x := right - dx
				i := m.idx(x, y)
				if m.isFunc[i] {
					continue
				}
				dark := false
				if bitIdx < totalBits {
					dark = ((codewords[bitIdx>>3] >> uint(7-(bitIdx&7))) & 1) != 0
				}
				m.modules[i] = dark
				bitIdx++
			}
		}
		upward = !upward
	}
}

func qrMaskBit(mask, x, y int) bool {
	switch mask {
	case 0:
		return (y+x)%2 == 0
	case 1:
		return y%2 == 0
	case 2:
		return x%3 == 0
	case 3:
		return (y+x)%3 == 0
	case 4:
		return (y/2+x/3)%2 == 0
	case 5:
		return (y*x)%2+(y*x)%3 == 0
	case 6:
		return ((y*x)%2+(y*x)%3)%2 == 0
	case 7:
		return ((y+x)%2+(y*x)%3)%2 == 0
	default:
		return false
	}
}

func (m *qrMatrix) applyMask(mask int) {
	for y := 0; y < m.size; y++ {
		for x := 0; x < m.size; x++ {
			i := m.idx(x, y)
			if !m.isFunc[i] && qrMaskBit(mask, x, y) {
				m.modules[i] = !m.modules[i]
			}
		}
	}
}

func (m *qrMatrix) penaltyScore() int {
	score := 0

	// Rule N1: runs of 5+ same-colored modules in rows and columns.
	for y := 0; y < m.size; y++ {
		runColor := m.get(0, y)
		runLen := 1
		for x := 1; x < m.size; x++ {
			c := m.get(x, y)
			if c == runColor {
				runLen++
				if runLen == 5 {
					score += 3
				} else if runLen > 5 {
					score++
				}
			} else {
				runColor = c
				runLen = 1
			}
		}
	}
	for x := 0; x < m.size; x++ {
		runColor := m.get(x, 0)
		runLen := 1
		for y := 1; y < m.size; y++ {
			c := m.get(x, y)
			if c == runColor {
				runLen++
				if runLen == 5 {
					score += 3
				} else if runLen > 5 {
					score++
				}
			} else {
				runColor = c
				runLen = 1
			}
		}
	}

	// Rule N2: 2x2 blocks of same-colored modules.
	for y := 0; y < m.size-1; y++ {
		for x := 0; x < m.size-1; x++ {
			c := m.get(x, y)
			if c == m.get(x+1, y) && c == m.get(x, y+1) && c == m.get(x+1, y+1) {
				score += 3
			}
		}
	}

	// Rule N3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side.
	for y := 0; y < m.size; y++ {
		for x := 0; x <= m.size-11; x++ {
			if m.matchFinderLikeRow(x, y) {
				score += 40
			}
		}
	}
	for x := 0; x < m.size; x++ {
		for y := 0; y <= m.size-11; y++ {
			if m.matchFinderLikeCol(x, y) {
				score += 40
			}
		}
	}

	// Rule N4: balance of dark and light modules.
	dark := 0
	for _, v := range m.modules {
		if v {
			dark++
		}
	}
	total := m.size * m.size
	k := absInt(dark*20-total*10) / total
	score += k * 10
	return score
}

func (m *qrMatrix) matchFinderLikeRow(x, y int) bool {
	// 10111010000 or 00001011101
	a := m.get(x, y) && !m.get(x+1, y) && m.get(x+2, y) && m.get(x+3, y) && m.get(x+4, y) &&
		!m.get(x+5, y) && m.get(x+6, y) && !m.get(x+7, y) && !m.get(x+8, y) && !m.get(x+9, y) && !m.get(x+10, y)
	if a {
		return true
	}
	return !m.get(x, y) && !m.get(x+1, y) && !m.get(x+2, y) && !m.get(x+3, y) && m.get(x+4, y) &&
		!m.get(x+5, y) && m.get(x+6, y) && m.get(x+7, y) && m.get(x+8, y) && !m.get(x+9, y) && m.get(x+10, y)
}

func (m *qrMatrix) matchFinderLikeCol(x, y int) bool {
	a := m.get(x, y) && !m.get(x, y+1) && m.get(x, y+2) && m.get(x, y+3) && m.get(x, y+4) &&
		!m.get(x, y+5) && m.get(x, y+6) && !m.get(x, y+7) && !m.get(x, y+8) && !m.get(x, y+9) && !m.get(x, y+10)
	if a {
		return true
	}
	return !m.get(x, y) && !m.get(x, y+1) && !m.get(x, y+2) && !m.get(x, y+3) && m.get(x, y+4) &&
		!m.get(x, y+5) && m.get(x, y+6) && m.get(x, y+7) && m.get(x, y+8) && !m.get(x, y+9) && m.get(x, y+10)
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
