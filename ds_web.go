package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const dsChatBase = "https://chat.deepseek.com"
const dsClientUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 deeplink-app"

var dsSearchHTTP = &http.Client{Timeout: 60 * time.Second}

var dsUsageCache = struct {
	mu sync.Mutex
	m  map[string]struct {
		at  int64
		out map[string]any
	}
}{m: map[string]struct {
	at  int64
	out map[string]any
}{}}

type dsHTTPError struct {
	status int
	body   string
}

func (e *dsHTTPError) Error() string { return fmt.Sprintf("HTTP %d", e.status) }

func dsClientHeaders(token string) map[string]string {
	_, offset := time.Now().Zone()
	h := map[string]string{
		"Accept":                   "application/json",
		"Content-Type":             "application/json",
		"User-Agent":               dsClientUA,
		"Authorization":            "Bearer " + token,
		"x-client-bundle-id":       "com.deepseek.chat",
		"x-client-platform":        "web",
		"x-client-version":         "2.10.2",
		"x-client-locale":          dsClientLocale(),
		"x-client-timezone-offset": strconv.Itoa(offset),
		"Referer":                  dsChatBase + "/",
		"Origin":                   dsChatBase,
	}
	return h
}

func dsClientLocale() string {
	return appLocaleServerTag()
}

func dsRequestJSON(target, method string, headers map[string]string, body any) (out map[string]any, err error) {
	defer func() {
		if r := recover(); r != nil {
			out = nil
			err = fmt.Errorf("request failed: %v", r)
			nativeLogf("dsweb", "request panic recovered: %v", r)
		}
	}()
	var reader io.Reader
	if body != nil {
		raw, marshalErr := json.Marshal(body)
		if marshalErr != nil {
			return nil, marshalErr
		}
		reader = bytes.NewReader(raw)
	}
	req, reqErr := http.NewRequest(method, target, reader)
	if reqErr != nil {
		return nil, reqErr
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, doErr := bridgeHTTP.Do(req)
	if doErr != nil {
		return nil, doErr
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if readErr != nil {
		return nil, &dsHTTPError{status: resp.StatusCode}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		head := raw
		if len(head) > 512 {
			head = head[:512]
		}
		text := strings.TrimSpace(string(head))
		if len(text) > 160 {
			text = truncateRunes(text, 160)
		}
		return nil, &dsHTTPError{status: resp.StatusCode, body: text}
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&out); err != nil {
		return nil, err
	}
	return out, nil
}

func dsUnwrapBiz(raw map[string]any) (map[string]any, error) {
	if raw == nil {
		raw = map[string]any{}
	}
	if code := dsInt(raw["code"], 0); code != 0 {
		msg := textVal(raw["msg"])
		if msg == "" {
			msg = appText(fmt.Sprintf("DeepSeek 业务错误 %d", code), fmt.Sprintf("DeepSeek API error %d", code))
		}
		return nil, fmt.Errorf("%s", msg)
	}
	data := asMap(raw["data"])
	if data == nil {
		data = raw
	}
	if code := dsInt(data["biz_code"], 0); code != 0 {
		msg := textVal(data["biz_msg"])
		if msg == "" {
			msg = appText(fmt.Sprintf("DeepSeek 业务错误 %d", code), fmt.Sprintf("DeepSeek API error %d", code))
		}
		return nil, fmt.Errorf("%s", msg)
	}
	biz := asMap(data["biz_data"])
	if biz == nil {
		biz = map[string]any{}
	}
	return biz, nil
}

func dsInt(v any, def int64) int64 {
	switch x := v.(type) {
	case nil:
		return def
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return n
		}
		if f, err := x.Float64(); err == nil {
			return int64(f)
		}
	case float64:
		return int64(x)
	case float32:
		return int64(x)
	case int:
		return int64(x)
	case int64:
		return x
	case bool:
		if x {
			return 1
		}
		return 0
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return def
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int64(f)
		}
	}
	return def
}

func dsFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	case float64:
		return x, true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f, err == nil
	}
	return 0, false
}

func dsMapGet(m map[string]any, key string) any {
	if m == nil {
		return nil
	}
	return m[key]
}

func dsStr(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	return textVal(m[key])
}

func dsBool(m map[string]any, key string, def bool) bool {
	if m == nil {
		return def
	}
	v, ok := m[key]
	if !ok || v == nil {
		return def
	}
	switch x := v.(type) {
	case bool:
		return x
	case string:
		return strings.EqualFold(strings.TrimSpace(x), "true")
	case json.Number:
		n, _ := x.Int64()
		return n != 0
	case float64:
		return x != 0
	}
	return def
}

func dsText(value any, max int) string {
	var text string
	switch x := value.(type) {
	case nil:
		text = ""
	case string:
		text = x
	case json.Number:
		text = x.String()
	case float64:
		text = textVal(x)
	case int:
		text = strconv.Itoa(x)
	case int64:
		text = strconv.FormatInt(x, 10)
	case bool:
		if x {
			text = "true"
		} else {
			text = "false"
		}
	case []any:
		parts := []string{}
		for _, item := range x {
			t := dsText(item, max)
			if strings.TrimSpace(t) != "" {
				parts = append(parts, t)
			}
		}
		text = strings.Join(parts, " / ")
	case map[string]any:
		for _, key := range []string{"text", "title", "name", "query", "content", "url", "snippet"} {
			if s := strings.TrimSpace(textVal(x[key])); s != "" {
				text = s
				break
			}
		}
	default:
		text = fmt.Sprint(x)
	}
	if max > 0 {
		text = truncateRunes(text, max)
	}
	return text
}

func dsRichText(value any, max int) string {
	if m, ok := value.(map[string]any); ok {
		if parts, ok := m["parts"].([]any); ok {
			var b strings.Builder
			for _, raw := range parts {
				part := asMap(raw)
				if part == nil {
					continue
				}
				b.WriteString(textVal(part["text"]))
			}
			out := b.String()
			if max > 0 {
				out = truncateRunes(out, max)
			}
			return out
		}
	}
	return dsText(value, max)
}

func dsNormalizeTime(value any) int64 {
	f, ok := dsFloat(value)
	if !ok || f <= 0 {
		return time.Now().UnixMilli()
	}
	if f < 1e12 {
		return int64(f*1000 + 0.5)
	}
	return int64(f + 0.5)
}

func dsRawSeconds(value any) float64 {
	f, ok := dsFloat(value)
	if !ok {
		return 0
	}
	if f > 1e12 {
		return f / 1000
	}
	return f
}

func dsNumericID(value string) any {
	if matched, _ := regexp.MatchString(`^\d+$`, value); matched {
		if n, err := strconv.ParseInt(value, 10, 64); err == nil {
			return n
		}
	}
	return value
}

func dsAccountToken(accountID string) (string, string, error) {
	accounts.mu.Lock()
	account := findAccount(accounts.load(), accountID)
	var token, label string
	if account != nil {
		token = strings.TrimSpace(str(account["token"]))
		label = strings.TrimSpace(str(account["name"]))
	}
	accounts.mu.Unlock()
	if account == nil {
		return "", "", fmt.Errorf("%s", appText("账号不存在", "Account not found"))
	}
	if token == "" {
		return "", "", fmt.Errorf("%s", appText("DS 登录已失效", "DS sign-in has expired"))
	}
	if label == "" {
		return token, appText("DS 网页账号", "DS Web Account"), nil
	}
	return token, label, nil
}

func dsPage(token, cursor string, pinned bool) (map[string]any, error) {
	path := "/api/v0/chat_session/fetch_page?lte_cursor.pinned=" + strconv.FormatBool(pinned)
	if strings.TrimSpace(cursor) != "" {
		path += "&lte_cursor.updated_at=" + url.QueryEscape(cursor)
	}
	raw, err := dsRequestJSON(dsChatBase+path, "GET", dsClientHeaders(token), nil)
	if err != nil {
		return nil, err
	}
	return dsUnwrapBiz(raw)
}

func emitLocalEvent(event string, payload map[string]any) {
	fn := map[string]string{
		"dsList":    "__dsDsList",
		"dsDetail":  "__dsDsDetail",
		"dsSearch":  "__dsDsSearch",
		"dsUsage":   "__dsDsUsage",
		"dsAction":  "__dsDsAction",
		"dsProfile": "__dsDsProfile",
	}[event]
	if fn == "" {
		return
	}
	emitNativeCall(fn, payload)
}

func (s *accountStore) DsList(accountID, cursor, requestID string) {
	go func() {
		emit := func(payload map[string]any) {
			emitLocalEvent("dsList", payload)
		}
		token, label, err := dsAccountToken(accountID)
		if err != nil {
			emit(map[string]any{"requestId": requestID, "ok": false, "error": err.Error()})
			return
		}
		type pinnedResult struct {
			page map[string]any
			err  error
		}
		pinnedCh := make(chan pinnedResult, 1)
		if strings.TrimSpace(cursor) == "" {
			go func() {
				page, err := dsPage(token, "", true)
				pinnedCh <- pinnedResult{page, err}
			}()
		}
		var normal map[string]any
		var normalErr error
		for attempt := 0; attempt < 2; attempt++ {
			normal, normalErr = dsPage(token, cursor, false)
			if normalErr == nil {
				break
			}
			if attempt == 0 {
				time.Sleep(300 * time.Millisecond)
			}
		}
		if normal == nil {
			msg := appText("DS 列表读取失败", "Failed to load DS chat list")
			if normalErr != nil {
				msg = normalErr.Error()
			}
			emit(map[string]any{"requestId": requestID, "ok": false, "error": msg})
			return
		}
		items := []map[string]any{}
		seen := map[string]bool{}
		appendPage := func(page map[string]any) {
			list := asList(page["chat_sessions"])
			for _, raw := range list {
				session := asMap(raw)
				if session == nil {
					continue
				}
				id := dsStr(session, "id")
				if id == "" || seen[id] {
					continue
				}
				seen[id] = true
				title := dsStr(session, "title")
				if len(title) > 255 {
					title = truncateRunes(title, 255)
				}
				items = append(items, map[string]any{
					"id":              id,
					"title":           title,
					"source":          "local-ds:" + accountID,
					"sourceKind":      "ds",
					"sourceLabel":     label,
					"createdAt":       dsNormalizeTime(session["inserted_at"]),
					"updatedAt":       dsNormalizeTime(session["updated_at"]),
					"size":            0,
					"messageCount":    0,
					"attachmentCount": 0,
					"pinned":          dsBool(session, "pinned", false),
					"imported":        false,
				})
			}
		}
		appendPage(normal)
		if strings.TrimSpace(cursor) == "" {
			select {
			case res := <-pinnedCh:
				if res.page != nil {
					appendPage(res.page)
				}
			case <-time.After(14 * time.Second):
			}
		}
		normalList := asList(normal["chat_sessions"])
		next := ""
		if dsBool(normal, "has_more", false) && len(normalList) > 0 {
			last := asMap(normalList[len(normalList)-1])
			next = dsStr(last, "updated_at")
		}
		sort.SliceStable(items, func(i, j int) bool {
			pi := items[i]["pinned"].(bool)
			pj := items[j]["pinned"].(bool)
			if pi != pj {
				return pi
			}
			return items[i]["updatedAt"].(int64) > items[j]["updatedAt"].(int64)
		})
		emit(map[string]any{
			"requestId":   requestID,
			"ok":          true,
			"items":       items,
			"nextCursor":  next,
			"sourceLabel": label,
		})
	}()
}

func (s *accountStore) DsAction(accountID, sessionID, action, title string, pinned bool, requestID string) {
	go func() {
		fail := func(msg string) {
			emitLocalEvent("dsAction", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		token, _, err := dsAccountToken(accountID)
		if err != nil {
			fail(err.Error())
			return
		}
		var path string
		var payload map[string]any
		switch action {
		case "rename":
			if strings.TrimSpace(title) == "" {
				fail(appText("标题不能为空", "Title cannot be empty"))
				return
			}
			t := title
			if len(t) > 200 {
				t = truncateRunes(t, 200)
			}
			path = "/api/v0/chat_session/update_title"
			payload = map[string]any{"chat_session_id": dsNumericID(sessionID), "title": t}
		case "pin":
			path = "/api/v0/chat_session/update_pinned"
			payload = map[string]any{"chat_session_id": dsNumericID(sessionID), "pinned": pinned}
		case "delete":
			path = "/api/v0/chat_session/delete"
			payload = map[string]any{"chat_session_id": dsNumericID(sessionID)}
		default:
			fail(appText("未知操作", "Unknown action"))
			return
		}
		raw, err := dsRequestJSON(dsChatBase+path, "POST", dsClientHeaders(token), payload)
		if err != nil {
			fail(err.Error())
			return
		}
		if code := dsInt(raw["code"], 0); code != 0 {
			msg := textVal(raw["msg"])
			if msg == "" {
				msg = appText(fmt.Sprintf("官方操作失败 %d", code), fmt.Sprintf("Official operation failed %d", code))
			}
			fail(msg)
			return
		}
		data := asMap(raw["data"])
		if data == nil {
			data = raw
		}
		if code := dsInt(data["biz_code"], 0); code != 0 {
			msg := textVal(data["biz_msg"])
			if msg == "" {
				msg = appText(fmt.Sprintf("官方操作失败 %d", code), fmt.Sprintf("Official operation failed %d", code))
			}
			fail(msg)
			return
		}
		emitLocalEvent("dsAction", map[string]any{"requestId": requestID, "ok": true, "action": action})
	}()
}

func (s *accountStore) DsShare(accountID, sessionID, messageIDsJSON, requestID string) {
	go func() {
		fail := func(msg string) {
			emitLocalEvent("dsAction", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		token, _, err := dsAccountToken(accountID)
		if err != nil {
			fail(err.Error())
			return
		}
		var incoming []any
		_ = json.Unmarshal([]byte(messageIDsJSON), &incoming)
		ids := make([]any, 0, len(incoming))
		for _, raw := range incoming {
			value := strings.TrimSpace(textVal(raw))
			if value == "" {
				continue
			}
			ids = append(ids, dsNumericID(value))
		}
		body := map[string]any{
			"chat_session_id": dsNumericID(sessionID),
			"message_ids":     ids,
		}
		raw, err := dsRequestJSON(dsChatBase+"/api/v0/share/create", "POST", dsClientHeaders(token), body)
		if err != nil {
			fail(err.Error())
			return
		}
		data, err := dsUnwrapBiz(raw)
		if err != nil {
			fail(err.Error())
			return
		}
		shareID := strings.TrimSpace(textVal(data["share_id"]))
		if shareID == "" {
			fail(appText("官方没有返回分享 id", "Official response did not include a share id"))
			return
		}
		emitLocalEvent("dsAction", map[string]any{
			"requestId": requestID,
			"ok":        true,
			"url":       dsChatBase + "/share/" + shareID,
		})
	}()
}

func (s *accountStore) DsFeedback(accountID, sessionID, messageID, kind, requestID string) {
	go func() {
		fail := func(msg string) {
			emitLocalEvent("dsAction", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		token, _, err := dsAccountToken(accountID)
		if err != nil {
			fail(err.Error())
			return
		}
		var feedback any
		switch kind {
		case "like":
			feedback = "GOOD"
		case "dislike":
			feedback = "BAD"
		default:
			feedback = nil
		}
		body := map[string]any{
			"chat_session_id": dsNumericID(sessionID),
			"message_id":      dsNumericID(messageID),
			"feedback_type":   feedback,
		}
		raw, err := dsRequestJSON(dsChatBase+"/api/v0/chat/message_feedback", "POST", dsClientHeaders(token), body)
		if err != nil {
			fail(err.Error())
			return
		}
		if _, err := dsUnwrapBiz(raw); err != nil {
			fail(err.Error())
			return
		}
		emitLocalEvent("dsAction", map[string]any{"requestId": requestID, "ok": true})
	}()
}

func truncateRunes(s string, max int) string {
	if max <= 0 || len(s) <= max {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

var dsNumberRegex = regexp.MustCompile(`[0-9][0-9,]*(?:\.[0-9]+)?`)

func dsBreakdownTokens(breakdown map[string]any) (int64, bool) {
	sections := asList(breakdown["sections"])
	if len(sections) == 0 {
		return 0, false
	}
	var sum int64
	hasQuantity := false
	for _, rawSection := range sections {
		section := asMap(rawSection)
		if section == nil {
			continue
		}
		for _, rawItem := range asList(section["items"]) {
			item := asMap(rawItem)
			if item == nil {
				continue
			}
			match := dsNumberRegex.FindString(dsStr(item, "quantity"))
			if match == "" {
				continue
			}
			if f, err := strconv.ParseFloat(strings.ReplaceAll(match, ",", ""), 64); err == nil {
				sum += int64(f)
				hasQuantity = true
			}
		}
	}
	return sum, hasQuantity
}

func dsStartOfTodaySeconds() float64 {
	now := time.Now()
	start := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	return float64(start.Unix())
}

var dsUsageInflight = map[string][]string{}

func (s *accountStore) DsUsage(accountID, requestID string) {
	go func() {
		failSingle := func(msg string) {
			emitLocalEvent("dsUsage", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		token, _, err := dsAccountToken(accountID)
		if err != nil {
			failSingle(err.Error())
			return
		}
		dayStart := dsStartOfTodaySeconds()
		cacheKey := fmt.Sprintf("%s:%.0f", accountID, dayStart)
		dsUsageCache.mu.Lock()
		nowMs := time.Now().UnixMilli()
		for key, entry := range dsUsageCache.m {
			if nowMs-entry.at > 5*60_000 {
				delete(dsUsageCache.m, key)
			}
		}
		if len(dsUsageCache.m) > 32 {
			for key := range dsUsageCache.m {
				delete(dsUsageCache.m, key)
			}
		}
		if entry, ok := dsUsageCache.m[cacheKey]; ok && nowMs-entry.at < 60_000 {
			out := make(map[string]any, len(entry.out)+1)
			for k, v := range entry.out {
				out[k] = v
			}
			out["requestId"] = requestID
			dsUsageCache.mu.Unlock()
			emitLocalEvent("dsUsage", out)
			return
		}
		if waiters, ok := dsUsageInflight[cacheKey]; ok {
			dsUsageInflight[cacheKey] = append(waiters, requestID)
			dsUsageCache.mu.Unlock()
			return
		}
		dsUsageInflight[cacheKey] = []string{requestID}
		dsUsageCache.mu.Unlock()

		finish := func(out map[string]any, errMsg string) {
			dsUsageCache.mu.Lock()
			ids := dsUsageInflight[cacheKey]
			delete(dsUsageInflight, cacheKey)
			if errMsg == "" && out != nil {
				cached := make(map[string]any, len(out))
				for k, v := range out {
					cached[k] = v
				}
				dsUsageCache.m[cacheKey] = struct {
					at  int64
					out map[string]any
				}{time.Now().UnixMilli(), cached}
			}
			dsUsageCache.mu.Unlock()
			for _, id := range ids {
				if errMsg != "" {
					emitLocalEvent("dsUsage", map[string]any{"requestId": id, "ok": false, "error": errMsg})
					continue
				}
				payload := make(map[string]any, len(out))
				for k, v := range out {
					payload[k] = v
				}
				payload["requestId"] = id
				emitLocalEvent("dsUsage", payload)
			}
		}
		fail := func(msg string) {
			finish(nil, msg)
		}

		sessionIDs := map[string]bool{}
		order := []string{}
		collect := func(page map[string]any) {
			for _, raw := range asList(page["chat_sessions"]) {
				session := asMap(raw)
				if session == nil {
					continue
				}
				updated := dsRawSeconds(session["updated_at"])
				if updated >= dayStart {
					id := dsStr(session, "id")
					if id != "" && !sessionIDs[id] {
						sessionIDs[id] = true
						order = append(order, id)
					}
				}
			}
		}
		pinned, err := dsPage(token, "", true)
		if err != nil {
			fail(err.Error())
			return
		}
		collect(pinned)
		cursor := ""
		for pages := 0; pages < 30; pages++ {
			page, err := dsPage(token, cursor, false)
			if err != nil {
				fail(err.Error())
				return
			}
			collect(page)
			list := asList(page["chat_sessions"])
			hasRecent := false
			for _, raw := range list {
				if dsRawSeconds(asMap(raw)["updated_at"]) >= dayStart {
					hasRecent = true
					break
				}
			}
			done := false
			if !hasRecent && len(list) > 0 {
				done = true
			}
			more := dsBool(page, "has_more", false)
			lastUpdated := ""
			if len(list) > 0 {
				lastUpdated = dsStr(asMap(list[len(list)-1]), "updated_at")
			}
			if !more || lastUpdated == "" {
				done = true
			} else {
				cursor = lastUpdated
			}
			if done {
				break
			}
		}
		if len(order) > 80 {
			order = order[:80]
		}
		var totalTokens int64
		rounds := 0
		var mu sync.Mutex
		var wg sync.WaitGroup
		sem := make(chan struct{}, 4)
		for _, sessionID := range order {
			wg.Add(1)
			go func(sessionID string) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				var localTokens int64
				localRounds := 0
				target := dsChatBase + "/api/v0/chat/history_messages?chat_session_id=" + url.QueryEscape(sessionID) + "&cache_version=0"
				raw, err := dsRequestJSON(target, "GET", dsClientHeaders(token), nil)
				if err != nil {
					return
				}
				biz, err := dsUnwrapBiz(raw)
				if err != nil {
					return
				}
				previous := 0.0
				for _, rawMsg := range asList(biz["chat_messages"]) {
					message := asMap(rawMsg)
					if message == nil || !strings.EqualFold(dsStr(message, "role"), "ASSISTANT") {
						continue
					}
					at := dsRawSeconds(message["inserted_at"])
					breakdown := asMap(message["usage_breakdown"])
					breakdownTotal := int64(0)
					hasBreakdown := false
					if breakdown != nil {
						breakdownTotal, hasBreakdown = dsBreakdownTokens(breakdown)
					}
					usage, hasUsage := dsFloat(message["accumulated_token_usage"])
					if hasBreakdown {
						if at >= dayStart && breakdownTotal > 0 {
							localTokens += breakdownTotal
							localRounds++
						}
						if hasUsage && usage >= 0 {
							previous = usage
						}
						continue
					}
					if !hasUsage || usage < 0 {
						continue
					}
					delta := usage - previous
					if at >= dayStart && delta > 0 {
						localTokens += int64(delta)
						localRounds++
					}
					previous = usage
				}
				if localTokens != 0 || localRounds != 0 {
					mu.Lock()
					totalTokens += localTokens
					rounds += localRounds
					mu.Unlock()
				}
			}(sessionID)
		}
		wg.Wait()
		out := map[string]any{
			"ok":          true,
			"dayStart":    int64(dayStart) * 1000,
			"totalTokens": totalTokens,
			"sessions":    len(order),
			"rounds":      rounds,
			"fetchedAt":   time.Now().UnixMilli(),
		}
		finish(out, "")
	}()
}

func dsCloseReasonText(reason string) string {
	switch reason {
	case "error":
		return appText("搜索失败", "Search failed")
	case "timeout":
		return appText("搜索超时", "Search timed out")
	case "invalid_query":
		return appText("搜索词无效", "Invalid query")
	case "rate_limit":
		return appText("搜索过于频繁，请稍后再试", "Too many searches. Please try again later")
	}
	return ""
}

func (s *accountStore) DsSearch(accountID, query, beforeSeqID, requestID string) {
	go func() {
		fail := func(msg string) {
			emitLocalEvent("dsSearch", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		text := strings.TrimSpace(query)
		if text == "" {
			emitLocalEvent("dsSearch", map[string]any{
				"requestId": requestID, "ok": true, "items": []any{}, "nextBeforeSeqId": "",
			})
			return
		}
		token, _, err := dsAccountToken(accountID)
		if err != nil {
			fail(err.Error())
			return
		}
		var beforeSeq any
		if strings.TrimSpace(beforeSeqID) != "" {
			beforeSeq = beforeSeqID
		}
		body, _ := json.Marshal(map[string]any{"query": text, "before_seq_id": beforeSeq})
		req, err := http.NewRequest("POST", dsChatBase+"/api/v0/index/query", bytes.NewReader(body))
		if err != nil {
			fail(err.Error())
			return
		}
		h := dsClientHeaders(token)
		h["Accept"] = "text/event-stream"
		for k, v := range h {
			req.Header.Set(k, v)
		}
		resp, err := dsSearchHTTP.Do(req)
		if err != nil {
			fail(err.Error())
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
			msg := strings.TrimSpace(string(rawErr))
			if msg == "" {
				msg = appText(fmt.Sprintf("搜索请求失败 HTTP %d", resp.StatusCode), fmt.Sprintf("Search request failed HTTP %d", resp.StatusCode))
			} else if len(msg) > 160 {
				msg = truncateRunes(msg, 160)
			}
			fail(msg)
			return
		}
		items := []map[string]any{}
		titles := map[string]string{}
		eventName := ""
		dataLine := ""
		lastSeq := ""
		closeReason := ""
		closed := false
		dispatch := func() {
			defer func() {
				eventName = ""
				dataLine = ""
			}()
			if eventName == "" || dataLine == "" {
				return
			}
			dec := json.NewDecoder(strings.NewReader(dataLine))
			dec.UseNumber()
			var payload map[string]any
			if err := dec.Decode(&payload); err != nil {
				return
			}
			switch eventName {
			case "item":
				sessionID := dsStr(payload, "chat_session_id")
				messageID := dsStr(payload, "message_id")
				if sessionID == "" || messageID == "" {
					return
				}
				files := []any{}
				fileList := asList(payload["files"])
				for _, rawFile := range fileList {
					file := asMap(rawFile)
					if file == nil {
						continue
					}
					name := dsRichText(file["file_name"], 2000)
					if strings.TrimSpace(name) == "" {
						name = appText("附件", "Attachment")
					}
					files = append(files, map[string]any{"id": dsStr(file, "id"), "name": name})
				}
				var parent any
				if v, ok := payload["parent_message_id"]; ok {
					parent = v
				}
				seq := textVal(payload["seq_id"])
				items = append(items, map[string]any{
					"type":            "message",
					"sessionId":       sessionID,
					"messageId":       messageID,
					"role":            dsStr(payload, "message_role"),
					"parentMessageId": parent,
					"timestamp":       payload["timestamp"],
					"seqId":           seq,
					"sessionTitle":    dsRichText(payload["chat_session_title"], 2000),
					"content":         dsRichText(payload["content"], 2000),
					"isThink":         dsBool(payload, "is_think", false),
					"files":           files,
					"branchIndex":     dsInt(payload["branch_index"], 0),
					"totalBranches":   dsInt(payload["total_branches"], 1),
				})
				if seq != "" {
					lastSeq = seq
				}
			case "chat_session_title_item":
				sessionID := dsStr(payload, "id")
				title := dsRichText(payload["title"], 2000)
				if sessionID == "" {
					return
				}
				titles[sessionID] = title
				items = append(items, map[string]any{
					"type":         "sessionTitle",
					"sessionId":    sessionID,
					"messageId":    "",
					"timestamp":    payload["timestamp"],
					"seqId":        textVal(payload["seq_id"]),
					"sessionTitle": title,
					"content":      "",
					"files":        []any{},
				})
			case "status":
				if seq := textVal(payload["queried_seq_id"]); seq != "" {
					lastSeq = seq
				}
			case "close":
				closeReason = dsStr(payload, "close_reason")
				closed = true
			}
		}
		scanner := bufio.NewScanner(resp.Body)
		scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
		for !closed && scanner.Scan() {
			line := strings.TrimRight(scanner.Text(), "\r")
			switch {
			case strings.HasPrefix(line, "event:"):
				eventName = strings.TrimSpace(line[len("event:"):])
			case strings.HasPrefix(line, "data:"):
				dataLine = strings.TrimSpace(line[len("data:"):])
			case line == "":
				dispatch()
			}
		}
		if err := scanner.Err(); err != nil && !closed {
			fail(appText("搜索连接中断：", "Search connection interrupted: ") + err.Error())
			return
		}
		dispatch()
		if msg := dsCloseReasonText(closeReason); msg != "" {
			fail(msg)
			return
		}
		for _, item := range items {
			if item["type"] != "message" {
				continue
			}
			if strings.TrimSpace(dsStr(item, "sessionTitle")) == "" {
				if title := titles[dsStr(item, "sessionId")]; strings.TrimSpace(title) != "" {
					item["sessionTitle"] = title
				}
			}
		}
		emitLocalEvent("dsSearch", map[string]any{
			"requestId":       requestID,
			"ok":              true,
			"items":           items,
			"nextBeforeSeqId": lastSeq,
		})
	}()
}

/* ---------- DS 会话详情 ---------- */

var (
	dsStatusRegex    = regexp.MustCompile(`(?i)(?:Found|Read|Searched)\s+\d+\s+web\s+pages?\s*|(?:找到|已阅读|搜索到)\s+\d+\s+个网页\s*`)
	dsCitationRegex  = regexp.MustCompile(`\[(reference|citation):(\d+)\]`)
	dsImageExtRegexp = regexp.MustCompile(`(?i)\.(png|jpe?g|webp|gif|bmp|heic|heif)$`)
)

func dsStripStatus(text string) string {
	return dsStatusRegex.ReplaceAllString(text, "")
}

func dsPlainRefURL(raw string) string {
	if i := strings.Index(raw, "#"); i >= 0 {
		raw = raw[:i]
	}
	return strings.TrimRight(raw, "/")
}

func dsPublishedAt(value any) any {
	if value == nil {
		return nil
	}
	text := textVal(value)
	if f, ok := dsFloat(value); ok && f > 0 {
		ms := int64(f + 0.5)
		if f < 1e12 {
			ms = int64(f*1000 + 0.5)
		}
		return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05Z")
	}
	if len(text) > 60 {
		text = truncateRunes(text, 60)
	}
	if strings.TrimSpace(text) == "" {
		return nil
	}
	return text
}

func dsSearchResults(fragment map[string]any, image bool) []map[string]any {
	output := []map[string]any{}
	list := asList(fragment["results"])
	for i, raw := range list {
		if i >= 60 {
			break
		}
		result := asMap(raw)
		if result == nil {
			continue
		}
		urlStr := ""
		if image {
			urlStr = dsStr(result, "source_page_url")
			if urlStr == "" {
				urlStr = dsStr(result, "url")
			}
		} else {
			urlStr = dsStr(result, "url")
		}
		if strings.TrimSpace(urlStr) == "" {
			continue
		}
		if len(urlStr) > 600 {
			urlStr = truncateRunes(urlStr, 600)
		}
		title := dsText(result["title"], 160)
		snippet := dsText(result["snippet"], 240)
		var siteIcon any
		if v := dsStr(result, "site_icon"); v != "" {
			siteIcon = v
		}
		var siteName any
		if v := dsStr(result, "site_name"); v != "" {
			siteName = v
		}
		item := map[string]any{
			"type":              "web_search_result",
			"title":             title,
			"url":               urlStr,
			"snippet":           snippet,
			"site_icon":         siteIcon,
			"site_name":         siteName,
			"encrypted_content": "",
			"page_age":          dsPublishedAt(result["published_at"]),
			"citeIndex":         dsInt(result["cite_index"], 0),
		}
		output = append(output, item)
	}
	return output
}

func dsMapCitations(text string, references []any, registry []string, byIndex map[int]string) string {
	return dsCitationRegex.ReplaceAllStringFunc(text, func(match string) string {
		parts := dsCitationRegex.FindStringSubmatch(match)
		if len(parts) < 3 {
			return ""
		}
		kind := parts[1]
		n, err := strconv.Atoi(parts[2])
		if err != nil {
			return ""
		}
		target := ""
		if kind == "reference" {
			if n >= 0 && n < len(references) {
				ref := asMap(references[n])
				urls := asList(dsMapGet(ref, "urls"))
				if len(urls) > 0 {
					target = textVal(urls[0])
				}
			}
		} else {
			target = byIndex[n]
			if target == "" && n >= 1 && n <= len(registry) {
				target = registry[n-1]
			}
		}
		if target == "" {
			return ""
		}
		plain := dsPlainRefURL(target)
		for i, existing := range registry {
			if dsPlainRefURL(existing) == plain {
				return "[citation:" + strconv.Itoa(i+1) + "]"
			}
		}
		return ""
	})
}

func dsFeedbackRaw(item map[string]any) string {
	raw := dsStr(item, "feedback_type")
	if strings.TrimSpace(raw) == "" {
		raw = dsStr(asMap(item["feedback"]), "type")
	}
	if strings.TrimSpace(raw) == "" {
		raw = dsStr(item, "feedback")
	}
	return raw
}

func dsHasAnswerText(message map[string]any) bool {
	for _, raw := range asList(message["blocks"]) {
		block := asMap(raw)
		if block == nil {
			continue
		}
		switch dsStr(block, "type") {
		case "text":
			if strings.TrimSpace(dsStr(block, "text")) != "" {
				return true
			}
		case "thinking":
			if strings.TrimSpace(dsStr(block, "thinking")+dsStr(block, "text")) != "" {
				return true
			}
		}
	}
	return false
}

func dsBuildAssistant(item map[string]any, index int) map[string]any {
	fragments := asList(item["fragments"])
	registry := []string{}
	registryKeys := map[string]bool{}
	byIndex := map[int]string{}
	for _, rawFrag := range fragments {
		fragment := asMap(rawFrag)
		if fragment == nil {
			continue
		}
		kind := dsStr(fragment, "type")
		if kind != "TOOL_SEARCH" && kind != "SEARCH" && kind != "TOOL_IMAGE_SEARCH" {
			continue
		}
		results := dsSearchResults(fragment, kind == "TOOL_IMAGE_SEARCH")
		for _, result := range results {
			urlStr := dsStr(result, "url")
			key := dsPlainRefURL(urlStr)
			if key != "" && !registryKeys[key] {
				registryKeys[key] = true
				registry = append(registry, urlStr)
			}
			cite := int(dsInt(result["citeIndex"], 0))
			if cite > 0 {
				if _, exists := byIndex[cite]; !exists {
					byIndex[cite] = urlStr
				}
			}
		}
	}
	var thinking, content strings.Builder
	blocks := []any{}
	appendBlock := func(block map[string]any) {
		blocks = append(blocks, block)
	}
	for fi, rawFrag := range fragments {
		fragment := asMap(rawFrag)
		if fragment == nil {
			continue
		}
		kind := dsStr(fragment, "type")
		raw := dsStr(fragment, "content")
		switch kind {
		case "THINK":
			text := dsStripStatus(raw)
			if strings.TrimSpace(text) != "" {
				thinking.WriteString(text)
				appendBlock(map[string]any{"type": "thinking", "thinking": text})
			}
		case "RESPONSE", "TEMPLATE_RESPONSE":
			text := dsMapCitations(dsStripStatus(raw), asList(fragment["references"]), registry, byIndex)
			if strings.TrimSpace(text) != "" {
				if content.Len() > 0 {
					content.WriteString("\n")
				}
				content.WriteString(text)
				appendBlock(map[string]any{
					"type":       "text",
					"text":       text,
					"isTemplate": kind == "TEMPLATE_RESPONSE",
				})
			}
		case "TIP", "CONTENT_RISK":
			text := dsStripStatus(raw)
			if strings.TrimSpace(text) != "" {
				style := "info"
				if kind == "CONTENT_RISK" {
					style = "warning"
				}
				appendBlock(map[string]any{"type": "note", "text": text, "style": style})
			}
		case "TOOL_OPEN":
			result := asMap(fragment["result"])
			if result == nil {
				continue
			}
			urlStr := dsStr(result, "url")
			if strings.TrimSpace(urlStr) == "" {
				continue
			}
			toolID := fmt.Sprintf("ds-open-%d-%d", index, fi)
			title := dsStr(result, "title")
			if strings.TrimSpace(title) == "" {
				title = urlStr
			}
			if len(title) > 160 {
				title = truncateRunes(title, 160)
			}
			appendBlock(map[string]any{
				"type":   "server_tool_use",
				"id":     toolID,
				"name":   "deepseek_read_url",
				"input":  map[string]any{"action": "open_page", "url": urlStr},
				"caller": map[string]any{"type": "direct"},
				"kind":   "read_link",
			})
			var siteIcon any
			if v := dsStr(result, "site_icon"); v != "" {
				siteIcon = v
			}
			appendBlock(map[string]any{
				"type":        "web_fetch_tool_result",
				"tool_use_id": toolID,
				"content": map[string]any{
					"type": "web_fetch_result",
					"url":  urlStr,
					"content": map[string]any{
						"type": "document",
						"source": map[string]any{
							"type":       "text",
							"media_type": "text/plain",
							"data":       "",
						},
						"title": title,
					},
					"site_icon": siteIcon,
				},
				"kind": "read_link",
			})
		case "TOOL_SEARCH", "SEARCH", "TOOL_IMAGE_SEARCH":
			image := kind == "TOOL_IMAGE_SEARCH"
			toolKind := "search"
			if image {
				toolKind = "image_search"
			}
			results := dsSearchResults(fragment, image)
			if len(results) == 0 {
				continue
			}
			queries := []any{}
			for _, rawQ := range asList(fragment["queries"]) {
				value := dsText(rawQ, 300)
				if strings.TrimSpace(value) != "" {
					queries = append(queries, value)
				}
			}
			toolID := fmt.Sprintf("ds-search-%d-%d", index, fi)
			contentResults := make([]any, 0, len(results))
			for _, r := range results {
				contentResults = append(contentResults, r)
			}
			appendBlock(map[string]any{
				"type":   "server_tool_use",
				"id":     toolID,
				"name":   "deepseek_web_search",
				"input":  map[string]any{"action": "search", "queries": queries},
				"caller": map[string]any{"type": "direct"},
				"kind":   toolKind,
			})
			appendBlock(map[string]any{
				"type":        "web_search_tool_result",
				"tool_use_id": toolID,
				"content":     contentResults,
				"kind":        toolKind,
			})
		}
	}
	if content.Len() == 0 && thinking.Len() == 0 && len(blocks) == 0 {
		fallback := dsStripStatus(dsStr(item, "content"))
		if strings.TrimSpace(fallback) != "" {
			content.WriteString(fallback)
			appendBlock(map[string]any{"type": "text", "text": fallback})
		}
	}
	if content.Len() == 0 && thinking.Len() == 0 && len(blocks) == 0 {
		return nil
	}
	officialID := dsStr(item, "message_id")
	if strings.TrimSpace(officialID) == "" {
		officialID = dsStr(item, "id")
	}
	if strings.TrimSpace(officialID) == "" {
		officialID = strconv.Itoa(index)
	}
	message := map[string]any{
		"id":              officialID,
		"role":            "assistant",
		"content":         content.String(),
		"thinking":        thinking.String(),
		"createdAt":       dsNormalizeTime(item["inserted_at"]),
		"status":          "done",
		"blocks":          blocks,
		"remoteMessageId": officialID,
	}
	feedbackRaw := dsFeedbackRaw(item)
	lowerFB := strings.ToLower(strings.TrimSpace(feedbackRaw))
	switch {
	case lowerFB == "good" || lowerFB == "like" || lowerFB == "up" || lowerFB == "positive":
		message["feedback"] = "like"
	case lowerFB == "bad" || lowerFB == "dislike" || lowerFB == "down" || lowerFB == "negative":
		message["feedback"] = "dislike"
	case strings.Contains(lowerFB, "dislike") || strings.Contains(lowerFB, "bad"):
		message["feedback"] = "dislike"
	case strings.Contains(lowerFB, "like") || strings.Contains(lowerFB, "good"):
		message["feedback"] = "like"
	}
	if ub := asMap(item["usage_breakdown"]); ub != nil {
		message["usageBreakdown"] = ub
	}
	if acc := dsInt(item["accumulated_token_usage"], 0); acc > 0 {
		message["accumulatedTokenUsage"] = acc
	}
	return message
}

func dsBuildMessages(list []any, session map[string]any) []any {
	byID := map[int64]map[string]any{}
	for _, raw := range list {
		item := asMap(raw)
		if item == nil {
			continue
		}
		id := dsInt(item["message_id"], -1)
		if id < 0 {
			id = dsInt(item["id"], -1)
		}
		if id >= 0 {
			byID[id] = item
		}
	}
	chain := []map[string]any{}
	current := dsInt(session["current_message_id"], -1)
	node := byID[current]
	if node == nil {
		for _, raw := range list {
			if item := asMap(raw); item != nil {
				chain = append(chain, item)
			}
		}
	} else {
		seen := map[int64]bool{}
		for node != nil {
			id := dsInt(node["message_id"], -1)
			if id < 0 {
				id = dsInt(node["id"], -1)
			}
			if seen[id] {
				break
			}
			seen[id] = true
			chain = append([]map[string]any{node}, chain...)
			parent := dsInt(node["parent_id"], -1)
			if parent < 0 {
				node = nil
			} else {
				node = byID[parent]
			}
		}
	}
	messages := []any{}
	for index, item := range chain {
		role := strings.ToUpper(dsStr(item, "role"))
		fragments := asList(item["fragments"])
		at := dsNormalizeTime(item["inserted_at"])
		id := dsStr(item, "message_id")
		if strings.TrimSpace(id) == "" {
			id = dsStr(item, "id")
		}
		if strings.TrimSpace(id) == "" {
			id = strconv.Itoa(index)
		}
		if role == "USER" {
			var text strings.Builder
			files := []any{}
			for _, rawFrag := range fragments {
				fragment := asMap(rawFrag)
				if fragment == nil {
					continue
				}
				switch dsStr(fragment, "type") {
				case "REQUEST":
					if text.Len() > 0 {
						text.WriteString("\n")
					}
					text.WriteString(dsStr(fragment, "content"))
				case "FILE":
					for _, rawEntry := range asList(fragment["files"]) {
						entry := asMap(rawEntry)
						if entry == nil {
							continue
						}
						fileID := dsStr(entry, "file_id")
						if fileID == "" {
							fileID = dsStr(entry, "id")
						}
						if fileID == "" {
							fileID = dsStr(entry, "storage_id")
						}
						fileName := dsStr(entry, "file_name")
						if fileName == "" {
							fileName = appText("附件", "Attachment")
						}
						if len(fileName) > 160 {
							fileName = truncateRunes(fileName, 160)
						}
						mime := dsStr(entry, "mime_type")
						isImage := dsBool(entry, "is_image", false) ||
							strings.HasPrefix(strings.ToLower(mime), "image/") ||
							dsImageExtRegexp.MatchString(fileName)
						signed := dsStr(entry, "signed_path")
						fileURL := ""
						if signed != "" {
							sep := "?"
							if strings.Contains(signed, "?") {
								sep = "&"
							}
							typ := "r"
							if isImage {
								typ = "p"
							}
							fileURL = "https://files.deepseek.com/api" + signed + sep + "ty=" + typ
						}
						files = append(files, map[string]any{
							"id":       fileID,
							"name":     fileName,
							"mime":     mime,
							"size":     dsInt(entry["file_size"], 0),
							"isImage":  isImage,
							"archived": false,
							"url":      fileURL,
						})
					}
				}
			}
			if text.Len() == 0 && len(files) == 0 {
				continue
			}
			messages = append(messages, map[string]any{
				"id":              id,
				"role":            "user",
				"content":         text.String(),
				"createdAt":       at,
				"files":           files,
				"remoteMessageId": id,
			})
			continue
		}
		activeOfficialID := dsInt(item["message_id"], -1)
		if activeOfficialID < 0 {
			activeOfficialID = dsInt(item["id"], -1)
		}
		activeIDStr := strconv.FormatInt(activeOfficialID, 10)
		if dsStr(item, "message_id") == "" && dsStr(item, "id") == "" {
			activeIDStr = id
		}
		parentID := dsInt(item["parent_id"], -1)
		siblings := []map[string]any{}
		for _, rawCandidate := range list {
			candidate := asMap(rawCandidate)
			if candidate == nil || strings.ToUpper(dsStr(candidate, "role")) != "ASSISTANT" {
				continue
			}
			cp := dsInt(candidate["parent_id"], -1)
			if cp != parentID {
				continue
			}
			if frags := asList(candidate["fragments"]); len(frags) == 0 {
				continue
			}
			siblings = append(siblings, candidate)
		}
		hasActive := false
		for _, sib := range siblings {
			sid := dsInt(sib["message_id"], -1)
			if sid < 0 {
				sid = dsInt(sib["id"], -1)
			}
			if strconv.FormatInt(sid, 10) == activeIDStr {
				hasActive = true
				break
			}
		}
		if !hasActive {
			siblings = append(siblings, item)
		}
		sort.SliceStable(siblings, func(i, j int) bool {
			return dsNormalizeTime(siblings[i]["inserted_at"]) < dsNormalizeTime(siblings[j]["inserted_at"])
		})
		built := []map[string]any{}
		for order, sibling := range siblings {
			if msg := dsBuildAssistant(sibling, order); msg != nil {
				built = append(built, msg)
			}
		}
		if len(built) == 0 {
			continue
		}
		completeIndexes := []int{}
		for i, msg := range built {
			if dsHasAnswerText(msg) {
				completeIndexes = append(completeIndexes, i)
			}
		}
		activeIndex := 0
		for i, msg := range built {
			if dsStr(msg, "remoteMessageId") == activeIDStr {
				activeIndex = i
				break
			}
		}
		if !dsHasAnswerText(built[activeIndex]) && len(completeIndexes) > 0 {
			activeIndex = completeIndexes[len(completeIndexes)-1]
		}
		versionIndexes := completeIndexes
		if len(versionIndexes) == 0 {
			versionIndexes = []int{activeIndex}
		}
		message := built[activeIndex]
		if len(versionIndexes) > 1 {
			versions := []any{}
			for _, vi := range versionIndexes {
				version := built[vi]
				versionOfficialID := dsStr(version, "remoteMessageId")
				vj := map[string]any{
					"id":              "v_" + versionOfficialID,
					"content":         dsStr(version, "content"),
					"thinking":        dsStr(version, "thinking"),
					"blocks":          version["blocks"],
					"createdAt":       version["createdAt"],
					"remoteMessageId": versionOfficialID,
				}
				if ub := asMap(version["usageBreakdown"]); ub != nil {
					vj["usageBreakdown"] = ub
				}
				if acc := dsInt(version["accumulatedTokenUsage"], 0); acc > 0 {
					vj["accumulatedTokenUsage"] = acc
				}
				versions = append(versions, vj)
			}
			message["versions"] = versions
			message["activeVersionId"] = "v_" + dsStr(message, "remoteMessageId")
		}
		messages = append(messages, message)
	}
	return messages
}

func (s *accountStore) DsDetail(accountID, sessionID, requestID string) {
	go func() {
		fail := func(msg string) {
			emitLocalEvent("dsDetail", map[string]any{"requestId": requestID, "ok": false, "error": msg})
		}
		token, label, err := dsAccountToken(accountID)
		if err != nil {
			fail(err.Error())
			return
		}
		target := dsChatBase + "/api/v0/chat/history_messages?chat_session_id=" + url.QueryEscape(sessionID) + "&cache_version=0"
		raw, err := dsRequestJSON(target, "GET", dsClientHeaders(token), nil)
		if err != nil {
			fail(err.Error())
			return
		}
		biz, err := dsUnwrapBiz(raw)
		if err != nil {
			fail(err.Error())
			return
		}
		session := asMap(biz["chat_session"])
		if session == nil {
			session = map[string]any{}
		}
		messages := dsBuildMessages(asList(biz["chat_messages"]), session)
		sessionOutID := dsStr(session, "id")
		if sessionOutID == "" {
			sessionOutID = sessionID
		}
		title := dsStr(session, "title")
		if strings.TrimSpace(title) == "" {
			if len(messages) > 0 {
				if first := asMap(messages[0]); first != nil {
					c := dsStr(first, "content")
					if len(c) > 60 {
						c = truncateRunes(c, 60)
					}
					title = c
				}
			}
			if strings.TrimSpace(title) == "" {
				title = appText("官方会话", "Official chat")
			}
		}
		if len(title) > 255 {
			title = truncateRunes(title, 255)
		}
		detail := map[string]any{
			"session": map[string]any{
				"id":              sessionOutID,
				"title":           title,
				"source":          "local-ds:" + accountID,
				"sourceKind":      "ds",
				"sourceLabel":     label,
				"createdAt":       dsNormalizeTime(session["inserted_at"]),
				"updatedAt":       dsNormalizeTime(session["updated_at"]),
				"size":            0,
				"messageCount":    len(messages),
				"attachmentCount": 0,
				"pinned":          dsBool(session, "pinned", false),
				"imported":        false,
			},
			"messages":  messages,
			"truncated": false,
		}
		emitLocalEvent("dsDetail", map[string]any{
			"requestId": requestID,
			"ok":        true,
			"detail":    detail,
		})
	}()
}
