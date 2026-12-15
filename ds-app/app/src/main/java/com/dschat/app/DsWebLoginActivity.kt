package com.dschat.app

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

/**
 * 在 App 内登录 DeepSeek 网页版，校验 userToken 有效后返回。
 *
 * 每次登录都清掉 chat.deepseek.com 的 Cookie 与 localStorage 再打开，
 * 避免旧账号数据把新登录抵掉、或在接口管理里生成重复账号。
 * 登录成功后顺带读取昵称与头像，交给 LocalAccounts 自动命名。
 */
class DsWebLoginActivity : Activity() {
    companion object {
        const val EXTRA_TOKEN = "token"
        const val EXTRA_NAME = "name"
        const val EXTRA_AVATAR = "avatar"
        const val EXTRA_UID = "uid"
    }

    private lateinit var webView: WebView
    private val handler = Handler(Looper.getMainLooper())
    private var polling = false
    private var finished = false
    private var validating = false
    private var lastChecked = ""
    private var storageCleared = false
    private var loaded = false

    private val poll = object : Runnable {
        override fun run() {
            if (!polling || finished) return
            if (validating) {
                handler.postDelayed(this, 1500)
                return
            }
            webView.evaluateJavascript(
                """
                (function(){
                  function readToken(){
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
                  function pick(obj, out, depth){
                    if (!obj || typeof obj !== 'object' || depth > 3) return;
                    var n = obj.name || obj.nickname || obj.nick_name || obj.display_name || obj.displayName || obj.user_name || obj.username;
                    var a = obj.avatar || obj.avatar_url || obj.avatarUrl || obj.picture || obj.photo || obj.head_url;
                    if (!out.name && typeof n === 'string') out.name = n;
                    if (!out.avatar && typeof a === 'string') out.avatar = a;
                    if (!out.uid && (n || a || obj.email || obj.phone || obj.mobile)) {
                      var id = obj.id || obj.user_id || obj.userId || obj.uid || obj.account_id;
                      if (typeof id === 'string' || typeof id === 'number') out.uid = String(id);
                    }
                    ['user','data','info','profile','account','value'].forEach(function(k){
                      if (obj && obj[k] && typeof obj[k] === 'object') pick(obj[k], out, depth + 1);
                    });
                  }
                  function readProfile(){
                    var out = { name: '', avatar: '', uid: '' };
                    function pick2(obj){
                      pick(obj, out, 0);
                    }
                    try {
                      for (var i = 0; i < localStorage.length; i++) {
                        var k = localStorage.key(i) || '';
                        if (!/user|profile|account|avatar|nick/i.test(k)) continue;
                        var v = localStorage.getItem(k);
                        try { pick2(JSON.parse(v)); } catch (e) {}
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
                    return { name: out.name || '', avatar: out.avatar || '', uid: out.uid || '' };
                  }
                  var p = readProfile();
                  return { token: readToken(), name: p.name, avatar: p.avatar, uid: p.uid };
                })()
                """.trimIndent()
            ) { value ->
                if (finished || value.isNullOrBlank() || value == "null") return@evaluateJavascript
                val info = try {
                    JSONObject(value)
                } catch (_: Exception) {
                    null
                } ?: return@evaluateJavascript
                val token = info.optString("token").trim()
                if (token.length > 20 && token != lastChecked && !finished) {
                    lastChecked = token
                    validating = true
                    validateToken(token)
                }
            }
            handler.postDelayed(this, 1500)
        }
    }

    inner class LoginBridge {
        @JavascriptInterface
        fun onLogin(token: String, ok: Boolean, name: String, avatar: String, uid: String) {
            runOnUiThread {
                validating = false
                if (finished) return@runOnUiThread
                if (ok) {
                    finishWith(token, name, avatar, uid)
                } else {
                    Toast.makeText(
                        this@DsWebLoginActivity,
                        "网页登录已失效，请在页面里重新登录",
                        Toast.LENGTH_SHORT,
                    ).show()
                }
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android 15 强制 edge-to-edge：显式吃 status bar inset，给页头留出空间
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.rgb(250, 250, 250)
        @Suppress("DEPRECATION")
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.WHITE)
        }
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(16, 12, 16, 12)
            setBackgroundColor(Color.rgb(250, 250, 250))
        }
        header.addView(
            TextView(this).apply {
                text = "登录 DeepSeek 网页账号"
                textSize = 16f
                setTextColor(Color.rgb(23, 23, 23))
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            }
        )
        header.addView(
            Button(this).apply {
                text = "取消"
                setOnClickListener { cancelLogin() }
            }
        )
        root.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            val savedLocale = getSharedPreferences("ds_settings", MODE_PRIVATE)
                .getString("web_locale", "") ?: ""
            val deepseekLang = if (savedLocale.startsWith("en")) "en-US" else "zh-CN"
            val localeScript = "(function(){try{" +
                "Object.defineProperty(navigator,'language',{get:function(){return '$deepseekLang'}});" +
                "Object.defineProperty(navigator,'languages',{get:function(){return ['$deepseekLang'];}});" +
                "}catch(e){}})();"
            try {
                if (androidx.webkit.WebViewFeature.isFeatureSupported(
                        androidx.webkit.WebViewFeature.DOCUMENT_START_SCRIPT
                    )
                ) {
                    androidx.webkit.WebViewCompat.addDocumentStartJavaScript(
                        this,
                        localeScript,
                        setOf("https://chat.deepseek.com")
                    )
                }
            } catch (_: Exception) {
            }
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    if (!storageCleared && url?.contains("chat.deepseek.com") == true) {
                        // 先清掉旧账号残留的登录态，再 reload 一次，保证是全新的登录流程
                        storageCleared = true
                        view?.evaluateJavascript(
                            "(function(){try{localStorage.clear();sessionStorage.clear();}catch(e){}})()"
                        ) {
                            view?.reload()
                        }
                        return
                    }
                    if (!storageCleared) {
                        return
                    }
                    if (!polling && !finished) {
                        polling = true
                        handler.postDelayed(poll, 800)
                    }
                }
            }
            webChromeClient = WebChromeClient()
            addJavascriptInterface(LoginBridge(), "AndroidDsLogin")
        }
        root.addView(webView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        val extraTop = (8 * resources.displayMetrics.density).toInt()
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val top = insets.getInsets(WindowInsetsCompat.Type.statusBars()).top
            view.setPadding(0, top + extraTop, 0, 0)
            insets
        }
        ViewCompat.requestApplyInsets(root)

        // 清 Cookie 后再加载；回调异常时用定时器兜底，避免一直白屏
        val cookies = CookieManager.getInstance()
        cookies.removeAllCookies {
            runOnUiThread {
                cookies.flush()
                loadFresh()
            }
        }
        handler.postDelayed({
            if (!loaded && !finished) {
                loadFresh()
            }
        }, 800)
    }

    private fun loadFresh() {
        if (loaded || finished) return
        loaded = true
        webView.clearCache(true)
        webView.clearHistory()
        val savedLocale = getSharedPreferences("ds_settings", MODE_PRIVATE)
            .getString("web_locale", "") ?: ""
        val accept = if (savedLocale.startsWith("en")) "en-US,en;q=0.9" else "zh-CN,zh;q=0.9"
        webView.loadUrl("https://chat.deepseek.com/", mapOf("Accept-Language" to accept))
    }

    /** 用同一 WebView（同源）实际请求一次列表，确认 token 可用，并顺手读取资料 */
    private fun validateToken(token: String) {
        val escaped = JSONObject.quote(token)
        webView.evaluateJavascript(
            """
            (function(){
              function readProfile(){
                var out = { name: '', avatar: '', uid: '' };
                function pick(obj, depth){
                  if (!obj || typeof obj !== 'object' || depth > 3) return;
                  var n = obj.name || obj.nickname || obj.nick_name || obj.display_name || obj.displayName || obj.user_name || obj.username;
                  var a = obj.avatar || obj.avatar_url || obj.avatarUrl || obj.picture || obj.photo || obj.head_url;
                  if (!out.name && typeof n === 'string') out.name = n;
                  if (!out.avatar && typeof a === 'string') out.avatar = a;
                  if (!out.uid && (n || a || obj.email || obj.phone || obj.mobile)) {
                    var id = obj.id || obj.user_id || obj.userId || obj.uid || obj.account_id;
                    if (typeof id === 'string' || typeof id === 'number') out.uid = String(id);
                  }
                  ['user','data','info','profile','account','value'].forEach(function(k){
                    if (obj && obj[k] && typeof obj[k] === 'object') pick(obj[k], depth + 1);
                  });
                }
                try {
                  for (var i = 0; i < localStorage.length; i++) {
                    var k = localStorage.key(i) || '';
                    if (!/user|profile|account|avatar|nick/i.test(k)) continue;
                    try { pick(JSON.parse(localStorage.getItem(k)), 0); } catch (e) {}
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
                return { name: out.name || '', avatar: out.avatar || '', uid: out.uid || '' };
              }
              fetch('https://chat.deepseek.com/api/v0/chat_session/fetch_page?lte_cursor.pinned=false', {
                headers: { authorization: 'Bearer ' + $escaped, accept: 'application/json' }
              }).then(function(r){ return r.text(); }).then(function(text){
                var ok = false;
                try { var j = JSON.parse(text); ok = j && j.code === 0; } catch (e) {}
                var tries = 0;
                function report(){
                  var p = readProfile();
                  if ((p.name && p.avatar) || tries >= 3) {
                    AndroidDsLogin.onLogin($escaped, ok, p.name, p.avatar, p.uid);
                    return;
                  }
                  tries++;
                  setTimeout(report, 700);
                }
                setTimeout(report, 600);
              }).catch(function(){ AndroidDsLogin.onLogin($escaped, false, '', '', ''); });
            })()
            """.trimIndent(),
            null,
        )
    }

    private fun finishWith(token: String, name: String, avatar: String, uid: String) {
        finished = true
        polling = false
        Toast.makeText(this, "登录成功", Toast.LENGTH_SHORT).show()
        val label = name.trim().ifBlank { "DS 网页账号" }
        val absoluteAvatar = when {
            avatar.startsWith("//") -> "https:$avatar"
            avatar.startsWith("/") -> "https://chat.deepseek.com$avatar"
            else -> avatar
        }
        setResult(
            RESULT_OK,
            Intent()
                .putExtra(EXTRA_TOKEN, token)
                .putExtra(EXTRA_NAME, label)
                .putExtra(EXTRA_AVATAR, absoluteAvatar.trim())
                .putExtra(EXTRA_UID, uid.trim())
        )
        finish()
    }

    private fun cancelLogin() {
        polling = false
        finished = true
        setResult(RESULT_CANCELED)
        finish()
    }

    override fun onBackPressed() {
        cancelLogin()
    }

    override fun onDestroy() {
        polling = false
        handler.removeCallbacksAndMessages(null)
        try {
            webView.stopLoading()
            webView.destroy()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }
}
