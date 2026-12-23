package main

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

var bridgeHTTP = &http.Client{Timeout: 20 * time.Second}

func httpJSON(method, target string, headers map[string]string, body []byte) (map[string]any, error) {
	var reader io.Reader
	if body != nil {
		reader = strings.NewReader(string(body))
	}
	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		return nil, err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := bridgeHTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		text := truncateRunes(strings.TrimSpace(string(raw)), 120)
		return nil, fmt.Errorf("HTTP %d %s", resp.StatusCode, text)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func asMap(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return nil
}

func asList(v any) []any {
	if a, ok := v.([]any); ok {
		return a
	}
	return nil
}

func textVal(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case float64:
		if x == math.Trunc(x) {
			return strconv.FormatInt(int64(x), 10)
		}
		return strconv.FormatFloat(x, 'f', -1, 64)
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

func amountText(currency, value string) string {
	if currency == "" {
		currency = "CNY"
	}
	if currency == "CNY" {
		return "¥" + value
	}
	return value + " " + currency
}

func moneyText(value string) string {
	f, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil {
		return value
	}
	return strconv.FormatFloat(f, 'f', 2, 64)
}

func appendWalletFields(list []any, label string, fields *[]map[string]any, parts *[]string) {
	for _, raw := range list {
		wallet := asMap(raw)
		if wallet == nil {
			continue
		}
		currency := textVal(wallet["currency"])
		if currency == "" {
			currency = "CNY"
		}
		balance := moneyText(textVal(wallet["balance"]))
		*fields = append(*fields, map[string]any{
			"label": label + appText("（", " (") + currency + appText("）", ")"),
			"value": balance,
			"unit":  appText("元", "CNY"),
		})
		*parts = append(*parts, amountText(currency, balance))
	}
}

func apiBalance(account map[string]any) map[string]any {
	base := strings.TrimRight(str(account["baseUrl"]), "/")
	if base == "" {
		base = "https://api.deepseek.com"
	}
	key := str(account["key"])
	jsonObj, err := httpJSON("GET", base+"/user/balance", map[string]string{
		"Authorization": "Bearer " + key,
	}, nil)
	if err != nil {
		return map[string]any{"ok": false, "error": err.Error()}
	}
	infos := asList(jsonObj["balance_infos"])
	if infos == nil {
		infos = asList(asMap(jsonObj["data"])["balance_infos"])
	}
	fields := []map[string]any{}
	parts := []string{}
	for _, raw := range infos {
		info := asMap(raw)
		if info == nil {
			continue
		}
		currency := textVal(info["currency"])
		if currency == "" {
			currency = "CNY"
		}
		total := textVal(info["total_balance"])
		if total == "" {
			total = textVal(info["total"])
		}
		if total == "" {
			total = "0"
		}
		granted := textVal(info["granted_balance"])
		if granted == "" {
			granted = "0"
		}
		topped := textVal(info["topped_up_balance"])
		if topped == "" {
			topped = "0"
		}
		fields = append(fields,
			map[string]any{"label": appText(currency+" 可用余额", currency+" available balance"), "value": total, "unit": appText("元", "CNY")},
			map[string]any{"label": appText(currency+" 充值 / 赠送", currency+" topped up / granted"), "value": topped + " / " + granted, "unit": appText("元", "CNY")},
		)
		parts = append(parts, amountText(currency, total))
	}
	summary := strings.Join(parts, " · ")
	if summary == "" {
		summary = appText("余额未知", "Balance unavailable")
	}
	return map[string]any{"ok": true, "summary": summary, "fields": fields}
}

func platformJSON(path, token string) (map[string]any, error) {
	const admin = "https://platform.deepseek.com"
	data, err := httpJSON("GET", admin+path, map[string]string{
		"Accept":                   "application/json",
		"Content-Type":             "application/json",
		"Cache-Control":            "no-cache",
		"Pragma":                   "no-cache",
		"User-Agent":               "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
		"x-client-bundle-id":       "",
		"x-client-platform":        "web",
		"x-client-version":         "1.1.1",
		"x-client-locale":          appLocaleServerTag(),
		"x-client-timezone-offset": "-480",
		"Origin":                   admin,
		"Referer":                  admin + "/",
		"x-dsh-auth-token":         token,
	}, nil)
	if err != nil {
		return nil, err
	}
	if code := int(numVal(data["code"])); code != 0 {
		msg := textVal(data["msg"])
		if msg == "" {
			msg = appText(fmt.Sprintf("平台错误 %d", code), fmt.Sprintf("Platform error %d", code))
		}
		return nil, fmt.Errorf("%s", msg)
	}
	body := asMap(data["data"])
	if body == nil {
		body = map[string]any{}
	}
	if code := int(numVal(body["biz_code"])); code != 0 {
		msg := textVal(body["biz_msg"])
		if msg == "" {
			msg = appText(fmt.Sprintf("业务错误 %d", code), fmt.Sprintf("Business error %d", code))
		}
		return nil, fmt.Errorf("%s", msg)
	}
	biz := asMap(body["biz_data"])
	if biz == nil {
		biz = map[string]any{}
	}
	return biz, nil
}

func numVal(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case string:
		f, _ := strconv.ParseFloat(x, 64)
		return f
	default:
		return 0
	}
}

func cachedDshBalance(account map[string]any) map[string]any {
	toList := func(v any) []any {
		switch x := v.(type) {
		case []any:
			return x
		case string:
			var list []any
			if json.Unmarshal([]byte(x), &list) == nil {
				return list
			}
		}
		return nil
	}
	cached := toList(account["cachedBalance"])
	if len(cached) == 0 {
		return nil
	}
	bonus := toList(account["cachedBonus"])
	fields := []map[string]any{}
	parts := []string{}
	appendWalletFields(cached, appText("账户余额", "Account balance"), &fields, &parts)
	appendWalletFields(bonus, appText("赠送余额", "Bonus balance"), &fields, &parts)
	summary := strings.Join(parts, " · ")
	if summary == "" {
		summary = appText("余额未知", "Balance unavailable")
	}
	return map[string]any{
		"ok": true, "summary": summary, "fields": fields,
		"note": appText("官方余额暂不可用，显示上次缓存", "Official balance is unavailable; showing cached data"), "cached": true,
	}
}

func walletsJSON(list []any) []any {
	out := []any{}
	for _, raw := range list {
		wallet := asMap(raw)
		if wallet == nil {
			continue
		}
		currency := textVal(wallet["currency"])
		if currency == "" {
			currency = "CNY"
		}
		balance := textVal(wallet["balance"])
		if balance == "" {
			balance = "0"
		}
		out = append(out, map[string]any{"currency": currency, "balance": balance})
	}
	return out
}

func dshBalance(account map[string]any) map[string]any {
	token := str(account["token"])
	if token == "" {
		return map[string]any{"ok": false, "error": appText("DSH 登录已失效", "DSH sign-in has expired")}
	}
	lastError := ""
	profile, err := platformJSON("/auth-api/v0/users/current", token)
	if err != nil {
		lastError = err.Error()
		profile = nil
	}
	summary, err := platformJSON("/api/v0/users/get_user_summary", token)
	if err != nil {
		lastError = err.Error()
		summary = nil
	}
	if summary == nil {
		if cached := cachedDshBalance(account); cached != nil {
			if lastError != "" {
				cached["note"] = appText("官方余额暂不可用，显示上次缓存：", "Official balance is unavailable; showing cached data: ") + lastError
			}
			return cached
		}
		if lastError == "" {
			lastError = appText("DSH 余额接口不可用", "DSH balance API is unavailable")
		}
		return map[string]any{"ok": false, "error": lastError}
	}
	idProfile := asMap(profile["id_profile"])
	name := textVal(idProfile["name"])
	avatar := textVal(idProfile["picture"])
	normal := asList(summary["normal_wallets"])
	bonus := asList(summary["bonus_wallets"])
	fields := []map[string]any{}
	parts := []string{}
	appendWalletFields(normal, appText("账户余额", "Account balance"), &fields, &parts)
	appendWalletFields(bonus, appText("赠送余额", "Bonus balance"), &fields, &parts)
	if len(fields) == 0 {
		if cached := cachedDshBalance(account); cached != nil {
			if lastError != "" {
				cached["note"] = appText("官方余额暂不可用，显示上次缓存：", "Official balance is unavailable; showing cached data: ") + lastError
			}
			return cached
		}
		return map[string]any{"ok": false, "error": appText("官方未返回余额数据", "Official balance data was not returned")}
	}
	accounts.updateCachedDshBalance(str(account["id"]), walletsJSON(normal), walletsJSON(bonus), name, avatar)
	summaryText := strings.Join(parts, " · ")
	if summaryText == "" {
		summaryText = appText("余额未知", "Balance unavailable")
	}
	return map[string]any{
		"ok": true, "name": name, "avatar": avatar, "summary": summaryText,
		"fields": fields, "fetchedAt": time.Now().UnixMilli(),
	}
}

func (s *accountStore) RefreshBalanceAsync(id string) {
	_ = id
	go func() {
		s.mu.Lock()
		list := s.load()
		account := findAccount(list, id)
		if account == nil {
			s.mu.Unlock()
			emitNativeCall("__dsLocalAccountBalance", map[string]any{"id": id, "ok": false, "error": appText("账号不存在", "Account not found")})
			return
		}
		copyAccount := map[string]any{}
		for k, v := range account {
			copyAccount[k] = v
		}
		s.mu.Unlock()
		var payload map[string]any
		switch str(copyAccount["type"]) {
		case accountTypeAPI:
			payload = apiBalance(copyAccount)
		case accountTypeDSH:
			s.mu.Lock()
			fresh := findAccount(s.load(), id)
			if fresh != nil {
				for k, v := range fresh {
					copyAccount[k] = v
				}
			}
			s.mu.Unlock()
			payload = dshBalance(copyAccount)
		default:
			payload = map[string]any{"ok": false, "error": appText("DS 网页账号暂不提供余额查询", "DS web accounts do not support balance checks")}
		}
		payload["id"] = id
		payload["fetchedAt"] = time.Now().UnixMilli()
		emitNativeCall("__dsLocalAccountBalance", payload)
	}()
}

func (s *accountStore) updateCachedDshBalance(id string, normal, bonus []any, name, avatar string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := s.load()
	account := findAccount(list, id)
	if account == nil {
		return
	}
	account["cachedBalance"] = normal
	account["cachedBonus"] = bonus
	if name != "" && str(account["name"]) == "" {
		account["name"] = name
	}
	if avatar != "" {
		account["avatar"] = avatar
	}
	if err := s.save(list); err != nil {
		nativeLogf("accounts", "save dsh balance cache failed: %v", err)
	}
}

func (s *accountStore) RefreshDsProfileAsync(accountID string, force bool) {
	go func() {
		token := s.TokenFor(accountID)
		if token == "" {
			return
		}
		jsonObj, err := httpJSON("GET", "https://chat.deepseek.com/api/v0/users/current", map[string]string{
			"authorization": "Bearer " + token,
		}, nil)
		if err != nil {
			emitNativeCall("__dsDsProfile", map[string]any{"ok": false, "id": accountID, "error": err.Error()})
			return
		}
		if code := int(numVal(jsonObj["code"])); code != 0 {
			msg := textVal(jsonObj["msg"])
			if msg == "" {
				msg = appText("获取账号资料失败", "Failed to load account profile")
			}
			emitNativeCall("__dsDsProfile", map[string]any{"ok": false, "id": accountID, "error": msg})
			return
		}
		data := asMap(jsonObj["data"])
		if data == nil {
			emitNativeCall("__dsDsProfile", map[string]any{"ok": false, "id": accountID, "error": appText("获取账号资料失败", "Failed to load account profile")})
			return
		}
		if bizCode := int(numVal(data["biz_code"])); bizCode != 0 {
			msg := textVal(data["biz_msg"])
			if msg == "" {
				msg = appText("获取账号资料失败", "Failed to load account profile")
			}
			emitNativeCall("__dsDsProfile", map[string]any{"ok": false, "id": accountID, "error": msg})
			return
		}
		biz := asMap(data["biz_data"])
		if biz == nil {
			emitNativeCall("__dsDsProfile", map[string]any{"ok": false, "id": accountID, "error": appText("获取账号资料失败", "Failed to load account profile")})
			return
		}
		profile := asMap(biz["id_profile"])
		if profile == nil {
			if list := asList(biz["id_profiles"]); len(list) > 0 {
				profile = asMap(list[0])
			}
		}
		name := strings.TrimSpace(textVal(profile["name"]))
		picture := strings.TrimSpace(textVal(profile["picture"]))
		uid := strings.TrimSpace(textVal(biz["id"]))
		s.mu.Lock()
		list := s.load()
		account := findAccount(list, accountID)
		var payload map[string]any
		if account != nil {
			changed := false
			if str(account["name"]) == "" && name != "" {
				account["name"] = name
				changed = true
			}
			if picture != "" && (force || str(account["avatar"]) == "") {
				account["avatar"] = picture
				changed = true
			}
			if str(account["uid"]) == "" && uid != "" {
				account["uid"] = uid
				changed = true
			}
			if changed {
				if err := s.save(list); err != nil {
					nativeLogf("accounts", "save ds profile failed: %v", err)
				}
			}
			accountCopy := map[string]any{}
			for k, v := range account {
				accountCopy[k] = v
			}
			payload = map[string]any{"ok": true, "account": accountCopy}
		}
		s.mu.Unlock()
		if payload != nil {
			emitNativeCall("__dsDsProfile", payload)
		}
	}()
}

func jsLiteral(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return "{}"
	}
	return string(raw)
}
