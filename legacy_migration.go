package main

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// 旧 Android 原生壳把账号与登录态放在 SharedPreferences 中；升级到 MyGo 后
// 首次启动时一次性迁入 Go 侧存储，避免账号与 DSH 登录状态丢失。
func legacySharedPrefsDirs() []string {
	appRoot := filepath.Dir(filepath.Dir(userDataDir()))
	return []string{
		filepath.Join(appRoot, "shared_prefs"),
		filepath.Join("/data/data/com.dschat.app/shared_prefs"),
		filepath.Join("/data/user/0/com.dschat.app/shared_prefs"),
	}
}

func readLegacyPrefs(name string) (map[string]string, error) {
	for _, dir := range legacySharedPrefsDirs() {
		raw, err := os.ReadFile(filepath.Join(dir, name+".xml"))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		if len(raw) == 0 {
			continue
		}
		out, err := parseLegacyPrefsXML(raw)
		if err != nil {
			return nil, err
		}
		if len(out) > 0 {
			return out, nil
		}
	}
	return nil, nil
}

func parseLegacyPrefsXML(raw []byte) (map[string]string, error) {
	out := map[string]string{}
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var current string
	var kind string
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "string", "boolean", "int", "long", "float", "set":
				kind = t.Name.Local
				current = ""
				valueAttr := ""
				hasValue := false
				for _, attr := range t.Attr {
					switch attr.Name.Local {
					case "name":
						current = attr.Value
					case "value":
						valueAttr = attr.Value
						hasValue = true
					}
				}
				if hasValue && kind != "set" && current != "" {
					out[current] = valueAttr
				}
			}
		case xml.CharData:
			if current != "" && kind != "" && kind != "set" {
				out[current] += string(t)
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "string", "boolean", "int", "long", "float":
				current = ""
				kind = ""
			}
		}
	}
	return out, nil
}

func migrateLegacyNativeData() {
	marker := filepath.Join(userDataDir(), "legacy_native_migrated_v1")
	if _, err := os.Stat(marker); err == nil {
		return
	}
	migrated := false
	failed := false

	prefs, err := readLegacyPrefs("local_accounts")
	if err != nil {
		failed = true
		nativeLogf("migration", "legacy prefs local_accounts failed: %v", err)
	} else if prefs != nil {
		if raw := strings.TrimSpace(prefs["accounts"]); raw != "" {
			var legacy []map[string]any
			if err := json.Unmarshal([]byte(raw), &legacy); err != nil {
				failed = true
				nativeLogf("migration", "legacy accounts json failed: %v", err)
			} else if len(legacy) > 0 {
				accounts.mu.Lock()
				current := accounts.load()
				seen := map[string]bool{}
				for _, item := range current {
					if id := str(item["id"]); id != "" {
						seen[id] = true
					}
				}
				changed := false
				for _, item := range legacy {
					id := str(item["id"])
					if id == "" || seen[id] {
						continue
					}
					current = append(current, item)
					seen[id] = true
					changed = true
				}
				if changed {
					if err := accounts.save(current); err != nil {
						failed = true
						nativeLogf("migration", "save migrated accounts failed: %v", err)
					} else {
						migrated = true
					}
				}
				accounts.mu.Unlock()
			}
		}
	}

	prefs, err = readLegacyPrefs("dsh_account")
	if err != nil {
		failed = true
		nativeLogf("migration", "legacy prefs dsh_account failed: %v", err)
	} else if prefs != nil {
		token := strings.TrimSpace(prefs["token"])
		if token != "" {
			st := dshAuth.load()
			if strings.TrimSpace(st.Token) == "" {
				st.Token = token
				st.Name = prefs["name"]
				st.Avatar = prefs["avatar"]
				st.Email = prefs["email"]
				st.Device = prefs["device"]
				var balance, bonus []any
				_ = json.Unmarshal([]byte(prefs["balance"]), &balance)
				_ = json.Unmarshal([]byte(prefs["bonus"]), &bonus)
				st.Balance = balance
				st.Bonus = bonus
				if err := dshAuth.save(st); err != nil {
					failed = true
					nativeLogf("migration", "save migrated dsh auth failed: %v", err)
				} else {
					migrated = true
				}
			}
			// 旧壳还会把 DSH 登录态迁入本地账号列表；新版本如果缺少也补一条
			accounts.mu.Lock()
			list := accounts.load()
			hasDSH := false
			for _, item := range list {
				if str(item["type"]) == accountTypeDSH && str(item["token"]) == token {
					hasDSH = true
					break
				}
			}
			accounts.mu.Unlock()
			if !hasDSH {
				name := strings.TrimSpace(prefs["name"])
				if name == "" {
					name = appText("DSH 账号", "DSH Account")
				}
				raw := accounts.AddDsh(name, token, prefs["avatar"], prefs["email"])
				if !strings.Contains(raw, `"ok":true`) {
					failed = true
					nativeLogf("migration", "add migrated dsh account failed: %s", raw)
				} else {
					migrated = true
				}
			}
		}
	}

	prefs, err = readLegacyPrefs("ds_settings")
	if err != nil {
		failed = true
		nativeLogf("migration", "legacy prefs ds_settings failed: %v", err)
	} else if prefs != nil {
		runtimeBridge.mu.Lock()
		changed := false
		if locale := strings.TrimSpace(prefs["web_locale"]); locale != "" && runtimeBridge.locale == "" {
			runtimeBridge.locale = locale
			changed = true
		}
		if prefs["webview_debug"] == "true" && !runtimeBridge.webviewDebug {
			runtimeBridge.webviewDebug = true
			changed = true
		}
		if changed {
			if err := runtimeBridge.saveSettingsLocked(); err != nil {
				failed = true
				nativeLogf("migration", "save migrated settings failed: %v", err)
			} else {
				migrated = true
			}
		}
		runtimeBridge.mu.Unlock()
	}

	nativeLogf("migration", "legacy native prefs migrated=%t failed=%t", migrated, failed)
	if !failed {
		_ = os.WriteFile(marker, []byte(strconv.FormatInt(time.Now().UnixMilli(), 10)), 0o644)
	}
}

/** 旧 WebView 壳把本地 ASR 模型放在 files/asr，新版放在 userData/asr，启动时迁移过去 */
func migrateLegacyAsrModels() {
	oldRoot := filepath.Join(filepath.Dir(userDataDir()), "asr")
	info, err := os.Stat(oldRoot)
	if err != nil || !info.IsDir() {
		return
	}
	newRoot := filepath.Join(userDataDir(), "asr")
	if _, err := os.Stat(newRoot); os.IsNotExist(err) {
		_ = os.MkdirAll(filepath.Dir(newRoot), 0o755)
		if err := os.Rename(oldRoot, newRoot); err == nil {
			nativeLogf("migration", "legacy asr models moved to %s", newRoot)
			return
		}
	}
	if err := os.MkdirAll(newRoot, 0o755); err != nil {
		return
	}
	moved, copied, complete := mergeLegacyDir(oldRoot, newRoot)
	if complete {
		_ = os.RemoveAll(oldRoot)
	}
	nativeLogf("migration", "legacy asr models merged moved=%d copied=%d complete=%t", moved, copied, complete)
}

func mergeLegacyDir(src, dst string) (moved, copied int, complete bool) {
	entries, err := os.ReadDir(src)
	if err != nil {
		return 0, 0, false
	}
	complete = true
	for _, entry := range entries {
		from := filepath.Join(src, entry.Name())
		to := filepath.Join(dst, entry.Name())
		if _, err := os.Stat(to); os.IsNotExist(err) {
			if err := os.Rename(from, to); err == nil {
				moved++
				continue
			}
		}
		if entry.IsDir() {
			if err := os.MkdirAll(to, 0o755); err != nil {
				complete = false
				continue
			}
			m, c, ok := mergeLegacyDir(from, to)
			moved += m
			copied += c
			if !ok {
				complete = false
			}
			continue
		}
		if _, err := os.Stat(to); err == nil {
			continue
		}
		if err := copyFile(from, to); err != nil {
			_ = os.Remove(to)
			complete = false
		} else {
			copied++
		}
	}
	return moved, copied, complete
}
