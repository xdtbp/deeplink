package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

type accountStore struct {
	mu     sync.Mutex
	loaded bool
	cached []map[string]any
}

var accounts = &accountStore{}

const (
	accountTypeAPI = "api"
	accountTypeDSH = "dsh"
	accountTypeDS  = "ds"
)

func newAccountID(kind string) string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	s := hex.EncodeToString(b[:])
	return kind + ":" + s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
}

func (s *accountStore) path() string {
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil || dir == "" {
		dir = filepath.Join(os.TempDir(), "deeplink-mygo")
	}
	_ = os.MkdirAll(dir, 0o755)
	return filepath.Join(dir, "accounts.json")
}

func atomicWriteFile(path string, raw []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	ok = true
	return nil
}

func backupCorruptFile(path string, raw []byte) {
	name := fmt.Sprintf("%s.corrupt-%d", path, time.Now().UnixMilli())
	_ = os.WriteFile(name, raw, 0o600)
}

func (s *accountStore) load() []map[string]any {
	if s.loaded {
		return s.cached
	}
	list := []map[string]any{}
	raw, err := os.ReadFile(s.path())
	if err == nil && len(raw) > 0 {
		if err := json.Unmarshal(raw, &list); err != nil {
			backupCorruptFile(s.path(), raw)
			list = []map[string]any{}
		}
	}
	s.cached = list
	s.loaded = true
	return list
}

func (s *accountStore) save(list []map[string]any) error {
	raw, err := json.Marshal(list)
	if err != nil {
		return err
	}
	if err := atomicWriteFile(s.path(), raw, 0o600); err != nil {
		// 写盘失败：丢弃已被就地改脏的内存态，下次读取回到磁盘版本
		s.cached = nil
		s.loaded = false
		return err
	}
	s.cached = list
	s.loaded = true
	return nil
}

func findAccount(list []map[string]any, id string) map[string]any {
	for _, item := range list {
		if str(item["id"]) == id {
			return item
		}
	}
	return nil
}

func str(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func accountJSON(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}

func defaultModels(kind string) []string {
	if kind == accountTypeDS {
		return []string{"ds-chat"}
	}
	return []string{"deepseek-flash"}
}

func baseAccount(kind, name string) map[string]any {
	defaultModel := "deepseek-flash"
	if kind == accountTypeDS {
		defaultModel = "ds-chat"
	}
	return map[string]any{
		"id":           newAccountID(kind),
		"type":         kind,
		"name":         name,
		"models":       defaultModels(kind),
		"defaultModel": defaultModel,
		"enabled":      true,
		"createdAt":    time.Now().UnixMilli(),
	}
}

func modelList(account map[string]any) []string {
	var out []string
	switch v := account["models"].(type) {
	case []any:
		for _, item := range v {
			if m := str(item); m != "" {
				out = append(out, m)
			}
		}
	case []string:
		out = append(out, v...)
	}
	return out
}

func setModelsOn(account map[string]any, models []string) {
	arr := make([]any, 0, len(models))
	for _, m := range models {
		arr = append(arr, m)
	}
	account["models"] = arr
}

func (s *accountStore) List() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return accountJSON(map[string]any{"ok": true, "accounts": s.load()})
}

func (s *accountStore) AddAPI(name, key, baseUrl string) string {
	key = strings.TrimSpace(key)
	if key == "" {
		return accountJSON(map[string]any{"ok": false, "error": appText("API Key 不能为空", "API Key cannot be empty")})
	}
	baseUrl = strings.TrimRight(strings.TrimSpace(baseUrl), "/")
	if baseUrl == "" {
		baseUrl = "https://api.deepseek.com"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	name = strings.TrimSpace(name)
	if name == "" {
		name = appText("官方 API", "Official API")
	}
	account := baseAccount(accountTypeAPI, name)
	account["key"] = key
	account["baseUrl"] = baseUrl
	list = append(list, account)
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) AddDsh(name, token, avatar, email string) string {
	if strings.TrimSpace(token) == "" {
		return accountJSON(map[string]any{"ok": false, "error": appText("DSH 令牌为空", "DSH token is empty")})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	for _, item := range list {
		if str(item["type"]) == accountTypeDSH && str(item["token"]) == token {
			return accountJSON(map[string]any{"ok": true, "account": item})
		}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = appText("DSH 账号", "DSH Account")
	}
	account := baseAccount(accountTypeDSH, name)
	account["token"] = token
	account["avatar"] = avatar
	account["email"] = email
	list = append(list, account)
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) AddDs(name, token, avatar, uid string) string {
	if strings.TrimSpace(token) == "" {
		return accountJSON(map[string]any{"ok": false, "error": appText("DS 网页令牌为空", "DS web token is empty")})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	for _, item := range list {
		if str(item["type"]) != accountTypeDS {
			continue
		}
		same := (uid != "" && str(item["uid"]) == uid) || str(item["token"]) == token
		if same {
			item["token"] = token
			if uid != "" {
				item["uid"] = uid
			}
			if str(item["name"]) == "" && strings.TrimSpace(name) != "" {
				item["name"] = strings.TrimSpace(name)
			}
			if str(item["avatar"]) == "" && avatar != "" {
				item["avatar"] = avatar
			}
			if err := s.save(list); err != nil {
				return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
			}
			return accountJSON(map[string]any{"ok": true, "account": item})
		}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = appText("DS 网页账号", "DS Web Account")
	}
	account := baseAccount(accountTypeDS, name)
	account["token"] = token
	account["avatar"] = avatar
	account["uid"] = uid
	list = append(list, account)
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) AddDsImported(name, token, avatar, uid string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return accountJSON(map[string]any{"ok": false, "error": appText("DS 网页令牌为空", "DS web token is empty")})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	for _, item := range list {
		if str(item["type"]) == accountTypeDS && str(item["token"]) == token {
			if uid != "" && str(item["uid"]) == "" {
				item["uid"] = uid
			}
			if strings.TrimSpace(name) != "" && str(item["name"]) == "" {
				item["name"] = strings.TrimSpace(name)
			}
			if avatar != "" && str(item["avatar"]) == "" {
				item["avatar"] = avatar
			}
			if err := s.save(list); err != nil {
				return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
			}
			return accountJSON(map[string]any{"ok": true, "account": item})
		}
	}
	name = strings.TrimSpace(name)
	if name == "" {
		name = appText("DS 网页账号", "DS Web Account")
	}
	account := baseAccount(accountTypeDS, name)
	account["token"] = token
	account["avatar"] = avatar
	account["uid"] = uid
	list = append(list, account)
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) UpdateDsToken(id, token, name, avatar, uid string) string {
	if strings.TrimSpace(token) == "" {
		return accountJSON(map[string]any{"ok": false, "error": appText("DS 网页令牌为空", "DS web token is empty")})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("账号不存在", "Account not found")})
	}
	if str(account["type"]) != accountTypeDS {
		return accountJSON(map[string]any{"ok": false, "error": appText("不是 DS 网页账号", "Not a DS web account")})
	}
	account["token"] = token
	if strings.TrimSpace(uid) != "" {
		account["uid"] = strings.TrimSpace(uid)
	}
	if str(account["name"]) == "" && strings.TrimSpace(name) != "" {
		account["name"] = strings.TrimSpace(name)
	}
	if str(account["avatar"]) == "" && avatar != "" {
		account["avatar"] = avatar
	}
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) MigrateLegacyApi(key string) string {
	if strings.TrimSpace(key) == "" {
		return accountJSON(map[string]any{"ok": true, "migrated": false})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	for _, item := range list {
		if str(item["type"]) == accountTypeAPI {
			return accountJSON(map[string]any{"ok": true, "migrated": false})
		}
	}
	account := baseAccount(accountTypeAPI, appText("官方 API", "Official API"))
	account["key"] = strings.TrimSpace(key)
	account["baseUrl"] = "https://api.deepseek.com"
	list = append(list, account)
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "migrated": true, "account": account})
}

func (s *accountStore) Rename(id, name string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("账号不存在", "Account not found")})
	}
	if trimmed := strings.TrimSpace(name); trimmed != "" {
		account["name"] = trimmed
	}
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) Remove(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	next := make([]map[string]any, 0, len(list))
	for _, item := range list {
		if str(item["id"]) != id {
			next = append(next, item)
		}
	}
	if err := s.save(next); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true})
}

func (s *accountStore) SetModels(id, modelsJSONStr string) string {
	var rawModels []any
	if err := json.Unmarshal([]byte(modelsJSONStr), &rawModels); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("模型列表无效", "Invalid model list")})
	}
	models := make([]string, 0, len(rawModels))
	for _, m := range rawModels {
		if v := str(m); v != "" {
			models = append(models, v)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("账号不存在", "Account not found")})
	}
	if str(account["type"]) == accountTypeDS && len(models) == 0 {
		return accountJSON(map[string]any{"ok": false, "error": appText("DS 账号模型必须启用", "DS account must have a model enabled")})
	}
	setModelsOn(account, models)
	if len(models) == 0 {
		account["defaultModel"] = ""
	} else {
		current := str(account["defaultModel"])
		matched := false
		for _, m := range models {
			if m == current {
				matched = true
				break
			}
		}
		if !matched {
			account["defaultModel"] = models[0]
		}
	}
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) SetEnabled(id string, enabled bool) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("账号不存在", "Account not found")})
	}
	account["enabled"] = enabled
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) SetDefaultModel(id, model string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("账号不存在", "Account not found")})
	}
	allowed := false
	for _, m := range modelList(account) {
		if m == model {
			allowed = true
			break
		}
	}
	if !allowed {
		return accountJSON(map[string]any{"ok": false, "error": appText("该模型未启用", "This model is not enabled")})
	}
	account["defaultModel"] = model
	if err := s.save(list); err != nil {
		return accountJSON(map[string]any{"ok": false, "error": appText("保存账号失败", "Failed to save accounts")})
	}
	return accountJSON(map[string]any{"ok": true, "account": account})
}

func (s *accountStore) TokenFor(id string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	account := findAccount(s.load(), id)
	return str(account["token"])
}
