package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

var dsLoginState = struct {
	mu         sync.Mutex
	active     bool
	win        *mygo.Window
	generation int
}{}

const dsLoginPollScript = `(() => {
  function readToken() {
    try {
      var raw = localStorage.getItem('userToken') || '';
      if (!raw) return '';
      try {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed.value === 'string') raw = parsed.value;
      } catch (e) {}
      return typeof raw === 'string' ? raw : '';
    } catch (e) { return ''; }
  }
  function readProfile() {
    var out = { name: '', avatar: '', uid: '' };
    function pick(obj, depth) {
      if (!obj || typeof obj !== 'object' || depth > 3) return;
      var n = obj.name || obj.nickname || obj.nick_name || obj.display_name || obj.displayName || obj.user_name || obj.username;
      var a = obj.avatar || obj.avatar_url || obj.avatarUrl || obj.picture || obj.photo || obj.head_url;
      if (!out.name && typeof n === 'string') out.name = n;
      if (!out.avatar && typeof a === 'string') out.avatar = a;
      if (!out.uid && (n || a || obj.email || obj.phone || obj.mobile)) {
        var id = obj.id || obj.user_id || obj.userId || obj.uid || obj.account_id;
        if (typeof id === 'string' || typeof id === 'number') out.uid = String(id);
      }
      ['user','data','info','profile','account','value'].forEach(function (k) {
        if (obj && obj[k] && typeof obj[k] === 'object') pick(obj[k], depth + 1);
      });
    }
    try {
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i) || '';
        if (!/user|profile|account|avatar|nick/i.test(k)) continue;
        var v = localStorage.getItem(k);
        try { pick(JSON.parse(v), 0); } catch (e) {}
      }
    } catch (e) {}
    if (!out.avatar || !out.name) {
      try {
        var img = document.querySelector('img[class*=avatar],img[alt*=avatar],img[class*=Avatar]');
        if (img && !out.avatar) out.avatar = img.src || '';
        var node = document.querySelector('[class*=nickname],[class*=Nickname],[class*=userName]');
        if (node && !out.name) out.name = (node.textContent || '').trim();
      } catch (e) {}
    }
    return out;
  }
  var p = readProfile();
  return { token: readToken(), name: p.name || '', avatar: p.avatar || '', uid: p.uid || '', ready: document.readyState };
})()`

func emitDsLoginResult(payload map[string]any) {
	emitNativeCall("__dsDsLogin", payload)
}

// closeActiveDsLogin 关闭正在进行的 DS 登录窗口，由登录轮询循环回传取消结果。
func closeActiveDsLogin() bool {
	dsLoginState.mu.Lock()
	win := dsLoginState.win
	active := dsLoginState.active
	dsLoginState.mu.Unlock()
	if !active || win == nil || win.IsDestroyed() {
		return false
	}
	win.Close()
	return true
}

func dsAbsoluteAvatar(raw string) string {
	raw = strings.TrimSpace(raw)
	switch {
	case strings.HasPrefix(raw, "//"):
		return "https:" + raw
	case strings.HasPrefix(raw, "/"):
		return dsChatBase + raw
	default:
		return raw
	}
}

func dsFetchProfile(token string) (name, avatar, uid string) {
	raw, err := dsRequestJSON(dsChatBase+"/api/v0/users/current", "GET", dsClientHeaders(token), nil)
	if err != nil {
		return "", "", ""
	}
	biz, err := dsUnwrapBiz(raw)
	if err != nil {
		return "", "", ""
	}
	profile := asMap(biz["id_profile"])
	if profile == nil {
		if list := asList(biz["id_profiles"]); len(list) > 0 {
			profile = asMap(list[0])
		}
	}
	if profile != nil {
		name = strings.TrimSpace(dsStr(profile, "name"))
		avatar = strings.TrimSpace(dsStr(profile, "picture"))
	}
	uid = strings.TrimSpace(dsStr(biz, "id"))
	return name, avatar, uid
}

func dsValidateToken(token string) bool {
	raw, err := dsRequestJSON(dsChatBase+"/api/v0/chat_session/fetch_page?lte_cursor.pinned=false", "GET", dsClientHeaders(token), nil)
	if err != nil {
		return false
	}
	_, err = dsUnwrapBiz(raw)
	return err == nil
}

func (s *accountStore) LoginDs(accountID string) {
	dsLoginState.mu.Lock()
	dsLoginState.generation++
	generation := dsLoginState.generation
	dsLoginState.mu.Unlock()
	go func() {
		isCurrent := func() bool {
			dsLoginState.mu.Lock()
			defer dsLoginState.mu.Unlock()
			return dsLoginState.generation == generation
		}
		if !isCurrent() {
			return
		}
		cancelPrevious := func() {
			dsLoginState.mu.Lock()
			if dsLoginState.win != nil && !dsLoginState.win.IsDestroyed() {
				dsLoginState.win.Close()
			}
			dsLoginState.win = nil
			dsLoginState.active = false
			dsLoginState.mu.Unlock()
		}
		cancelPrevious()
		if !isCurrent() {
			return
		}
		_ = mygo.Cookies.Clear()

		win := mygo.NewWindow(mygo.WindowOptions{
			Title:     appText("登录 DS 账号", "Sign in to DS account"),
			Hidden:    true,
			Width:     480,
			Height:    760,
			MinWidth:  340,
			MinHeight: 520,
			URL:       dsChatBase + "/",
			Page: mygo.PageOptions{
				BackgroundThrottling: mygo.ThrottlingOff,
				PreloadScript:        `(function(){try{localStorage.clear();sessionStorage.clear();}catch(e){}})();` + dsLocalePreloadScript(appLocaleTag()),
			},
		})
		// 手机上压入主窗口的导航栈：原生标题栏带返回箭头，再补一个「退出」按钮；
		// 桌面端 Push 会直接作为独立窗口显示（自带关闭按钮）。
		if parent := appWindow; parent != nil && !parent.IsDestroyed() {
			parent.Push(win)
			mygo.SetBarItems(win, mygo.BarItem{
				Title: appText("退出", "Exit"),
				OnClick: func() {
					if win != nil && !win.IsDestroyed() {
						win.Close()
					}
				},
			})
		} else {
			win.Show()
		}
		dsLoginState.mu.Lock()
		if dsLoginState.generation != generation {
			dsLoginState.mu.Unlock()
			if !win.IsDestroyed() {
				win.Close()
			}
			return
		}
		dsLoginState.win = win
		dsLoginState.active = true
		dsLoginState.mu.Unlock()

		finish := func(result map[string]any, closeWindow bool, emit bool) {
			dsLoginState.mu.Lock()
			current := dsLoginState.generation == generation
			if current && dsLoginState.win == win {
				dsLoginState.win = nil
				dsLoginState.active = false
			}
			dsLoginState.mu.Unlock()
			if closeWindow && win != nil && !win.IsDestroyed() {
				win.Close()
			}
			if emit && current {
				emitDsLoginResult(result)
			}
		}

		lastChecked := ""
		storageCleared := false
		deadline := time.Now().Add(10 * time.Minute)
		for time.Now().Before(deadline) {
			time.Sleep(1200 * time.Millisecond)
			if !isCurrent() {
				return
			}
			if win == nil || win.IsDestroyed() {
				dsLoginState.mu.Lock()
				current := dsLoginState.generation == generation
				stillActive := current && dsLoginState.active && dsLoginState.win == win
				if stillActive {
					dsLoginState.active = false
					dsLoginState.win = nil
				}
				dsLoginState.mu.Unlock()
				if !current {
					return
				}
				if stillActive {
					emitDsLoginResult(map[string]any{"ok": false, "error": appText("已取消", "Cancelled")})
				}
				return
			}
			page := win.Page()
			if page == nil {
				continue
			}
			if !storageCleared {
				ctx0, cancel0 := context.WithTimeout(context.Background(), 3*time.Second)
				locVal, locErr := page.EvalContext(ctx0, "location.href")
				cancel0()
				if locErr == nil {
					if loc, _ := locVal.(string); strings.HasPrefix(loc, dsChatBase) {
						storageCleared = true
						ctxClear, cancelClear := context.WithTimeout(context.Background(), 3*time.Second)
						_, _ = page.EvalContext(ctxClear, "(function(){try{if(localStorage.length>0||sessionStorage.length>0){localStorage.clear();sessionStorage.clear();location.reload();return true;}}catch(e){}return false;})()")
						cancelClear()
						continue
					}
				}
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			val, err := page.EvalContext(ctx, dsLoginPollScript)
			cancel()
			if err != nil {
				continue
			}
			info, ok := val.(map[string]any)
			if !ok {
				continue
			}
			token := strings.TrimSpace(textVal(info["token"]))
			if len(token) <= 20 || token == lastChecked {
				continue
			}
			if !dsValidateToken(token) {
				continue
			}
			lastChecked = token
			name := strings.TrimSpace(textVal(info["name"]))
			avatar := strings.TrimSpace(textVal(info["avatar"]))
			uid := strings.TrimSpace(textVal(info["uid"]))
			apiName, apiAvatar, apiUID := dsFetchProfile(token)
			if apiName != "" {
				name = apiName
			}
			if apiAvatar != "" {
				avatar = apiAvatar
			}
			if apiUID != "" {
				uid = apiUID
			}
			if name == "" {
				name = appText("DS 网页账号", "DS Web Account")
			}
			avatar = dsAbsoluteAvatar(avatar)

			dsLoginState.mu.Lock()
			if dsLoginState.generation != generation {
				dsLoginState.mu.Unlock()
				return
			}
			var rawResult string
			if strings.TrimSpace(accountID) != "" {
				rawResult = s.UpdateDsToken(accountID, token, name, avatar, uid)
			} else {
				rawResult = s.AddDs(name, token, avatar, uid)
			}
			var parsed map[string]any
			if err := json.Unmarshal([]byte(rawResult), &parsed); err != nil {
				parsed = map[string]any{"ok": false, "error": appText("账号保存失败", "Failed to save account")}
			}
			current := dsLoginState.generation == generation
			if current && dsLoginState.win == win {
				dsLoginState.win = nil
				dsLoginState.active = false
			}
			dsLoginState.mu.Unlock()
			if !current {
				return
			}
			if win != nil && !win.IsDestroyed() {
				win.Close()
			}
			emitDsLoginResult(parsed)
			return
		}
		finish(map[string]any{"ok": false, "error": appText("登录超时", "Sign-in timed out")}, true, true)
	}()
}
