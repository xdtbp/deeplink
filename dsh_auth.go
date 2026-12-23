package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

type dshAuthState struct {
	Token   string `json:"token,omitempty"`
	Name    string `json:"name,omitempty"`
	Avatar  string `json:"avatar,omitempty"`
	Email   string `json:"email,omitempty"`
	Balance []any  `json:"balance,omitempty"`
	Bonus   []any  `json:"bonus,omitempty"`
	Device  string `json:"device,omitempty"`
}

type dshAuthStore struct {
	mu      sync.Mutex
	seq     int
	cancel  chan struct{}
	pending bool
}

var dshAuth = &dshAuthStore{}

const dshPlatform = "https://platform.deepseek.com"
const dshClientVersion = "1.1.1"
const dshUserAgent = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"

func dshSuccessHTML() string {
	if appIsEnglish() {
		return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Signed in</title><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font:16px/1.6 -apple-system,sans-serif;background:#f7f7f7;color:#1a1a1a"><div style="text-align:center"><div style="font-size:44px">&#10003;</div><p>Signed in. Please return to DeepLink</p><p style="color:#8a8a8a;font-size:14px">You can close this page</p></div></body></html>`
	}
	return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录成功</title><body style="margin:0;display:flex;align-items:center;justify-content:center;height:100vh;font:16px/1.6 -apple-system,sans-serif;background:#f7f7f7;color:#1a1a1a"><div style="text-align:center"><div style="font-size:44px">&#10003;</div><p>登录成功，请返回 DeepLink</p><p style="color:#8a8a8a;font-size:14px">可以关闭此页面</p></div></body></html>`
}

func (s *dshAuthStore) path() string {
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil || dir == "" {
		dir = filepath.Join(os.TempDir(), "deeplink-mygo")
	}
	_ = os.MkdirAll(dir, 0o755)
	return filepath.Join(dir, "dsh_auth.json")
}

func (s *dshAuthStore) load() dshAuthState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadLocked()
}

func (s *dshAuthStore) loadLocked() dshAuthState {
	var st dshAuthState
	raw, err := os.ReadFile(s.path())
	if err == nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, &st); err != nil {
			backupCorruptFile(s.path(), raw)
			return dshAuthState{}
		}
	}
	return st
}

func (s *dshAuthStore) save(st dshAuthState) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveLocked(st)
}

func (s *dshAuthStore) saveLocked(st dshAuthState) error {
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return atomicWriteFile(s.path(), raw, 0o600)
}

func (s *dshAuthStore) Cached() string {
	st := s.load()
	if st.Token == "" {
		return `{"status":"signed-out"}`
	}
	return jsLiteral(map[string]any{
		"status": "signed-in", "name": st.Name, "avatar": st.Avatar,
		"email": st.Email, "balance": st.Balance, "bonus": st.Bonus,
	})
}

func (s *dshAuthStore) Token() string {
	return s.load().Token
}

func (s *dshAuthStore) SignOut() {
	s.cancelRunning()
	if err := s.save(dshAuthState{}); err != nil {
		nativeLogf("auth", "clear dsh auth failed: %v", err)
	}
	emitAuth(map[string]any{"status": "signed-out"})
}

func (s *dshAuthStore) cancelRunning() {
	s.mu.Lock()
	if s.cancel != nil {
		close(s.cancel)
		s.cancel = nil
	}
	s.seq++
	s.pending = false
	s.mu.Unlock()
}

func emitAuth(payload map[string]any) {
	emitNativeCall("__dshAuth", payload)
}

func emitDshLogin(payload map[string]any) {
	emitNativeCall("__dsDshLogin", payload)
}

func dshErrorPayload(stage string, err error) map[string]any {
	raw := ""
	if err != nil {
		raw = err.Error()
	}
	lower := strings.ToLower(raw)
	message := appText("登录失败，请重试", "Sign-in failed. Please try again")
	switch {
	case err == nil && strings.Contains(stage, "timeout"):
		message = appText("登录已超时，请重试", "Sign-in timed out. Please try again")
	case err == nil:
		message = appText("已取消登录", "Sign-in cancelled")
	case strings.Contains(lower, "resolve host") || strings.Contains(lower, "connect"):
		message = appText("网络不可用，请检查网络后重试", "Network unavailable. Check your connection and try again")
	case strings.Contains(lower, "timeout"):
		message = appText("请求超时，请重试", "Request timed out. Please try again")
	}
	if len(raw) > 200 {
		raw = truncateRunes(raw, 200)
	}
	return map[string]any{"status": "error", "stage": stage, "message": message, "detail": raw}
}

func randomURLToken(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

func (s *dshAuthStore) deviceID(st dshAuthState) string {
	if st.Device != "" {
		return st.Device
	}
	id := newAccountID("device")
	id = strings.TrimPrefix(id, "device:")
	st.Device = id
	if err := s.save(st); err != nil {
		nativeLogf("auth", "save device id failed: %v", err)
	}
	return id
}

type dshNetworkError struct{ err error }

func (e *dshNetworkError) Error() string { return e.err.Error() }

func dshRequest(method, target string, body map[string]any, token string) (map[string]any, error) {
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		data, err := dshRequestOnce(method, target, body, token)
		if err == nil {
			return data, nil
		}
		if _, ok := err.(*dshNetworkError); !ok {
			return nil, err
		}
		lastErr = err
		if attempt < 4 {
			time.Sleep(time.Duration(600*(attempt+1)*(attempt+1)) * time.Millisecond)
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("network")
	}
	return nil, lastErr
}

func dshRequestOnce(method, target string, body map[string]any, token string) (map[string]any, error) {
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = strings.NewReader(string(raw))
	}
	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		return nil, &dshNetworkError{err}
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", dshUserAgent)
	req.Header.Set("x-client-bundle-id", "")
	req.Header.Set("x-client-platform", "web")
	req.Header.Set("x-client-version", dshClientVersion)
	req.Header.Set("x-client-locale", appLocaleServerTag())
	_, offset := time.Now().Zone()
	req.Header.Set("x-client-timezone-offset", fmt.Sprintf("%d", offset))
	req.Header.Set("Origin", dshPlatform)
	req.Header.Set("Referer", dshPlatform+"/")
	if token != "" {
		req.Header.Set("x-dsh-auth-token", token)
	}
	resp, err := bridgeHTTP.Do(req)
	if err != nil {
		return nil, &dshNetworkError{err}
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, &dshNetworkError{err}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text := string(raw)
		if len(text) > 160 {
			text = truncateRunes(text, 160)
		}
		return nil, fmt.Errorf("HTTP %d %s", resp.StatusCode, text)
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, err
	}
	if int(numVal(payload["code"])) != 0 {
		return nil, fmt.Errorf("platform code %d", int(numVal(payload["code"])))
	}
	data := asMap(payload["data"])
	if data == nil {
		data = map[string]any{}
	}
	if int(numVal(data["biz_code"])) != 0 {
		return nil, fmt.Errorf("biz code %d", int(numVal(data["biz_code"])))
	}
	biz := asMap(data["biz_data"])
	if biz == nil {
		biz = map[string]any{}
	}
	return biz, nil
}

type dshAccountData struct {
	name       string
	avatar     string
	email      string
	balance    []any
	bonus      []any
	hasProfile bool
	hasSummary bool
}

func (s *dshAuthStore) fetchAccount(token string, exchangeUser map[string]any) dshAccountData {
	profile, err := dshRequest("GET", dshPlatform+"/auth-api/v0/users/current", nil, token)
	hasProfile := err == nil && len(profile) > 0
	if !hasProfile {
		profile = exchangeUser
		hasProfile = len(exchangeUser) > 0
	}
	summary, err := dshRequest("GET", dshPlatform+"/api/v0/users/get_user_summary", nil, token)
	hasSummary := false
	if err == nil && summary != nil {
		_, hasNormal := summary["normal_wallets"]
		_, hasBonus := summary["bonus_wallets"]
		hasSummary = hasNormal || hasBonus
	}
	identity := asMap(profile["id_profile"])
	name := textVal(identity["name"])
	avatar := textVal(identity["picture"])
	email := textVal(profile["email"])
	if email == "" {
		email = textVal(profile["mobile"])
	}
	var balance, bonus []any
	if hasSummary {
		balance = walletsJSON(asList(summary["normal_wallets"]))
		bonus = walletsJSON(asList(summary["bonus_wallets"]))
	}
	return dshAccountData{
		name:       name,
		avatar:     avatar,
		email:      email,
		balance:    balance,
		bonus:      bonus,
		hasProfile: hasProfile,
		hasSummary: hasSummary,
	}
}

func mergeAccountData(cur dshAuthState, token string, data dshAccountData) dshAuthState {
	if cur.Token != token {
		cur = dshAuthState{Device: cur.Device}
	}
	cur.Token = token
	if data.hasProfile {
		if data.name != "" {
			cur.Name = data.name
		}
		if data.avatar != "" {
			cur.Avatar = data.avatar
		}
		if data.email != "" {
			cur.Email = data.email
		}
	}
	if data.hasSummary {
		cur.Balance = data.balance
		cur.Bonus = data.bonus
	}
	return cur
}

func accountPayload(st dshAuthState) map[string]any {
	return map[string]any{
		"status": "signed-in", "name": st.Name, "avatar": st.Avatar,
		"email": st.Email, "balance": st.Balance, "bonus": st.Bonus,
	}
}

func (s *dshAuthStore) loadAccount(token string, exchangeUser map[string]any) map[string]any {
	data := s.fetchAccount(token, exchangeUser)
	s.mu.Lock()
	cur := s.loadLocked()
	if cur.Token != token {
		s.mu.Unlock()
		if cur.Token == "" {
			return map[string]any{"status": "signed-out"}
		}
		return accountPayload(cur)
	}
	cur = mergeAccountData(cur, token, data)
	if err := s.saveLocked(cur); err != nil {
		nativeLogf("auth", "save dsh account cache failed: %v", err)
		s.mu.Unlock()
		return map[string]any{"status": "error", "message": appText("保存登录状态失败", "Failed to save sign-in state")}
	}
	s.mu.Unlock()
	return accountPayload(cur)
}

func (s *dshAuthStore) RefreshAsync() {
	go func() {
		st := s.load()
		if st.Token == "" {
			emitAuth(map[string]any{"status": "signed-out"})
			return
		}
		account := s.loadAccount(st.Token, nil)
		emitAuth(account)
	}()
}

func (s *dshAuthStore) SignInAsync(pendingAdd bool) {
	s.mu.Lock()
	if s.cancel != nil {
		close(s.cancel)
	}
	s.seq++
	attempt := s.seq
	cancel := make(chan struct{})
	s.cancel = cancel
	s.pending = pendingAdd
	s.mu.Unlock()

	emitAuth(map[string]any{"status": "authorizing"})
	go func() {
		fail := func(stage string, err error) {
			s.mu.Lock()
			if s.seq == attempt {
				s.pending = false
				s.cancel = nil
				emitAuth(dshErrorPayload(stage, err))
				if pendingAdd {
					emitDshLogin(map[string]any{"ok": false, "error": appText("登录失败，请重试", "Sign-in failed. Please try again")})
				}
			}
			s.mu.Unlock()
		}
		state := randomURLToken(32)
		verifier := randomURLToken(48)
		sum := sha256.Sum256([]byte(verifier))
		challenge := base64.RawURLEncoding.EncodeToString(sum[:])

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			fail("signin", err)
			return
		}
		defer ln.Close()
		port := ln.Addr().(*net.TCPAddr).Port
		redirectURI := fmt.Sprintf("http://127.0.0.1:%d/oauth/callback", port)

		initData, err := dshRequest("POST", dshPlatform+"/auth-api/v0/dsh/auth_init", map[string]any{
			"code_challenge":        challenge,
			"code_challenge_method": "S256",
			"state":                 state,
			"redirect_uri":          redirectURI,
			"locale":                appLocaleServerTag(),
			"login_source":          "web",
		}, "")
		if err != nil {
			fail("signin", err)
			return
		}
		authorizeURL := textVal(initData["authorize_url"])
		if authorizeURL == "" {
			fail("signin", fmt.Errorf("missing authorize_url"))
			return
		}
		s.mu.Lock()
		stale := s.seq != attempt
		s.mu.Unlock()
		if stale {
			return
		}
		emitAuth(map[string]any{"status": "authorizing"})
		if err := mygo.Shell.OpenExternal(authorizeURL); err != nil {
			fail("open browser", err)
			return
		}

		codeCh := make(chan string, 1)
		srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/oauth/callback" {
				http.NotFound(w, r)
				return
			}
			q := r.URL.Query()
			if q.Get("code") == "" || q.Get("state") != state {
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, "State mismatch")
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, dshSuccessHTML())
			select {
			case codeCh <- q.Get("code"):
			default:
			}
		})}
		go func() { _ = srv.Serve(ln) }()
		defer srv.Close()

		var code string
		select {
		case code = <-codeCh:
		case <-cancel:
			s.mu.Lock()
			if s.seq == attempt {
				s.pending = false
				s.cancel = nil
				emitAuth(dshErrorPayload("cancelled", nil))
				if pendingAdd {
					emitDshLogin(map[string]any{"ok": false, "error": appText("已取消登录", "Sign-in cancelled")})
				}
			}
			s.mu.Unlock()
			return
		case <-time.After(5 * time.Minute):
			s.mu.Lock()
			if s.seq == attempt {
				s.pending = false
				s.cancel = nil
				emitAuth(dshErrorPayload("login timeout", nil))
				if pendingAdd {
					emitDshLogin(map[string]any{"ok": false, "error": appText("登录超时", "Sign-in timed out")})
				}
			}
			s.mu.Unlock()
			return
		}

		s.mu.Lock()
		stale = s.seq != attempt
		s.mu.Unlock()
		if stale {
			return
		}
		st := s.load()
		deviceID := s.deviceID(st)
		exchanged, err := dshRequest("POST", dshPlatform+"/auth-api/v0/dsh/auth_exchange", map[string]any{
			"code":          code,
			"code_verifier": verifier,
			"redirect_uri":  redirectURI,
			"device_id":     deviceID,
			"device_model":  runtime.GOARCH,
			"os_version":    "Android",
		}, "")
		if err != nil {
			fail("signin", err)
			return
		}
		token := textVal(exchanged["token"])
		if token == "" {
			fail("signin", fmt.Errorf("missing token"))
			return
		}
		s.mu.Lock()
		stale = s.seq != attempt
		s.mu.Unlock()
		if stale {
			return
		}
		accountData := s.fetchAccount(token, asMap(exchanged["user"]))
		s.mu.Lock()
		if s.seq != attempt {
			s.mu.Unlock()
			return
		}
		cur := mergeAccountData(s.loadLocked(), token, accountData)
		if err := s.saveLocked(cur); err != nil {
			s.mu.Unlock()
			fail("save", err)
			return
		}
		shouldAdd := s.pending
		if shouldAdd {
			s.pending = false
		}
		s.mu.Unlock()
		account := accountPayload(cur)
		emitAuth(account)
		if shouldAdd {
			raw := accounts.AddDsh(textVal(account["name"]), token, textVal(account["avatar"]), textVal(account["email"]))
			var parsed map[string]any
			if json.Unmarshal([]byte(raw), &parsed) == nil {
				emitDshLogin(parsed)
			} else {
				emitDshLogin(map[string]any{"ok": false, "error": appText("账号保存失败", "Failed to save account")})
			}
		}
	}()
}

func (s *dshAuthStore) Cancel() {
	s.mu.Lock()
	if s.cancel != nil {
		close(s.cancel)
		s.cancel = nil
	}
	s.seq++
	s.pending = false
	s.mu.Unlock()
}
