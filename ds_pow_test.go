package main

import (
	"context"
	"encoding/hex"
	"strconv"
	"testing"
)

func TestDeepSeekHashV1(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", "e594808bc5b7151ac160c6d39a02e0a8e261ed588578403099e3561dc40c26b3"},
		{"testsalt_1700000000_42", "d4a2ea58c89e40887c933484868380c6f803eaa8dc53a3b9df8e431b921a4f09"},
		{"testsalt_1700000000_100000", "abea2f35796b65486e9be1b36f7878c66cab021e96faa473fdf4decd31f9ba30"},
		{"abc123salt_1700000000_12345", "74b3b7452745b70e85eb32ee7f0a9ec0381d42dd5137b695da915e104fc390e1"},
	}
	for _, tc := range cases {
		got := dsDeepSeekHashV1([]byte(tc.in))
		if hex.EncodeToString(got[:]) != tc.want {
			t.Fatalf("hash(%q) = %s, want %s", tc.in, hex.EncodeToString(got[:]), tc.want)
		}
	}
}

func TestSolveDeepSeekPow(t *testing.T) {
	cases := []struct {
		salt   string
		expire int64
		answer int64
		diff   int64
	}{
		{"testsalt", 1700000000, 42, 1000},
		{"testsalt", 1700000000, 500, 2000},
		{"abc123salt", 1700000000, 12345, 20000},
	}
	for _, tc := range cases {
		h := dsDeepSeekHashV1([]byte(tc.salt + "_" + strconv.FormatInt(tc.expire, 10) + "_" + strconv.FormatInt(tc.answer, 10)))
		got, err := dsSolvePow(context.Background(), hex.EncodeToString(h[:]), tc.salt, tc.expire, tc.diff)
		if err != nil || got != tc.answer {
			t.Fatalf("salt=%q answer=%d: got=%d err=%v", tc.salt, tc.answer, got, err)
		}
	}
}

func BenchmarkSolveDeepSeekPow144k(b *testing.B) {
	const salt = "abc123salt"
	const expire = int64(1700000000)
	const answer = int64(100000)
	h := dsDeepSeekHashV1([]byte(salt + "_1700000000_100000"))
	challenge := hex.EncodeToString(h[:])
	for i := 0; i < b.N; i++ {
		_, _ = dsSolvePow(context.Background(), challenge, salt, expire, 144000)
	}
}
