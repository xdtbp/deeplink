package main

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/bits"
	"runtime"
	"strconv"
	"time"
)

var dsKeccakRC = [24]uint64{
	0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
	0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
	0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
	0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
	0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
	0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
}

var dsKeccakRot = [25]uint{
	0, 1, 62, 28, 27,
	36, 44, 6, 55, 20,
	3, 10, 43, 25, 39,
	41, 45, 15, 21, 8,
	18, 2, 61, 56, 14,
}

// DeepSeekHashV1 是跳过 round 0 的 Keccak-f[1600]（SHA3-256 的其他参数不变）。
func dsKeccakP23(s *[25]uint64) {
	var c [5]uint64
	var b [25]uint64
	for round := 1; round < 24; round++ {
		for x := 0; x < 5; x++ {
			c[x] = s[x] ^ s[x+5] ^ s[x+10] ^ s[x+15] ^ s[x+20]
		}
		for x := 0; x < 5; x++ {
			d := c[(x+4)%5] ^ bits.RotateLeft64(c[(x+1)%5], 1)
			for y := 0; y < 25; y += 5 {
				s[x+y] ^= d
			}
		}
		for x := 0; x < 5; x++ {
			for y := 0; y < 5; y++ {
				idx := x + 5*y
				b[y+5*((2*x+3*y)%5)] = bits.RotateLeft64(s[idx], int(dsKeccakRot[idx]))
			}
		}
		for y := 0; y < 5; y++ {
			for x := 0; x < 5; x++ {
				i := x + 5*y
				s[i] = b[i] ^ ((^b[(x+1)%5+5*y]) & b[(x+2)%5+5*y])
			}
		}
		s[0] ^= dsKeccakRC[round]
	}
}

func dsDeepSeekHashV1(data []byte) [32]byte {
	const rate = 136
	var s [25]uint64
	for len(data) >= rate {
		for i := 0; i < rate/8; i++ {
			s[i] ^= binary.LittleEndian.Uint64(data[i*8:])
		}
		dsKeccakP23(&s)
		data = data[rate:]
	}
	var block [rate]byte
	copy(block[:], data)
	block[len(data)] ^= 0x06
	block[rate-1] ^= 0x80
	for i := 0; i < rate/8; i++ {
		s[i] ^= binary.LittleEndian.Uint64(block[i*8:])
	}
	dsKeccakP23(&s)
	var out [32]byte
	for i := 0; i < 4; i++ {
		binary.LittleEndian.PutUint64(out[i*8:], s[i])
	}
	return out
}

func dsSolvePow(ctx context.Context, challengeHex, salt string, expireAt, difficulty int64) (int64, error) {
	if len(challengeHex) != 64 {
		return 0, errors.New("pow: invalid challenge")
	}
	target, err := hex.DecodeString(challengeHex)
	if err != nil {
		return 0, errors.New("pow: invalid challenge")
	}
	var ta [32]byte
	copy(ta[:], target)
	t0 := binary.LittleEndian.Uint64(ta[0:])
	t1 := binary.LittleEndian.Uint64(ta[8:])
	t2 := binary.LittleEndian.Uint64(ta[16:])
	t3 := binary.LittleEndian.Uint64(ta[24:])

	if difficulty <= 0 {
		difficulty = 144000
	}
	prefix := []byte(salt + "_" + strconv.FormatInt(expireAt, 10) + "_")
	workers := 1
	if len(prefix) < 120 && difficulty >= 50000 {
		workers = runtime.NumCPU()
		if workers > 8 {
			workers = 8
		}
		if workers < 1 {
			workers = 1
		}
	}
	if workers == 1 {
		n, ok, err := dsSolvePowRange(ctx, prefix, t0, t1, t2, t3, 0, difficulty)
		if err != nil {
			return 0, err
		}
		if ok {
			return n, nil
		}
		return 0, errors.New("pow: no solution")
	}
	workCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	type result struct {
		n  int64
		ok bool
	}
	results := make(chan result, workers)
	for i := 0; i < workers; i++ {
		start := difficulty * int64(i) / int64(workers)
		end := difficulty * int64(i+1) / int64(workers)
		go func(start, end int64) {
			n, ok, err := dsSolvePowRange(workCtx, prefix, t0, t1, t2, t3, start, end)
			if err != nil {
				results <- result{}
				return
			}
			results <- result{n: n, ok: ok}
		}(start, end)
	}
	for i := 0; i < workers; i++ {
		r := <-results
		if r.ok {
			cancel()
			return r.n, nil
		}
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return 0, errors.New("pow: no solution")
}

func dsSolvePowRange(ctx context.Context, prefix []byte, t0, t1, t2, t3 uint64, start, end int64) (int64, bool, error) {
	if len(prefix) >= 120 {
		prefixStr := string(prefix)
		for n := start; n < end; n++ {
			if (n-start)&0x3ff == 0 {
				if err := ctx.Err(); err != nil {
					return 0, false, err
				}
			}
			h := dsDeepSeekHashV1([]byte(prefixStr + strconv.FormatInt(n, 10)))
			if binary.LittleEndian.Uint64(h[0:]) == t0 &&
				binary.LittleEndian.Uint64(h[8:]) == t1 &&
				binary.LittleEndian.Uint64(h[16:]) == t2 &&
				binary.LittleEndian.Uint64(h[24:]) == t3 {
				return n, true, nil
			}
		}
		return 0, false, nil
	}

	var base [136]byte
	copy(base[:], prefix)
	baseLen := len(prefix)
	var numBuf [20]byte
	for n := start; n < end; n++ {
		if (n-start)&0x3ff == 0 {
			if err := ctx.Err(); err != nil {
				return 0, false, err
			}
		}
		v := uint64(n)
		pos := 20
		if v == 0 {
			pos--
			numBuf[pos] = '0'
		} else {
			for v > 0 {
				pos--
				numBuf[pos] = byte('0' + v%10)
				v /= 10
			}
		}
		numLen := 20 - pos
		var block [136]byte
		copy(block[:baseLen], base[:baseLen])
		copy(block[baseLen:], numBuf[pos:])
		totalLen := baseLen + numLen
		block[totalLen] ^= 0x06
		block[135] ^= 0x80
		var s [25]uint64
		for i := 0; i < 17; i++ {
			s[i] = binary.LittleEndian.Uint64(block[i*8:])
		}
		dsKeccakP23(&s)
		if s[0] == t0 && s[1] == t1 && s[2] == t2 && s[3] == t3 {
			return n, true, nil
		}
	}
	return 0, false, nil
}

type dsPowChallenge struct {
	Algorithm  string
	Challenge  string
	Salt       string
	ExpireAt   int64
	Difficulty int64
	Signature  string
	TargetPath string
}

func dsPowExpireTime(expireAt int64) (time.Time, bool) {
	if expireAt > 1e12 {
		return time.UnixMilli(expireAt), true
	}
	if expireAt > 1_000_000_000 {
		return time.Unix(expireAt, 0), true
	}
	return time.Time{}, false
}

func dsFetchPowChallenge(ctx context.Context, token, targetPath string) (dsPowChallenge, error) {
	raw, err := dsRequestJSONCtx(ctx, dsChatBase+"/api/v0/chat/create_pow_challenge", "POST", dsClientHeaders(token), map[string]any{"target_path": targetPath})
	if err != nil {
		return dsPowChallenge{}, err
	}
	data := asMap(raw["data"])
	biz := asMap(data["biz_data"])
	ch := asMap(biz["challenge"])
	if ch == nil {
		msg := textVal(data["biz_msg"])
		if msg == "" {
			msg = textVal(raw["msg"])
		}
		if msg == "" {
			msg = appText("获取 PoW 挑战失败", "Failed to get PoW challenge")
		}
		return dsPowChallenge{}, errors.New(msg)
	}
	algorithm := textVal(ch["algorithm"])
	if algorithm != "DeepSeekHashV1" {
		return dsPowChallenge{}, errors.New(appText("不支持的 PoW 算法", "Unsupported PoW algorithm"))
	}
	c := dsPowChallenge{
		Algorithm:  algorithm,
		Challenge:  textVal(ch["challenge"]),
		Salt:       textVal(ch["salt"]),
		ExpireAt:   dsInt(ch["expire_at"], 0),
		Difficulty: dsInt(ch["difficulty"], 144000),
		Signature:  textVal(ch["signature"]),
		TargetPath: textVal(ch["target_path"]),
	}
	if c.TargetPath == "" {
		c.TargetPath = targetPath
	}
	return c, nil
}

func dsCreatePowHeaderEx(ctx context.Context, token, targetPath string) (string, time.Time, error) {
	for attempt := 0; attempt < 2; attempt++ {
		c, err := dsFetchPowChallenge(ctx, token, targetPath)
		if err != nil {
			return "", time.Time{}, err
		}
		expires, known := dsPowExpireTime(c.ExpireAt)
		if known && !expires.After(time.Now().Add(1500*time.Millisecond)) && attempt == 0 {
			continue
		}
		answer, err := dsSolvePow(ctx, c.Challenge, c.Salt, c.ExpireAt, c.Difficulty)
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return "", time.Time{}, err
			}
			return "", time.Time{}, errors.New(appText("PoW 求解失败", "PoW solve failed"))
		}
		if known && !expires.After(time.Now().Add(500*time.Millisecond)) && attempt == 0 {
			continue
		}
		payload := map[string]any{
			"algorithm":   c.Algorithm,
			"challenge":   c.Challenge,
			"salt":        c.Salt,
			"answer":      answer,
			"signature":   c.Signature,
			"target_path": c.TargetPath,
		}
		rawPayload, err := json.Marshal(payload)
		if err != nil {
			return "", time.Time{}, err
		}
		return base64.StdEncoding.EncodeToString(rawPayload), expires, nil
	}
	return "", time.Time{}, errors.New(appText("获取 PoW 挑战失败", "Failed to get PoW challenge"))
}

func dsCreatePowHeader(ctx context.Context, token, targetPath string) (string, error) {
	header, _, err := dsCreatePowHeaderEx(ctx, token, targetPath)
	return header, err
}

func dsNumericAny(value any) any {
	switch v := value.(type) {
	case nil:
		return nil
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n
		}
		return v.String()
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	case string:
		return dsNumericID(v)
	default:
		return fmt.Sprint(v)
	}
}
