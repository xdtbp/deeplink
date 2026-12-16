package com.dschat.app

import android.annotation.SuppressLint
import android.content.Context
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject

/**
 * 隐藏的 DS 网页聊天引擎。
 *
 * 在 chat.deepseek.com 同源 WebView 里执行 PoW 与 SSE（见 assets/dsweb-chat.js），
 * 原生只负责取账号 token、转发事件，不把 token 写进页面存储。
 */
class DsWebEngine(
    private val context: Context,
    root: ViewGroup,
    private val tokenOf: (String) -> String,
    private val onMeta: (String, String) -> Unit,
    private val onDelta: (String, String, String) -> Unit,
    private val onSearch: (String, String) -> Unit,
    private val onDone: (String, Int) -> Unit,
    private val onError: (String, String) -> Unit,
    private val onUploaded: (String, String) -> Unit,
    private val onUploadError: (String, String) -> Unit,
    private val onDownloaded: (String, String, String) -> Unit,
    private val onDownloadError: (String, String) -> Unit,
) {
    private val webView = WebView(context)
    /** 队列里区分「重新生成」的脚本前缀（与 __upload__ 同样只在原生侧使用） */
    private val REGEN_PREFIX = "__dsWebRegenerate__"
    private var ready = false
    private val pending = mutableListOf<String>()
    private val pendingDownloads = mutableListOf<Pair<String, String>>()
    private val script: String = context.assets.open("dsweb-chat.js").bufferedReader().use { it.readText() }

    init {
        webView.settings.javaScriptEnabled = true
        webView.settings.domStorageEnabled = true
        webView.settings.databaseEnabled = true
        webView.settings.userAgentString =
            "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) " +
                "Chrome/131.0.0.0 Mobile Safari/537.36 deeplink-app"
        webView.alpha = 0.01f
        webView.isFocusable = false
        webView.isClickable = false
        installLocaleScript()
        webView.addJavascriptInterface(Bridge(), "AndroidDsChat")
        webView.webChromeClient = WebChromeClient()
        webView.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                // 老版本 WebView 不支持文档开始脚本时，在注入聊天脚本前补设浏览器语言
                try {
                    view?.evaluateJavascript(localeBootstrapScript(deepseekLanguage()), null)
                } catch (_: Exception) {
                }
                view?.evaluateJavascript(script) {
                    ready = true
                    val queue = pending.toList()
                    pending.clear()
                    queue.forEach { item ->
                        when {
                            item.startsWith("__upload__") -> {
                                val payload = item.removePrefix("__upload__")
                                webView.evaluateJavascript(
                                    "window.__dsWebUpload && window.__dsWebUpload($payload)",
                                    null,
                                )
                            }

                            item.startsWith(REGEN_PREFIX) -> {
                                val payload = item.removePrefix(REGEN_PREFIX)
                                webView.evaluateJavascript(
                                    "window.__dsWebRegenerate && window.__dsWebRegenerate($payload)",
                                    null,
                                )
                            }

                            else -> run(item)
                        }
                    }
                    val downloads = pendingDownloads.toList()
                    pendingDownloads.clear()
                    downloads.forEach { (url, id) -> evaluateDownload(url, id) }
                }
            }
        }
        root.addView(
            webView,
            ViewGroup.LayoutParams(1, 1),
        )
        webView.loadUrl("https://chat.deepseek.com/")
    }

    private fun savedLocale(): String =
        context.getSharedPreferences("ds_settings", Context.MODE_PRIVATE)
            .getString("web_locale", "")
            .orEmpty()

    private fun deepseekLanguage(locale: String = savedLocale()): String =
        if (locale.startsWith("en", ignoreCase = true)) "en-US" else "zh-CN"

    private fun localeBootstrapScript(lang: String): String =
        "(function(){try{" +
            "window.__dsClientLocale=" + JSONObject.quote(lang) + ";" +
            "Object.defineProperty(navigator,'language',{configurable:true,get:function(){return window.__dsClientLocale||" + JSONObject.quote(lang) + ";}});" +
            "Object.defineProperty(navigator,'languages',{configurable:true,get:function(){return [window.__dsClientLocale||" + JSONObject.quote(lang) + "];}});" +
            "}catch(e){}})();"

    private fun installLocaleScript() {
        val lang = deepseekLanguage()
        val localeScript = localeBootstrapScript(lang)
        try {
            if (androidx.webkit.WebViewFeature.isFeatureSupported(
                    androidx.webkit.WebViewFeature.DOCUMENT_START_SCRIPT
                )
            ) {
                androidx.webkit.WebViewCompat.addDocumentStartJavaScript(
                    webView,
                    localeScript,
                    setOf("https://chat.deepseek.com"),
                )
            }
        } catch (_: Exception) {
        }
    }

    /** 界面语言切换后同步隐藏 WebView 的浏览器语言，让官方接口按当前语言返回文案 */
    fun updateLocale(locale: String) {
        val lang = deepseekLanguage(locale)
        webView.post {
            try {
                webView.evaluateJavascript(
                    "(function(){try{window.__dsClientLocale=" + JSONObject.quote(lang) + ";}catch(e){}})()",
                    null,
                )
            } catch (_: Exception) {
            }
        }
    }

    fun start(
        requestId: String,
        accountId: String,
        sessionId: String,
        prompt: String,
        thinking: Boolean,
        search: Boolean,
        refFileIds: String,
    ) {
        val token = tokenOf(accountId)
        if (token.isBlank()) {
            onError(requestId, "DS 登录已失效，请在接口管理里重新登录")
            return
        }
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("token", token)
            .put("sessionId", sessionId)
            .put("prompt", prompt)
            .put("thinking", thinking)
            .put("search", search)
            .put("refFileIds", org.json.JSONArray(refFileIds.ifBlank { "[]" }))
            .toString()
        webView.post {
            if (!ready) {
                pending.add(payload)
            } else {
                run(payload)
            }
        }
    }

    /**
     * 官方「重新生成」：替换同一提问下的回答，旧分支由官方保留。
     * chatMessageId 是要重新生成的那条回答，parentMessageId 是它对应的提问。
     */
    fun regenerate(
        requestId: String,
        accountId: String,
        sessionId: String,
        chatMessageId: String,
        parentMessageId: String,
        thinking: Boolean,
        search: Boolean,
    ) {
        val token = tokenOf(accountId)
        if (token.isBlank()) {
            onError(requestId, "DS 登录已失效，请在接口管理里重新登录")
            return
        }
        if (sessionId.isBlank() || chatMessageId.isBlank()) {
            onError(requestId, "没有可重新生成的回答")
            return
        }
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("token", token)
            .put("sessionId", sessionId)
            .put("chatMessageId", chatMessageId)
            .put(
                "parentMessageId",
                if (parentMessageId.isBlank()) JSONObject.NULL else parentMessageId,
            )
            .put("thinking", thinking)
            .put("search", search)
            .toString()
        webView.post {
            if (!ready) {
                pending.add("$REGEN_PREFIX$payload")
            } else {
                webView.evaluateJavascript(
                    "window.__dsWebRegenerate && window.__dsWebRegenerate($payload)",
                    null,
                )
            }
        }
    }

    /** 编辑提问并重新生成：官方 edit_message 会从该提问起建立新分支 */
    fun edit(
        requestId: String,
        accountId: String,
        sessionId: String,
        messageId: String,
        prompt: String,
        thinking: Boolean,
        search: Boolean,
    ) {
        val token = tokenOf(accountId)
        if (token.isBlank()) {
            onError(requestId, "DS 登录已失效，请在接口管理里重新登录")
            return
        }
        if (sessionId.isBlank() || messageId.isBlank() || prompt.isBlank()) {
            onError(requestId, "没有可修改的消息")
            return
        }
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("token", token)
            .put("sessionId", sessionId)
            .put("chatMessageId", messageId)
            .put("prompt", prompt)
            .put("thinking", thinking)
            .put("search", search)
            .toString()
        webView.post {
            if (!ready) {
                pending.add("__edit__$payload")
            } else {
                webView.evaluateJavascript(
                    "window.__dsWebEdit && window.__dsWebEdit($payload)",
                    null,
                )
            }
        }
    }

    fun upload(
        requestId: String,
        accountId: String,
        base64: String,
        name: String,
        mime: String,
    ) {        val token = tokenOf(accountId)
        if (token.isBlank()) {
            onUploadError(requestId, "DS 登录已失效，请在接口管理里重新登录")
            return
        }
        val payload = JSONObject()
            .put("requestId", requestId)
            .put("token", token)
            .put("base64", base64)
            .put("name", name)
            .put("mime", mime)
            .toString()
        webView.post {
            if (!ready) {
                pending.add("__upload__$payload")
            } else {
                webView.evaluateJavascript(
                    "window.__dsWebUpload && window.__dsWebUpload($payload)",
                    null,
                )
            }
        }
    }

    fun download(url: String, requestId: String) {
        if (url.isBlank()) {
            onDownloadError(requestId, "附件地址为空")
            return
        }
        webView.post {
            if (!ready) {
                pendingDownloads.add(url to requestId)
            } else {
                evaluateDownload(url, requestId)
            }
        }
    }

    private fun evaluateDownload(url: String, requestId: String) {
        val script = """
            (function(){
              var rid = ${JSONObject.quote(requestId)};
              fetch(${JSONObject.quote(url)}).then(function(r){
                if (!r.ok) throw new Error('HTTP ' + r.status);
                return r.blob();
              }).then(function(blob){
                if (blob.size > 24 * 1024 * 1024) throw new Error('附件过大');
                var reader = new FileReader();
                reader.onload = function(){
                  var text = String(reader.result || '');
                  var comma = text.indexOf(',');
                  AndroidDsChat.onDownloaded(rid, comma >= 0 ? text.slice(comma + 1) : '', blob.type || '');
                };
                reader.onerror = function(){ AndroidDsChat.onDownloadError(rid, '读取附件失败'); };
                reader.readAsDataURL(blob);
              }).catch(function(e){
                AndroidDsChat.onDownloadError(rid, String(e && e.message || e));
              });
            })()
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    fun stop(requestId: String) {
        webView.post {
            if (ready) {
                webView.evaluateJavascript(
                    "window.__dsWebChatStop && window.__dsWebChatStop(${JSONObject.quote(requestId)})",
                    null,
                )
            }
        }
    }

    fun clearCache() {
        webView.post {
            try {
                webView.clearCache(true)
            } catch (_: Exception) {
            }
        }
    }

    private fun run(payload: String) {
        webView.evaluateJavascript("window.__dsWebChat && window.__dsWebChat($payload)", null)
    }

    @SuppressLint("JavascriptInterface")
    inner class Bridge {
        @JavascriptInterface
        fun onMeta(requestId: String, sessionId: String) {
            this@DsWebEngine.onMeta(requestId, sessionId)
        }

        @JavascriptInterface
        fun onDelta(requestId: String, kind: String, text: String) {
            this@DsWebEngine.onDelta(requestId, kind, text)
        }

        @JavascriptInterface
        fun onSearch(requestId: String, fragment: String) {
            this@DsWebEngine.onSearch(requestId, fragment)
        }

        @JavascriptInterface
        fun onDone(requestId: String, usage: Int) {
            this@DsWebEngine.onDone(requestId, usage)
        }

        @JavascriptInterface
        fun onError(requestId: String, message: String) {
            this@DsWebEngine.onError(requestId, message)
        }

        @JavascriptInterface
        fun onUploaded(requestId: String, fileId: String) {
            this@DsWebEngine.onUploaded(requestId, fileId)
        }

        @JavascriptInterface
        fun onUploadError(requestId: String, message: String) {
            this@DsWebEngine.onUploadError(requestId, message)
        }

        @JavascriptInterface
        fun onDownloaded(requestId: String, base64: String, mime: String) {
            this@DsWebEngine.onDownloaded(requestId, base64, mime)
        }

        @JavascriptInterface
        fun onDownloadError(requestId: String, message: String) {
            this@DsWebEngine.onDownloadError(requestId, message)
        }
    }
}
