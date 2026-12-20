package com.dschat.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import org.json.JSONArray
import org.json.JSONObject
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.View
import android.view.WindowManager
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import java.io.File

/**
 * WebView 壳：加载打包在 assets/www 的 chat-demo 前端，
 * 并补齐 WebView 缺失的原生能力：
 *  - 系统栏 / 输入法内边距（内容不进入状态栏，输入框跟随键盘上移）
 *  - 文件、相机、相册选择与运行时权限
 *  - 返回键回退（先关网页弹层，再退出）
 *  - Harness 账号登录（OAuth PKCE + 头像昵称余额）
 *  - 字号缩放（WebView textZoom）与主题色同步
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var rootView: android.widget.FrameLayout
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    /** 等待系统麦克风权限结果的网页授权请求 */
    private var pendingMicRequest: PermissionRequest? = null
    /** 从系统分享面板收到的文件，复制完成后等待前端通过 FileBridge 取走 */
    private val pendingShareFiles = mutableListOf<JSONObject>()

    /** 手机模式 Enter=发送时，长按文本选择菜单显示“换行”项 */
    @Volatile
    private var composerNewlineActionEnabled = false
    @Volatile
    private var composerTextFocused = false
    private var composerInputActive = false

    /** 硬件键盘修饰键位掩码：1 Ctrl / 2 Shift / 4 Alt / 8 Meta */
    @Volatile
    private var hardwareModifiersMask = 0

    @Volatile
    private var cachedImePackage = ""
    @Volatile
    private var cachedImePackageAt = 0L

    /** 当前输入法包名：优先系统默认输入法设置，其次当前 IME 服务，避免切换输入法后读到旧值 */
    private fun currentInputMethodPackage(): String {
        val now = android.os.SystemClock.uptimeMillis()
        val cached = cachedImePackage
        if (cached.isNotEmpty() && now - cachedImePackageAt < 1000L) {
            return cached
        }
        var pkg = ""
        try {
            val id = android.provider.Settings.Secure.getString(
                contentResolver,
                android.provider.Settings.Secure.DEFAULT_INPUT_METHOD,
            )
            pkg = id?.substringBefore('/') ?: ""
        } catch (_: Exception) {
        }
        if (pkg.isEmpty()) {
            try {
                val imm = getSystemService(INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
                val info = if (Build.VERSION.SDK_INT >= 34) imm?.currentInputMethodInfo else null
                pkg = (info?.id ?: "").substringBefore('/')
            } catch (_: Exception) {
            }
        }
        cachedImePackage = pkg
        cachedImePackageAt = now
        return pkg
    }

    /** 微信输入法收到任何 Shift 都会切换中英文，需要由原生层区分单按 Shift 与 Shift 组合键 */
    private fun isWeChatInputMethod(): Boolean {
        val pkg = currentInputMethodPackage()
        return pkg.contains("wetype", ignoreCase = true) ||
            pkg.contains("wechat", ignoreCase = true) ||
            pkg.contains("wxinput", ignoreCase = true) ||
            pkg.contains("weixin", ignoreCase = true)
    }

    /** 微信 / 讯飞原生支持系统硬件按键路径，保留原始事件以维持大写字母等物理键盘语义 */
    private fun isNativeHardwareKeyIme(): Boolean {
        if (isWeChatInputMethod()) {
            return true
        }
        val pkg = currentInputMethodPackage()
        return pkg.contains("iflytek", ignoreCase = true) ||
            pkg.contains("flyime", ignoreCase = true)
    }

    /** 按键测试页开启时把原始硬件 KeyEvent 转发给网页，避免输入法激活后 DOM 收不到按键 */
    @Volatile
    private var keyTestActive = false
    @Volatile
    private var keyFloatActive = false
    private var lastForwardedKeyStamp = Long.MIN_VALUE
    private var imeAnchorValid = false
    private var imeAnchorX = 0f
    private var imeAnchorY = 0f
    private var imeAnchorTop = 0f
    private var imeAnchorBottom = 0f
    private var imeAnchorSelStart = 0
    private var imeAnchorSelEnd = 0
    private val imeAnchorHeartbeat = object : Runnable {
        override fun run() {
            if (!composerInputActive || !imeAnchorValid) {
                return
            }
            applyImeCursorAnchor()
            webView.postDelayed(this, 24)
        }
    }

    private fun applyImeCursorAnchor() {
        if (!imeAnchorValid || !composerInputActive || !::webView.isInitialized) {
            return
        }
        try {
            val loc = IntArray(2)
            webView.getLocationOnScreen(loc)
            val builder = android.view.inputmethod.CursorAnchorInfo.Builder()
            builder.setMatrix(android.graphics.Matrix())
            if (imeAnchorSelStart >= 0 && imeAnchorSelEnd >= imeAnchorSelStart) {
                builder.setSelectionRange(imeAnchorSelStart, imeAnchorSelEnd)
            }
            builder.setInsertionMarkerLocation(
                loc[0] + imeAnchorX,
                loc[1] + imeAnchorY,
                loc[1] + imeAnchorTop,
                loc[1] + imeAnchorBottom,
                1,
            )
            val imm = getSystemService(INPUT_METHOD_SERVICE) as? android.view.inputmethod.InputMethodManager
            imm?.updateCursorAnchorInfo(webView, builder.build())
        } catch (_: Exception) {
        }
    }


    /** 引导页逐项申请时，记录当前等待结果的权限名 */
    private var pendingAppPermission: String? = null

    /** 防止返回被连点触发两次 finish */
    @Volatile
    private var backPending = false

    /** 原生录音（AudioRecord）：不依赖 WebView 的 getUserMedia，真机更稳 */
    private var audioRecord: android.media.AudioRecord? = null
    private var recordThread: Thread? = null
    private var recordPcm: File? = null
    @Volatile
    private var recording = false
    private var recordStartedAt = 0L
    private var cameraPhotoUri: Uri? = null
    private var cameraPhotoFile: File? = null

    private var updateApkFile: File? = null
    @Volatile
    private var updateDownloading = false
    private var pendingInstallFile: File? = null

    private lateinit var auth: DshAuth
    private lateinit var localAccounts: LocalAccounts
    private var dsEngine: DsWebEngine? = null
    private val localAsr: LocalAsr by lazy {
        val asr = LocalAsr(this) { json ->
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__dsLocalAsrStatus && window.__dsLocalAsrStatus($json)",
                    null
                )
            }
        }
        asr.setResultSink { json ->
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__dsLocalAsrResult && window.__dsLocalAsrResult($json)",
                    null
                )
            }
        }
        asr
    }
    private var pendingDsAccountId = ""
    private var pendingDshAdd = false
    private var lastImeBottom = -1

    /**
     * 原生侧运行日志（环形缓冲）：页面加载、权限、文件选择、账号、录音、异常等。
     * 前端导出日志时通过 AndroidApp.logDump() 取走，和网页日志拼成一个文件。
     * 只记事件与状态，不记账号、令牌、文件名等个人信息。
     */
    private val nativeLogs = ArrayDeque<String>()
    private val logLock = Any()
    private val logTimeFormat = java.text.SimpleDateFormat("MM-dd HH:mm:ss.SSS", java.util.Locale.US)

    private fun record(tag: String, message: String) {
        val line = synchronized(logLock) {
            "${logTimeFormat.format(java.util.Date())} [$tag] ${scrub(message).take(600)}"
        }
        synchronized(logLock) {
            if (nativeLogs.size >= NATIVE_LOG_MAX) {
                nativeLogs.removeFirst()
            }
            nativeLogs.addLast(line)
        }
    }

    /** 原生日志的兜底脱敏：万一消息里带了密钥、邮箱、手机号也不落盘 */
    private fun scrub(text: String): String = text
        .replace(Regex("\\b(sk|pk|ak|rk)-[A-Za-z0-9_-]{6,}"), "***")
        .replace(Regex("\\b(Bearer|Basic)\\s+\\S{6,}"), "$1 ***")
        .replace(Regex("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"), "***@***")
        .replace(Regex("\\b1[3-9]\\d{9}\\b"), "1*********")
        .replace(Regex("data:[a-z/+.-]+;base64,[A-Za-z0-9+/=]+", RegexOption.IGNORE_CASE), "[data-url]")
        .replace('\n', ' ')

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // WebView 调试默认关闭，由「设置 → 关于软件 → WebView 调试」显式打开
        WebView.setWebContentsDebuggingEnabled(
            getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_WEBVIEW_DEBUG, false),
        )
        // 导入/语音会在 files/shared 留下大文件，启动时清掉上一次的残留
        cleanupSharedTemps()

        // 自己处理系统栏与输入法内边距，保证内容不会被状态栏或键盘遮挡
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)

        webView = DsWebView(this)
        try {
            // 提高当前窗口 WebView 渲染进程优先级，减少切换会话/流式渲染时的掉帧
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        } catch (_: Throwable) {
        }
        // 启动瞬间跟随上次主题（没有记录时跟随系统），别再铺一层白（暗色下会像闪光弹）
        val nightMode =
            resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK
        val systemDark = nightMode == android.content.res.Configuration.UI_MODE_NIGHT_YES
        val startDark = getSharedPreferences(PREFS, MODE_PRIVATE)
            .getBoolean(KEY_LAST_DARK, systemDark)
        val startColor =
            if (startDark) {
                Color.parseColor("#151517")
            } else {
                Color.WHITE
            }
        webView.setBackgroundColor(startColor)
        window.setBackgroundDrawable(android.graphics.drawable.ColorDrawable(startColor))
        // WebView 的渲染表面会忽略自身 padding，必须由父容器限制它的实际尺寸，
        // 视口才会真正收缩（状态栏、输入法都是靠这个避让的）。
        val root = android.widget.FrameLayout(this)
        root.setBackgroundColor(startColor)
        rootView = root
        root.addView(
            webView,
            android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(root)

        applyWindowInsets(root)

        auth = DshAuth(
            this,
            { json -> emitAuth(json) },
            { url ->
                runOnUiThread {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Exception) {
                    }
                }
            },
        )
        localAccounts = LocalAccounts(
            this,
            { event, json -> emitLocalEvent(event, json) },
            { tag, message -> record(tag, message) },
        )

        webView.addJavascriptInterface(MediaBridge(), "AndroidMedia")
        webView.addJavascriptInterface(ThemeBridge(), "AndroidTheme")
        webView.addJavascriptInterface(AuthBridge(), "AndroidAuth")
        webView.addJavascriptInterface(LocalAccountsBridge(), "AndroidAccounts")
        webView.addJavascriptInterface(DsChatBridge(), "AndroidDsChat")
        webView.addJavascriptInterface(FileBridge(), "AndroidFile")
        webView.addJavascriptInterface(PowerBridge(), "AndroidPower")
        webView.addJavascriptInterface(VoiceBridge(), "AndroidVoice")
        webView.addJavascriptInterface(AppBridge(), "AndroidApp")
        normalizeLauncher()
        record(
            "app",
            "启动 version=${packageName} sdk=${Build.VERSION.SDK_INT} " +
                "device=${Build.MANUFACTURER} ${Build.MODEL} " +
                "debug=${getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_WEBVIEW_DEBUG, false)}",
        )

        // 注意顺序：路径前缀按注册顺序匹配，"/local/" 必须排在兜底的 "/" 之前
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/local/", SharedFileHandler())
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            javaScriptCanOpenWindowsAutomatically = false
            useWideViewPort = true
            loadWithOverviewMode = false
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            // 页面本身走 https://appassets 加载，用户自建中继可能只有 http：
            // 不放开混合内容的话，fetch 会在 1ms 内直接 Failed to fetch
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                val url = request.url
                // 站内资源自己处理，外链交给系统浏览器，避免把 App 变成通用浏览器
                if (url.host == "appassets.androidplatform.net") {
                    return false
                }
                record("webview", "打开外链 host=${url.host}")
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    true
                } catch (_: Exception) {
                    true
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                super.onPageFinished(view, url)
                record("webview", "页面加载完成")
                // 让前端启动时立刻拿到已缓存的账号信息
                view.evaluateJavascript(
                    "window.__dshAuth && window.__dshAuth(${auth.cached()})",
                    null
                )
                // 页面就绪后通知前端取走冷启动时收到的分享文件
                view.evaluateJavascript(
                    "window.__dsSharedFiles && window.__dsSharedFiles()",
                    null
                )
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: WebChromeClient.FileChooserParams,
            ): Boolean {
                record(
                    "file",
                    "打开文件选择器 capture=${fileChooserParams.isCaptureEnabled} " +
                        "mode=${fileChooserParams.mode} accept=${fileChooserParams.acceptTypes.joinToString(",")}",
                )
                fileCallback?.onReceiveValue(null)
                fileCallback = filePathCallback
                return try {
                    if (fileChooserParams.isCaptureEnabled && needsCamera()) {
                        // 拍照：系统相机 + FileProvider 输出全尺寸原图
                        val photo = createPhotoFile()
                        cameraPhotoFile = photo
                        cameraPhotoUri = FileProvider.getUriForFile(
                            this@MainActivity,
                            "$packageName.fileprovider",
                            photo,
                        )
                        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                            putExtra(MediaStore.EXTRA_OUTPUT, cameraPhotoUri)
                            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
                        }
                        startActivityForResult(intent, REQ_CAMERA)
                    } else {
                        // 纯图片场景优先走相册专用选择器，拿不到再退回自己构造的文档选择器
                        // （ACTION_GET_CONTENT 在部分机型上不接受多选，自己构造才能稳定多选）
                        val intent = galleryIntentFor(fileChooserParams)
                            ?: buildFilePickerIntent(fileChooserParams)
                        startActivityForResult(intent, REQ_FILE)
                    }
                    true
                } catch (e: Exception) {
                    fileCallback = null
                    false
                }
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                record("perm", "网页申请权限 ${request.resources.joinToString(",")}")
                val wantsMic = request.resources.any { it == PermissionRequest.RESOURCE_AUDIO_CAPTURE }
                if (wantsMic &&
                    ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.RECORD_AUDIO
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    // 先申请系统录音权限，用户同意后再放行网页的 getUserMedia
                    pendingMicRequest?.deny()
                    pendingMicRequest = request
                    ActivityCompat.requestPermissions(
                        this@MainActivity,
                        arrayOf(Manifest.permission.RECORD_AUDIO),
                        REQ_MIC
                    )
                    return
                }
                request.grant(request.resources)
            }

            /** WebView 内部的错误（未捕获异常、资源加载失败等）也记一笔，前端钩子拿不到这些 */
            override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
                if (consoleMessage.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    record(
                        "webview",
                        "console ${consoleMessage.message()} " +
                            "(${consoleMessage.sourceId()}:${consoleMessage.lineNumber()})",
                    )
                }
                return false
            }
        }

        // 用版本号打破 index.html 的缓存，升级后不会继续跑旧 JS；静态资源本身带内容哈希
        val assetVersion = try {
            val info = packageManager.getPackageInfo(packageName, 0)
            "${info.versionCode}-${info.lastUpdateTime}"
        } catch (_: Exception) {
            System.currentTimeMillis().toString()
        }
        webView.loadUrl("https://appassets.androidplatform.net/www/index.html?v=$assetVersion")
        if (savedInstanceState == null) {
            handleShareIntent(intent)
        }

        // 「导出历史」是 blob: 下载，WebView 自己不会处理，需要转成 base64 交给原生保存。
        // 必须分块传输：整包读成数组在百兆级历史上会直接把渲染进程 OOM 掉。
        webView.setDownloadListener { url, _, contentDisposition, _, _ ->
            if (url.startsWith("blob:")) {
                val name = org.json.JSONObject.quote(guessFileName(contentDisposition))
                val target = org.json.JSONObject.quote(url)
                webView.evaluateJavascript(
                    "(async()=>{try{" +
                        "const blob=await (await fetch($target)).blob();" +
                        "if(!AndroidFile.begin($name)){return;}" +
                        "const CH=512*1024;" +
                        "for(let i=0;i<blob.size;i+=CH){" +
                        "const buf=new Uint8Array(await blob.slice(i,i+CH).arrayBuffer());" +
                        "let s='';for(let j=0;j<buf.length;j+=0x8000){" +
                        "s+=String.fromCharCode.apply(null,buf.subarray(j,j+0x8000));}" +
                        "AndroidFile.append(btoa(s));}" +
                        "AndroidFile.end();" +
                        "}catch(e){AndroidFile.abort();}})()",
                    null
                )
            }
        }

    }

    /**
     * 统一桌面入口：只保留 LauncherDafeiyu（官方图标 + DeepSeek 名称），
     * 关闭历史别名 LauncherOfficial。旧版本升级上来时可能残留启用的别名，这里兜底一次。
     */
    private fun normalizeLauncher() {
        try {
            val pm = packageManager
            val keep = android.content.ComponentName(this, "$packageName.LauncherDafeiyu")
            val legacy = android.content.ComponentName(this, "$packageName.LauncherOfficial")
            pm.setComponentEnabledSetting(
                keep,
                android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED,
                android.content.pm.PackageManager.DONT_KILL_APP,
            )
            pm.setComponentEnabledSetting(
                legacy,
                android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                android.content.pm.PackageManager.DONT_KILL_APP,
            )
        } catch (_: Exception) {
        }
    }

    /** 引导页申请的三类权限映射到系统权限名 */
    private fun permissionOf(name: String): String? = when (name) {
        "mic" -> Manifest.permission.RECORD_AUDIO
        "camera" -> Manifest.permission.CAMERA
        "media" -> if (android.os.Build.VERSION.SDK_INT >= 33) {
            Manifest.permission.READ_MEDIA_IMAGES
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
        else -> null
    }

    /**
     * 内容区 = 窗口 - 状态栏/刘海 - max(导航栏, 输入法)。
     * 内边距加在父容器上，WebView 尺寸随之变化，页面按 100% 高度布局，
     * 输入框自然被顶到键盘上方。
     *
     * 例外：前端把 `adjustResize` 切成 `adjustNothing` 时（侧边栏搜索就要求键盘只覆盖、
     * 不挤压窗口），这里也不能再按 IME 加内边距，否则窗口不缩、内容照样被顶起来。
     */
    private fun applyWindowInsets(root: android.view.ViewGroup) {
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val resize = (window.attributes.softInputMode and
                WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST) ==
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
            val bottom = if (resize) maxOf(bars.bottom, ime.bottom) else bars.bottom
            // 横屏时勿把摄像头挖孔当成整条左侧/右侧留白；仅顶部状态栏保留必要避让
            view.setPadding(bars.left, maxOf(bars.top, cutout.top), bars.right, bottom)
            if (ime.bottom != lastImeBottom) {
                lastImeBottom = ime.bottom
                val density = resources.displayMetrics.density
                val cssPx = if (density > 0) ime.bottom / density else 0f
                webView.post {
                    webView.evaluateJavascript(
                        "window.__dsIme && window.__dsIme($cssPx)",
                        null
                    )
                }
            }
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    private fun emitAuth(json: String) {
        // 只记登录状态，令牌本身不落日志
        record("auth", if (json.contains("\"signed-in\"")) "账号状态 signed-in" else "账号状态变更")
        if (!json.contains("\"signed-in\"") && json.contains("\"error\"")) {
            pendingDshAdd = false
        }
        runOnUiThread {
            webView.evaluateJavascript("window.__dshAuth && window.__dshAuth($json)", null)
            if (json.contains("\"signed-in\"")) {
                if (pendingDshAdd) {
                    pendingDshAdd = false
                    try {
                        val profile = JSONObject(json)
                        val raw = localAccounts.addDsh(
                            profile.optString("name", "DSH 账号"),
                            auth.token(),
                            profile.optString("avatar", ""),
                            profile.optString("email", ""),
                        )
                        emitDsDshLogin(
                            try {
                                JSONObject(raw)
                            } catch (_: Exception) {
                                JSONObject().put("ok", false).put("error", "账号保存失败")
                            }
                        )
                    } catch (_: Exception) {
                        emitDsDshLogin(JSONObject().put("ok", false).put("error", "账号保存失败"))
                    }
                }
                // 浏览器里完成授权后把应用拉回前台
                try {
                    startActivity(
                        Intent(this, MainActivity::class.java).addFlags(
                            Intent.FLAG_ACTIVITY_REORDER_TO_FRONT or Intent.FLAG_ACTIVITY_NEW_TASK
                        )
                    )
                } catch (_: Exception) {
                }
            }
        }
    }

    /** 本地账号相关事件回给页面：余额 / DS 列表 / DS 正文 */
    private fun emitLocalEvent(event: String, json: org.json.JSONObject) {
        val function = when (event) {
            "balance" -> "__dsLocalAccountBalance"
            "dsList" -> "__dsDsList"
            "dsDetail" -> "__dsDsDetail"
            "dsProfile" -> "__dsDsProfile"
            "dsSearch" -> "__dsDsSearch"
            "dsUsage" -> "__dsDsUsage"
            "dsAction" -> "__dsDsAction"
            else -> return
        }
        val requestId = json.optString("requestId", "")
        val ok = json.optBoolean("ok", true)
        val itemCount = json.optJSONArray("items")?.length() ?: -1
        val error = json.optString("error", "")
        record(
            "bridge",
            "emit $event req=$requestId ok=$ok items=$itemCount eventLen=${json.toString().length}" +
                if (error.isNotBlank()) " error=${error.take(160)}" else ""
        )
        runOnUiThread {
            try {
                webView.evaluateJavascript("window.$function && window.$function($json)", null)
            } catch (e: Exception) {
                record("bridge", "emit-fail $event req=$requestId ${e.message}")
            }
        }
    }

    /** DS 网页登录结果回给页面 */
    private fun emitDsLogin(json: org.json.JSONObject) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__dsDsLogin && window.__dsDsLogin($json)",
                null,
            )
        }
    }

    /** 新增 DSH 账号的登录结果回给接口管理页 */
    private fun emitDsDshLogin(json: JSONObject) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__dsDshLogin && window.__dsDshLogin($json)",
                null,
            )
        }
    }

    /** DS 网页聊天事件回给页面 */
    private fun emitDsChat(event: String, json: org.json.JSONObject) {
        val function = when (event) {
            "meta" -> "__dsChatMeta"
            "delta" -> "__dsChatDelta"
            "search" -> "__dsChatSearch"
            "done" -> "__dsChatDone"
            "error" -> "__dsChatError"
            "uploaded" -> "__dsChatUploaded"
            "uploadError" -> "__dsChatUploadError"
            "downloaded" -> "__dsChatDownloaded"
            "downloadError" -> "__dsChatDownloadError"
            else -> return
        }
        runOnUiThread {
            webView.evaluateJavascript("window.$function && window.$function($json)", null)
        }
    }

    /** 隐藏 DS 网页引擎按需创建：旧设备启动时不必多载入一个 chat.deepseek.com 页面 */
    private fun dsEngine(): DsWebEngine {
        dsEngine?.let { return it }
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            throw IllegalStateException("dsEngine must be created on main thread")
        }
        val engine = DsWebEngine(
            this,
            rootView,
            { id -> localAccounts.tokenFor(id) },
            { requestId, sessionId ->
                emitDsChat("meta", JSONObject().put("requestId", requestId).put("sessionId", sessionId))
            },
            { requestId, kind, text ->
                emitDsChat(
                    "delta",
                    JSONObject().put("requestId", requestId).put("kind", kind).put("text", text)
                )
            },
            { requestId, fragment ->
                emitDsChat(
                    "search",
                    JSONObject().put("requestId", requestId).put("fragment", fragment)
                )
            },
            { requestId, usage ->
                emitDsChat("done", JSONObject().put("requestId", requestId).put("usage", usage))
            },
            { requestId, message ->
                emitDsChat("error", JSONObject().put("requestId", requestId).put("message", message))
            },
            { requestId, fileId ->
                emitDsChat("uploaded", JSONObject().put("requestId", requestId).put("fileId", fileId))
            },
            { requestId, message ->
                emitDsChat("uploadError", JSONObject().put("requestId", requestId).put("message", message))
            },
            { requestId, base64, mime ->
                emitDsChat(
                    "downloaded",
                    JSONObject().put("requestId", requestId).put("base64", base64).put("mime", mime)
                )
            },
            { requestId, message ->
                emitDsChat(
                    "downloadError",
                    JSONObject().put("requestId", requestId).put("message", message)
                )
            },
        )
        dsEngine = engine
        return engine
    }

    private fun needsCamera() =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED

    /** 依据页面的 accept / multiple 构造系统文档选择器 */
    private fun buildFilePickerIntent(params: WebChromeClient.FileChooserParams): Intent {
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val accepts = params.acceptTypes.filter { it.isNotBlank() }
        return Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            // 单一 MIME（如 image/*）直接作为 type；扩展名列表交给 EXTRA_MIME_TYPES，兜底 */*
            type = if (accepts.size == 1 && accepts[0].contains('/')) accepts[0] else "*/*"
            if (accepts.isNotEmpty()) {
                putExtra(Intent.EXTRA_MIME_TYPES, accepts.toTypedArray())
            }
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    }

    /** 页面是不是只接受图片（相册）：是的话才有必要走相册专用选择器 */
    private fun isGalleryOnly(params: WebChromeClient.FileChooserParams): Boolean {
        val accepts = params.acceptTypes.filter { it.isNotBlank() }
        return accepts.isNotEmpty() && accepts.all { it.startsWith("image/") }
    }

    /**
     * 相册专用选择器：纯图片场景用系统相册。
     * Android 13+ 用 MediaStore.ACTION_PICK_IMAGES（多选带数量上限），否则退回 ACTION_GET_CONTENT。
     * 非纯图片场景返回 null，由调用方退回 buildFilePickerIntent。
     */
    private fun galleryIntentFor(params: WebChromeClient.FileChooserParams): Intent? {
        if (!isGalleryOnly(params)) {
            return null
        }
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        if (Build.VERSION.SDK_INT >= 33) {
            val picker = Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                type = "image/*"
                if (multiple) {
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    runCatching { putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, 12) }
                }
            }
            runCatching {
                if (picker.resolveActivity(packageManager) != null) {
                    return picker
                }
            }
        }
        val gallery = Intent(Intent.ACTION_GET_CONTENT).apply {
            type = "image/*"
            addCategory(Intent.CATEGORY_OPENABLE)
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return try {
            if (gallery.resolveActivity(packageManager) != null) gallery else null
        } catch (_: Exception) {
            null
        }
    }

    private fun createPhotoFile(): File {
        val dir = File(cacheDir, "photos").apply { mkdirs() }
        return File.createTempFile("capture_", ".jpg", dir)
    }

    /**
     * 是否已获得「安装未知应用」授权（Android 8+），查询失败时按已授权处理，交给系统安装器兜底。
     */
    private fun canRequestPackageInstalls(): Boolean = try {
        packageManager.canRequestPackageInstalls()
    } catch (_: Exception) {
        true
    }

    private fun openUnknownSourcesSettings(): Boolean = try {
        startActivity(
            Intent(
                android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName"),
            ),
        )
        true
    } catch (e: Exception) {
        record("update", "打开安装授权页失败 ${e.javaClass.simpleName}")
        false
    }

    /**
     * 调起系统安装器安装已下载的 APK；没有「安装未知应用」授权时先跳授权页。 */
    private fun installApkFile(file: File) {
        if (!canRequestPackageInstalls()) {
            pendingInstallFile = file
            emitJs("window.__dsApkProgress && window.__dsApkProgress('permission',0,0)")
            openUnknownSourcesSettings()
            return
        }
        try {
            val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            record("update", "调起安装器 " + file.name)
            emitJs("window.__dsApkProgress && window.__dsApkProgress('install',0,0)")
            startActivity(intent)
        } catch (e: Exception) {
            record("update", "调起安装器失败 ${e.javaClass.simpleName}")
            emitJs("window.__dsApkProgress && window.__dsApkProgress('error',0,0)")
        }
    }

    /** 另存一份 APK 到系统「下载/dl」；Android 10+ 走 MediaStore，老系统直接写公共目录。 */
    private fun copyApkToDownloads(file: File, name: String) {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                val relative = android.os.Environment.DIRECTORY_DOWNLOADS + "/dl"
                val values = android.content.ContentValues().apply {
                    put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "application/vnd.android.package-archive")
                    put(android.provider.MediaStore.MediaColumns.RELATIVE_PATH, relative)
                }
                // 同名旧包先删掉，否则会生成「xxx (1).apk」一直堆积
                runCatching {
                    contentResolver.delete(
                        android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        "_display_name=? AND relative_path LIKE ?",
                        // 只删本 App 放在 dl/ 下的包，用前缀匹配
                        arrayOf(name, "$relative%"),
                    )
                }
                val uri = contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                if (uri != null) {
                    contentResolver.openOutputStream(uri)?.use { output ->
                        file.inputStream().use { input -> input.copyTo(output) }
                    }
                }
            } else {
                if (ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.WRITE_EXTERNAL_STORAGE
                    ) != PackageManager.PERMISSION_GRANTED
                ) {
                    record("update", "APK 另存下载/跳过：无存储权限")
                    return
                }
                val dir = File(
                    android.os.Environment.getExternalStoragePublicDirectory(
                        android.os.Environment.DIRECTORY_DOWNLOADS,
                    ),
                    "dl",
                )
                dir.mkdirs()
                file.copyTo(File(dir, name), overwrite = true)
            }
            record("update", "APK 已另存到下载/dl $name")
        } catch (e: Exception) {
            record("update", "APK 另存失败 ${e.javaClass.simpleName}")
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_SAVE_IMAGE) {
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            val bytes = pendingAlbumBytes
            val name = pendingAlbumName
            pendingAlbumBytes = null
            pendingAlbumName = ""
            if (granted && bytes != null) {
                Thread { saveImageToAlbumBytes(bytes, name) }.start()
            } else if (!granted) {
                android.widget.Toast.makeText(
                    this,
                    "需要存储权限才能保存到相册",
                    android.widget.Toast.LENGTH_SHORT
                ).show()
            }
            return
        }
        if (requestCode == REQ_APP_PERMISSION) {
            val name = pendingAppPermission
            pendingAppPermission = null
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            if (name != null) {
                webView.post {
                    webView.evaluateJavascript(
                        "window.__dsPermission && window.__dsPermission('$name', $granted)",
                        null
                    )
                }
            }
            return
        }
        if (requestCode == REQ_MIC) {
            val request = pendingMicRequest
            pendingMicRequest = null
            val granted = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
            if (request == null) {
                return
            }
            runOnUiThread {
                if (granted) {
                    request.grant(request.resources)
                } else {
                    request.deny()
                }
            }
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        record("ui", "回调 requestCode=$requestCode result=$resultCode")
        when (requestCode) {
            REQ_FILE -> {
                // 不能用 FileChooserParams.parseResult：部分 WebView 版本只读 data 里的单个 URI，
                // 多选时 data.getData() 为 null，会被判成“用户取消”。这里自己收齐 ClipData。
                val uris = mutableListOf<Uri>()
                if (resultCode == RESULT_OK && data != null) {
                    data.clipData?.let { clip ->
                        for (index in 0 until clip.itemCount) {
                            uris.add(clip.getItemAt(index).uri)
                        }
                    }
                    // 单选时只有 data.data
                    if (uris.isEmpty()) {
                        data.data?.let { uris.add(it) }
                    }
                }
                record("file", "选择完成 count=${uris.size}")
                fileCallback?.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
                fileCallback = null
            }

            REQ_PICK_ARCHIVE -> {
                val uri = data?.data
                if (resultCode == RESULT_OK && uri != null) {
                    importArchiveFromUri(uri)
                } else {
                    archiveState = org.json.JSONObject().put("state", "cancelled").toString()
                    emitJs("window.__dsArchiveBusy && window.__dsArchiveBusy(false)")
                }
            }

            REQ_SAVE_FILE -> {
                val uri = data?.data
                val bytes = pendingSaveBytes
                val name = pendingSaveName
                pendingSaveBytes = null
                pendingSaveName = ""
                if (resultCode == RESULT_OK && uri != null && bytes != null) {
                    try {
                        contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                        record("file", "附件已保存 name=$name size=${bytes.size}")
                        android.widget.Toast.makeText(
                            this@MainActivity,
                            "已保存：$name",
                            android.widget.Toast.LENGTH_SHORT,
                        ).show()
                    } catch (e: Exception) {
                        android.widget.Toast.makeText(
                            this@MainActivity,
                            "保存失败：${e.message ?: "未知错误"}",
                            android.widget.Toast.LENGTH_LONG,
                        ).show()
                    }
                }
            }

            REQ_CAMERA -> {
                val uri = cameraPhotoUri
                if (resultCode == RESULT_OK && uri != null) {
                    fileCallback?.onReceiveValue(arrayOf(uri))
                } else {
                    cameraPhotoFile?.delete()
                    fileCallback?.onReceiveValue(null)
                }
                fileCallback = null
                cameraPhotoUri = null
                cameraPhotoFile = null
            }

            REQ_DS_LOGIN -> {
                val token = data?.getStringExtra(DsWebLoginActivity.EXTRA_TOKEN).orEmpty()
                val targetId = pendingDsAccountId
                pendingDsAccountId = ""
                if (resultCode == RESULT_OK && token.isNotBlank()) {
                    val name = data?.getStringExtra(DsWebLoginActivity.EXTRA_NAME).orEmpty()
                    val avatar = data?.getStringExtra(DsWebLoginActivity.EXTRA_AVATAR).orEmpty()
                    val uid = data?.getStringExtra(DsWebLoginActivity.EXTRA_UID).orEmpty()
                    val raw = if (targetId.isNotBlank()) {
                        localAccounts.updateDsToken(targetId, token, name, avatar, uid)
                    } else {
                        localAccounts.addDs(name, token, avatar, uid)
                    }
                    val parsed = try {
                        org.json.JSONObject(raw)
                    } catch (_: Exception) {
                        org.json.JSONObject().put("ok", false).put("error", "账号保存失败")
                    }
                    emitDsLogin(parsed)
                } else {
                    emitDsLogin(org.json.JSONObject().put("ok", false).put("error", "已取消"))
                }
            }
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    /** 统一的返回分发：先交给前端逐级关闭浮层（预览 / 编辑器 / 面板 / 设置 / 侧边栏 / 搜索），
     * 前端返回 false 才真正退出。
     * Manifest 已关闭预测式返回回调，手势返回与三大金刚键都会走 onBackPressed。
     */
    private fun dispatchBack() {
        record("ui", "系统返回键")
        if (backPending) {
            return
        }
        backPending = true
        webView.evaluateJavascript(
            "(function(){try{return window.__dsHandleBack?window.__dsHandleBack():false}catch(e){return false}})()"
        ) { result ->
            backPending = false
            // evaluateJavascript 返回 JSON，true 是 "true"，false/null 都要退出
            if (result?.trim()?.trim('"') != "true") {
                finish()
            }
        }
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        dispatchBack()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleShareIntent(intent)
    }

    private fun extractShareUris(intent: Intent?): List<Uri> {
        if (intent == null) return emptyList()
        val action = intent.action
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) {
            return emptyList()
        }
        val uris = mutableListOf<Uri>()
        if (Build.VERSION.SDK_INT >= 33) {
            if (action == Intent.ACTION_SEND_MULTIPLE) {
                intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
                    ?.let { uris.addAll(it) }
            } else {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                    ?.let { uris.add(it) }
            }
        } else {
            @Suppress("DEPRECATION")
            if (action == Intent.ACTION_SEND_MULTIPLE) {
                (intent.getSerializableExtra(Intent.EXTRA_STREAM) as? ArrayList<*>)
                    ?.forEach { if (it is Uri) uris.add(it) }
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)?.let { uris.add(it) }
            }
        }
        if (uris.isEmpty()) {
            try {
                val clip = intent.clipData
                if (clip != null) {
                    for (i in 0 until clip.itemCount) {
                        clip.getItemAt(i).uri?.let { uris.add(it) }
                    }
                }
            } catch (_: Exception) {
            }
        }
        return uris.distinct()
    }

    private fun queryShareDisplayName(uri: Uri): String? {
        try {
            contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME),
                null,
                null,
                null,
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (index >= 0) {
                        val value = cursor.getString(index)
                        if (!value.isNullOrBlank()) return value
                    }
                }
            }
        } catch (_: Exception) {
        }
        return uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
    }

    private fun extensionForMime(mime: String): String {
        val normalized = mime.substringBefore(';').trim().lowercase()
        return when (normalized) {
            "image/jpeg", "image/jpg" -> "jpg"
            "image/png" -> "png"
            "image/gif" -> "gif"
            "image/webp" -> "webp"
            "image/heic" -> "heic"
            "image/heif" -> "heif"
            "image/bmp" -> "bmp"
            "image/svg+xml" -> "svg"
            "video/mp4" -> "mp4"
            "video/quicktime" -> "mov"
            "video/webm" -> "webm"
            "video/3gpp" -> "3gp"
            "audio/mpeg" -> "mp3"
            "audio/mp4", "audio/x-m4a" -> "m4a"
            "audio/wav", "audio/x-wav" -> "wav"
            "audio/ogg" -> "ogg"
            "audio/flac" -> "flac"
            "audio/aac" -> "aac"
            "audio/webm" -> "webm"
            "application/pdf" -> "pdf"
            "application/zip" -> "zip"
            "application/json" -> "json"
            "text/plain" -> "txt"
            "text/markdown", "text/x-markdown" -> "md"
            "text/csv" -> "csv"
            "text/html" -> "html"
            "application/msword" -> "doc"
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document" -> "docx"
            "application/vnd.ms-excel" -> "xls"
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" -> "xlsx"
            "application/vnd.ms-powerpoint" -> "ppt"
            "application/vnd.openxmlformats-officedocument.presentationml.presentation" -> "pptx"
            else -> MimeTypeMap.getSingleton().getExtensionFromMimeType(normalized) ?: ""
        }
    }

    private fun mimeForExtension(ext: String): String {
        return when (ext.lowercase()) {
            "wav" -> "audio/wav"
            "zip" -> "application/zip"
            "md", "markdown" -> "text/markdown"
            "webp" -> "image/webp"
            "heic" -> "image/heic"
            "m4a" -> "audio/mp4"
            "mp3" -> "audio/mpeg"
            "ogg" -> "audio/ogg"
            "csv" -> "text/csv"
            "json" -> "application/json"
            "txt" -> "text/plain"
            else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.lowercase())
                ?: "application/octet-stream"
        }
    }

    private fun sanitizeShareName(raw: String?, mime: String, index: Int): String {
        var name = (raw ?: "")
            .substringAfterLast('/')
            .substringAfterLast('\\')
            .replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1F]"), "_")
            .trim()
            .take(120)
        if (name.isEmpty() || name == "." || name == "..") {
            name = "shared_${index + 1}"
        }
        if (!name.contains('.')) {
            val ext = extensionForMime(mime)
            if (ext.isNotEmpty()) name = "$name.$ext"
        }
        return name
    }

    private fun notifySharedFiles() {
        runOnUiThread {
            try {
                if (::webView.isInitialized) {
                    webView.evaluateJavascript(
                        "window.__dsSharedFiles && window.__dsSharedFiles()",
                        null,
                    )
                }
            } catch (_: Exception) {
            }
        }
    }

    /** 接收系统分享：把 content:// 复制到 /local/share/<batch>/，再通知前端取走 */
    private fun handleShareIntent(intent: Intent?) {
        val uris = extractShareUris(intent)
        if (uris.isEmpty()) return
        record("share", "收到分享 ${uris.size} 个文件")
        val hintedMime = intent?.type?.takeIf { it.isNotBlank() && it != "*/*" }
        val batchId = "${System.currentTimeMillis()}-${java.util.UUID.randomUUID().toString().take(8)}"
        Thread {
            val copied = mutableListOf<JSONObject>()
            val batchDir = File(filesDir, "shared/share/$batchId")
            var failed = 0
            try {
                batchDir.mkdirs()
            } catch (_: Exception) {
            }
            uris.forEachIndexed { index, uri ->
                var target: File? = null
                try {
                    val resolverMime = contentResolver.getType(uri)
                        ?.substringBefore(';')
                        ?.trim()
                        ?.takeIf { it.isNotBlank() && it != "application/octet-stream" }
                    val initialMime = resolverMime ?: hintedMime ?: ""
                    val name = sanitizeShareName(queryShareDisplayName(uri), initialMime, index)
                    val ext = name.substringAfterLast('.', "")
                        .lowercase()
                        .filter { it in 'a'..'z' || it in '0'..'9' }
                        .take(10)
                    val storedName = if (ext.isNotEmpty()) "$index.$ext" else "$index"
                    val outFile = File(batchDir, storedName)
                    target = outFile
                    contentResolver.openInputStream(uri).use { input ->
                        if (input == null) throw IllegalStateException("无法读取分享的文件")
                        outFile.outputStream().use { output ->
                            input.copyTo(output, 128 * 1024)
                        }
                    }
                    val mime = resolverMime
                        ?: mimeForExtension(ext).takeIf { it != "application/octet-stream" }
                        ?: initialMime
                        ?: "application/octet-stream"
                    copied.add(
                        JSONObject()
                            .put(
                                "url",
                                "https://appassets.androidplatform.net/local/share/$batchId/$storedName",
                            )
                            .put("name", name)
                            .put("mime", mime)
                            .put("size", outFile.length())
                            .put("batch", batchId)
                    )
                } catch (_: Exception) {
                    failed += 1
                    try {
                        target?.delete()
                    } catch (_: Exception) {
                    }
                }
            }
            if (copied.isNotEmpty()) {
                synchronized(pendingShareFiles) {
                    pendingShareFiles.addAll(copied)
                }
                record("share", "分享文件已缓存 ${copied.size} 个")
                notifySharedFiles()
                if (failed > 0) {
                    runOnUiThread {
                        android.widget.Toast.makeText(
                            this@MainActivity,
                            "部分分享文件无法读取，已跳过",
                            android.widget.Toast.LENGTH_SHORT,
                        ).show()
                    }
                }
            } else {
                try {
                    batchDir.deleteRecursively()
                } catch (_: Exception) {
                }
                record("share", "分享文件读取失败")
                runOnUiThread {
                    android.widget.Toast.makeText(
                        this@MainActivity,
                        "无法读取分享的文件",
                        android.widget.Toast.LENGTH_SHORT,
                    ).show()
                }
            }
        }.start()
    }

    override fun onResume() {
        record("life", "onResume")
        super.onResume()
        webView.onResume()
        try {
            // 让 WebView 本身持有原生焦点，网页侧新对话自动聚焦输入框才能真正生效
            if (!webView.isFocused) {
                webView.requestFocus()
            }
        } catch (_: Exception) {
        }
        webView.resumeTimers()
        if (composerInputActive && imeAnchorValid) {
            webView.removeCallbacks(imeAnchorHeartbeat)
            webView.post(imeAnchorHeartbeat)
        }
        ViewCompat.requestApplyInsets(webView)
        // 从「安装未知应用」授权页回来：授权给了就把刚才挂起的包装上
        val waiting = pendingInstallFile
        if (waiting != null && waiting.exists() && canRequestPackageInstalls()) {
            pendingInstallFile = null
            installApkFile(waiting)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus && ::webView.isInitialized) {
            try {
                if (!webView.isFocused) {
                    webView.requestFocus()
                }
            } catch (_: Exception) {
            }
        }
    }

    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        updateHardwareModifiers(event)
        if (event.keyCode == android.view.KeyEvent.KEYCODE_BACK) {
            // 不让 WebView 先消费返回键，否则部分焦点状态下第一次返回会被吞掉
            if (event.action == android.view.KeyEvent.ACTION_UP && !event.isCanceled) {
                dispatchBack()
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    /**
     * 追踪硬件键盘修饰键状态：部分输入法聚焦到输入框后会吞掉单独的 Ctrl/Shift keydown，
     * 但 Activity 仍能看到带 metaState 的按键事件，网页可通过桥接读取准确修饰键。
     */
    private fun updateHardwareModifiers(event: android.view.KeyEvent) {
        val action = event.action
        if (action == android.view.KeyEvent.ACTION_DOWN || action == android.view.KeyEvent.ACTION_UP) {
            val code = event.keyCode
            val modifierBit = when (code) {
                android.view.KeyEvent.KEYCODE_CTRL_LEFT,
                android.view.KeyEvent.KEYCODE_CTRL_RIGHT -> 1
                android.view.KeyEvent.KEYCODE_SHIFT_LEFT,
                android.view.KeyEvent.KEYCODE_SHIFT_RIGHT -> 2
                android.view.KeyEvent.KEYCODE_ALT_LEFT,
                android.view.KeyEvent.KEYCODE_ALT_RIGHT -> 4
                android.view.KeyEvent.KEYCODE_META_LEFT,
                android.view.KeyEvent.KEYCODE_META_RIGHT -> 8
                else -> 0
            }
            if (modifierBit != 0) {
                hardwareModifiersMask =
                    if (action == android.view.KeyEvent.ACTION_DOWN) {
                        hardwareModifiersMask or modifierBit
                    } else {
                        hardwareModifiersMask and modifierBit.inv()
                    }
            } else {
                val meta = event.metaState
                var bits = 0
                if (meta and android.view.KeyEvent.META_CTRL_ON != 0) bits = bits or 1
                if (meta and android.view.KeyEvent.META_SHIFT_ON != 0) bits = bits or 2
                if (meta and android.view.KeyEvent.META_ALT_ON != 0) bits = bits or 4
                if (meta and android.view.KeyEvent.META_META_ON != 0) bits = bits or 8
                hardwareModifiersMask = hardwareModifiersMask or bits
            }
        }
    }

    /** 按键测试：把原始 KeyEvent 同步转发到网页，即使输入法/ROM 拦截了 DOM 事件也能记录 */
    private fun forwardKeyTestEvent(event: android.view.KeyEvent) {
        if (!(keyTestActive || keyFloatActive) || !::webView.isInitialized) {
            return
        }
        val action = event.action
        if (action != android.view.KeyEvent.ACTION_DOWN && action != android.view.KeyEvent.ACTION_UP) {
            return
        }
        val stamp = event.eventTime * 4 + action
        if (stamp == lastForwardedKeyStamp) {
            return
        }
        lastForwardedKeyStamp = stamp
        try {
            val payload = JSONObject().apply {
                put("action", action)
                put("keyCode", event.keyCode)
                put("keyCodeName", android.view.KeyEvent.keyCodeToString(event.keyCode))
                put("scanCode", event.scanCode)
                put("metaState", event.metaState)
                put("ctrl", event.isCtrlPressed || (hardwareModifiersMask and 1) != 0)
                put("shift", event.isShiftPressed || (hardwareModifiersMask and 2) != 0)
                put("alt", event.isAltPressed || (hardwareModifiersMask and 4) != 0)
                put("meta", event.isMetaPressed || (hardwareModifiersMask and 8) != 0)
                put("repeatCount", event.repeatCount)
                put("eventTime", event.eventTime)
                put("deviceId", event.deviceId)
                put("unicodeChar", try { event.getUnicodeChar(event.metaState) } catch (_: Exception) { 0 })
            }.toString()
            webView.post {
                webView.evaluateJavascript(
                    "window.__dsNativeKeyInput && window.__dsNativeKeyInput($payload)",
                    null,
                )
            }
        } catch (_: Exception) {
        }
    }

    /** 系统深色模式切换时通知网页，避免 Activity 重建（manifest 里已声明 uiMode） */
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        if (!::webView.isInitialized) {
            return
        }
        val dark =
            newConfig.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK ==
                android.content.res.Configuration.UI_MODE_NIGHT_YES
        webView.evaluateJavascript(
            "window.__dsSystemDarkChange && window.__dsSystemDarkChange($dark)",
            null
        )
        // 旋转屏幕后重新派发 insets，避免部分 ROM 把旧方向的安全区留白留在左侧
        if (::rootView.isInitialized) {
            val root = rootView
            ViewCompat.requestApplyInsets(root)
            root.post { ViewCompat.requestApplyInsets(root) }
        }
    }

    override fun onPause() {
        if (::webView.isInitialized) {
            webView.removeCallbacks(imeAnchorHeartbeat)
        }
        record("life", "onPause")
        hardwareModifiersMask = 0
        // 不调用 webView.onPause()：生成中的流要留在后台继续跑
        super.onPause()
    }

    override fun onDestroy() {
        record("life", "onDestroy")
        auth.cancel()
        try {
            wakeLock?.takeIf { it.isHeld }?.release()
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    /** 主题与字号：由网页在切换主题 / 字号时调用，保证状态栏与内容背景一致 */
    inner class ThemeBridge {
        /** 系统当前是否为深色模式，供网页的「跟随系统」读取 */
        @android.webkit.JavascriptInterface
        fun isSystemDark(): Boolean {
            val night =
                resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK
            return night == android.content.res.Configuration.UI_MODE_NIGHT_YES
        }

        @android.webkit.JavascriptInterface
        fun applyTheme(background: String, dark: Boolean) {
            runOnUiThread {
                val color = try {
                    Color.parseColor(background)
                } catch (_: Exception) {
                    if (dark) Color.parseColor("#151517") else Color.WHITE
                }
                getSharedPreferences(PREFS, MODE_PRIVATE)
                    .edit()
                    .putBoolean(KEY_LAST_DARK, dark)
                    .apply()
                window.setBackgroundDrawable(ColorDrawable(color))
                window.decorView.setBackgroundColor(color)
                webView.setBackgroundColor(color)
                if (::rootView.isInitialized) rootView.setBackgroundColor(color)
                // 透明状态栏/导航栏在部分 ROM 上会露出窗口的默认白底；直接用页面底色，
                // 同时保证输入法弹出动画和圆角边缘看到的也是主题色
                window.statusBarColor = color
                window.navigationBarColor = color
                val controller = WindowCompat.getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
            }
        }

        /** 字号缩放用 WebView 原生 textZoom，只放大文字，不缩放布局，避免底部被裁切 */
        @android.webkit.JavascriptInterface
        fun setTextZoom(percent: Int) {
            runOnUiThread {
                webView.settings.textZoom = percent.coerceIn(60, 200)
            }
        }
    }

    /**
     * 自定义 WebView：包装文本选择 ActionMode。
     * 手机模式选择 Enter=发送时，在长按文本呼出的选择菜单里追加“换行”，点击向输入框插入换行。
     */
    inner class DsWebView(context: android.content.Context) : WebView(context) {
        private val newlineMenuId = 0x4c4e
        private var swallowedEnterDownTime = Long.MIN_VALUE
        private var swallowedEnterUpTime = Long.MIN_VALUE
        private var wechatShiftKeyCode = 0
        private var wechatShiftSolo = false

        private fun isHardwareShift(event: android.view.KeyEvent): Boolean =
            event.keyCode == android.view.KeyEvent.KEYCODE_SHIFT_LEFT ||
                event.keyCode == android.view.KeyEvent.KEYCODE_SHIFT_RIGHT

        private fun isHardwareEnter(event: android.view.KeyEvent): Boolean =
            event.keyCode == android.view.KeyEvent.KEYCODE_ENTER ||
                event.keyCode == android.view.KeyEvent.KEYCODE_NUMPAD_ENTER

        /**
         * 微信输入法在 Shift 抬起时切换中英文，连 Shift+Enter 也会误切；
         * 因此按下照常交给输入法，只有单独轻按 Shift 才放行抬起事件，组合键的抬起事件由原生层吞掉。
         */
        private fun handleWeChatShiftKey(event: android.view.KeyEvent): Boolean {
            if (!isHardwareShift(event) || !isWeChatInputMethod()) {
                return false
            }
            when (event.action) {
                android.view.KeyEvent.ACTION_DOWN -> {
                    if (event.repeatCount == 0) {
                        wechatShiftKeyCode = event.keyCode
                        wechatShiftSolo = true
                    }
                    // 按下事件交给输入法记录 Shift 状态，但不让它提前切换语言
                    return false
                }
                android.view.KeyEvent.ACTION_UP -> {
                    if (wechatShiftKeyCode == event.keyCode) {
                        val solo = wechatShiftSolo
                        wechatShiftKeyCode = 0
                        wechatShiftSolo = false
                        // 只有单独轻按 Shift 才把抬起事件交给输入法完成中英文切换；
                        // 组合键（Shift+Enter / Shift+字母等）吞掉抬起事件，避免微信输入法误切语言
                        return !solo
                    }
                    return true
                }
            }
            return true
        }

        private fun markWeChatShiftCombo(event: android.view.KeyEvent) {
            if (wechatShiftKeyCode != 0 &&
                event.action == android.view.KeyEvent.ACTION_DOWN &&
                !isHardwareShift(event)
            ) {
                wechatShiftSolo = false
            }
        }

        /**
         * Ctrl/Alt+Enter 在原生层直接接管并交给网页执行设置的动作：
         * 部分 ROM（如鸿蒙 4.2）或输入法会把组合键改成普通 Enter 或直接吞掉。
         * Shift+Enter 对除微信外的输入法不拦截，交给输入法识别组合键，避免搜狗把被吞掉的 Enter 误当成单独按 Shift 切换语言。
         */
        private fun handleHardwareEnterShortcut(event: android.view.KeyEvent): Boolean {
            if (!isHardwareEnter(event)) {
                return false
            }
            val action = event.action
            if (action == android.view.KeyEvent.ACTION_UP) {
                if (swallowedEnterUpTime == event.eventTime) {
                    return true
                }
                if (swallowedEnterDownTime != Long.MIN_VALUE &&
                    kotlin.math.abs(event.eventTime - swallowedEnterDownTime) <= 2000
                ) {
                    swallowedEnterUpTime = event.eventTime
                    swallowedEnterDownTime = Long.MIN_VALUE
                    return true
                }
                return false
            }
            if (action != android.view.KeyEvent.ACTION_DOWN) {
                return false
            }
            if (swallowedEnterDownTime == event.eventTime) {
                return true
            }
            if (!composerInputActive) {
                return false
            }
            val ctrl = event.isCtrlPressed || (hardwareModifiersMask and 1) != 0
            val shift = event.isShiftPressed || (hardwareModifiersMask and 2) != 0
            val alt = event.isAltPressed || (hardwareModifiersMask and 4) != 0
            val meta = event.isMetaPressed || (hardwareModifiersMask and 8) != 0
            if ((!ctrl && !shift && !alt) || meta) {
                swallowedEnterDownTime = Long.MIN_VALUE
                return false
            }
            swallowedEnterDownTime = event.eventTime
            val script =
                "window.__dsHandleHardwareEnter && window.__dsHandleHardwareEnter(" +
                    "${if (ctrl) "true" else "false"}," +
                    "${if (shift) "true" else "false"}," +
                    "${if (alt) "true" else "false"})"
            webView.post { webView.evaluateJavascript(script, null) }
            return true
        }

        override fun onCreateInputConnection(
            outAttrs: android.view.inputmethod.EditorInfo,
        ): android.view.inputmethod.InputConnection? {
            val base = super.onCreateInputConnection(outAttrs) ?: return null
            // 不向 Chromium 请求它自带的光标锚点更新：WebView 下坐标错误会与原生锚点互相覆盖造成候选窗闪烁；
            // 这里仍向输入法返回支持，由原生 updateImeCursorAnchor 主动推送正确锚点。
            return object : android.view.inputmethod.InputConnectionWrapper(base, true) {
                override fun requestCursorUpdates(cursorUpdateMode: Int): Boolean {
                    applyImeCursorAnchor()
                    webView.post { applyImeCursorAnchor() }
                    return true
                }

                override fun requestCursorUpdates(cursorUpdateMode: Int, displayId: Int): Boolean {
                    applyImeCursorAnchor()
                    webView.post { applyImeCursorAnchor() }
                    return true
                }
            }
        }

        override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
            updateHardwareModifiers(event)
            forwardKeyTestEvent(event)
            if (handleWeChatShiftKey(event)) {
                return true
            }
            markWeChatShiftCombo(event)
            val shiftHeld = event.isShiftPressed || (hardwareModifiersMask and 2) != 0
            val passShiftEnter = shiftHeld && !isWeChatInputMethod()
            if (isHardwareEnter(event) && !passShiftEnter) {
                updateHardwareModifiers(event)
                if (handleHardwareEnterShortcut(event)) {
                    return true
                }
            }
            // 部分输入法（如搜狗）只把带虚拟事件特征（deviceId=-1/source=0/flags=0）的硬件按键交给输入法处理；
            // 交给 WebView 前统一成虚拟按键形态，同时保留 metaState，保证字母、退格、候选确认等仍按物理键盘语义工作。
            val shouldNormalize =
                (event.action == android.view.KeyEvent.ACTION_DOWN ||
                    event.action == android.view.KeyEvent.ACTION_UP) &&
                    (event.deviceId > 0 || event.source != 0 || event.flags != 0) &&
                    !isNativeHardwareKeyIme() &&
                    (composerInputActive ||
                        (!event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed))
            val superEvent =
                if (shouldNormalize) {
                    android.view.KeyEvent(
                        event.downTime,
                        event.eventTime,
                        event.action,
                        event.keyCode,
                        event.repeatCount,
                        event.metaState,
                        -1,
                        0,
                        0,
                        0,
                    )
                } else {
                    event
                }
            val handled = super.dispatchKeyEvent(superEvent)
            if (event.action == android.view.KeyEvent.ACTION_DOWN ||
                event.action == android.view.KeyEvent.ACTION_UP
            ) {
                applyImeCursorAnchor()
                webView.postDelayed({ applyImeCursorAnchor() }, 12)
                webView.postDelayed({ applyImeCursorAnchor() }, 28)
            }
            return handled
        }

        override fun onKeyPreIme(keyCode: Int, event: android.view.KeyEvent): Boolean {
            updateHardwareModifiers(event)
            forwardKeyTestEvent(event)
            if (handleWeChatShiftKey(event)) {
                return true
            }
            markWeChatShiftCombo(event)
            val shiftHeld = event.isShiftPressed || (hardwareModifiersMask and 2) != 0
            val passShiftEnter = shiftHeld && !isWeChatInputMethod()
            if (isHardwareEnter(event) && !passShiftEnter && handleHardwareEnterShortcut(event)) {
                return true
            }
            return super.onKeyPreIme(keyCode, event)
        }

        private fun wrapActionMode(callback: android.view.ActionMode.Callback?): android.view.ActionMode.Callback? {
            if (callback == null) {
                return null
            }
            return object : android.view.ActionMode.Callback2() {
                override fun onGetContentRect(
                    mode: android.view.ActionMode,
                    view: View,
                    outRect: android.graphics.Rect,
                ) {
                    val source = callback
                    if (source is android.view.ActionMode.Callback2) {
                        source.onGetContentRect(mode, view, outRect)
                    } else {
                        super.onGetContentRect(mode, view, outRect)
                    }
                }

                private fun syncNewlineItem(menu: android.view.Menu): Boolean {
                    val show = composerNewlineActionEnabled && composerTextFocused
                    val existing = menu.findItem(newlineMenuId)
                    if (show) {
                        if (existing == null) {
                            menu.add(android.view.Menu.NONE, newlineMenuId, android.view.Menu.NONE, "换行")
                            return true
                        }
                        if (!existing.isVisible) {
                            existing.isVisible = true
                            return true
                        }
                    } else if (existing != null && existing.isVisible) {
                        existing.isVisible = false
                        return true
                    }
                    return false
                }

                override fun onCreateActionMode(
                    mode: android.view.ActionMode,
                    menu: android.view.Menu,
                ): Boolean {
                    val created = callback.onCreateActionMode(mode, menu)
                    if (created) {
                        syncNewlineItem(menu)
                    }
                    return created
                }

                override fun onPrepareActionMode(
                    mode: android.view.ActionMode,
                    menu: android.view.Menu,
                ): Boolean {
                    val changed = callback.onPrepareActionMode(mode, menu)
                    val itemChanged = syncNewlineItem(menu)
                    return changed || itemChanged
                }

                override fun onActionItemClicked(
                    mode: android.view.ActionMode,
                    item: android.view.MenuItem,
                ): Boolean {
                    if (item.itemId == newlineMenuId) {
                        webView.evaluateJavascript(
                            "window.__dsInsertComposerNewline && window.__dsInsertComposerNewline()",
                            null,
                        )
                        mode.finish()
                        return true
                    }
                    return callback.onActionItemClicked(mode, item)
                }

                override fun onDestroyActionMode(mode: android.view.ActionMode) {
                    callback.onDestroyActionMode(mode)
                }
            }
        }

        override fun startActionMode(
            callback: android.view.ActionMode.Callback?,
            type: Int,
        ): android.view.ActionMode? {
            return super.startActionMode(wrapActionMode(callback), type)
        }

        override fun startActionMode(callback: android.view.ActionMode.Callback?): android.view.ActionMode? {
            return super.startActionMode(wrapActionMode(callback))
        }
    }

    /** 应用元信息：版本号等，供「关于软件」展示 */
    inner class AppBridge {
        /** 轻震动：下拉到阈值等交互用，WebView 里 navigator.vibrate 不可靠 */
        @android.webkit.JavascriptInterface
        fun haptic(): Boolean {
            return try {
                val vibrator = if (Build.VERSION.SDK_INT >= 31) {
                    val manager =
                        getSystemService(android.content.Context.VIBRATOR_MANAGER_SERVICE)
                            as android.os.VibratorManager
                    manager.defaultVibrator
                } else {
                    @Suppress("DEPRECATION")
                    getSystemService(android.content.Context.VIBRATOR_SERVICE) as android.os.Vibrator
                }
                if (!vibrator.hasVibrator()) {
                    return false
                }
                vibrator.vibrate(android.os.VibrationEffect.createOneShot(10, 100))
                true
            } catch (_: Exception) {
                false
            }
        }

        /** 供前端导出日志时取走原生侧记录 */
        @android.webkit.JavascriptInterface
        fun logDump(): String = synchronized(logLock) { nativeLogs.joinToString("\n") }

        /**
         * 把前端拼好的日志写成 txt 存到系统「下载」目录，和「导出历史」一致。
         * 不走系统分享：分享面板会把文件丢给其他客户端，容易导错地方。
         */
        @android.webkit.JavascriptInterface
        fun saveLog(name: String, base64: String): Boolean {
            return try {
                val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                val safeName = name.replace(Regex("[\\/:*?\"<>|]"), "_")
                    .ifEmpty { "dafeiyu-log.txt" }
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = android.content.ContentValues().apply {
                        put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                        put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "text/plain")
                        put(
                            android.provider.MediaStore.MediaColumns.RELATIVE_PATH,
                            android.os.Environment.DIRECTORY_DOWNLOADS,
                        )
                    }
                    val uri = contentResolver.insert(
                        android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        values,
                    ) ?: return false
                    contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                } else {
                    val dir = android.os.Environment.getExternalStoragePublicDirectory(
                        android.os.Environment.DIRECTORY_DOWNLOADS,
                    )
                    dir.mkdirs()
                    File(dir, safeName).writeBytes(bytes)
                }
                record("log", "日志已保存到下载 $safeName ${bytes.size} bytes")
                runOnUiThread {
                    android.widget.Toast.makeText(
                        this@MainActivity,
                        "已保存到「下载」：$safeName",
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                }
                true
            } catch (e: Exception) {
                record("log", "保存日志失败 ${e.javaClass.simpleName}")
                false
            }
        }

        @android.webkit.JavascriptInterface
        fun version(): String = try {
            packageManager.getPackageInfo(packageName, 0).versionName ?: "0.0.0"
        } catch (_: Exception) {
            "0.0.0"
        }

        /** Android 平板判定：与 sw600dp 资源限定符一致 */
        @android.webkit.JavascriptInterface
        fun isTablet(): Boolean =
            resources.configuration.smallestScreenWidthDp >= 600

        /** 同步输入框焦点与手机模式 Enter=发送状态，用于选择菜单显示“换行” */
        @android.webkit.JavascriptInterface
        fun setComposerNewlineAction(enabled: Boolean, focused: Boolean) {
            composerNewlineActionEnabled = enabled
            composerTextFocused = focused
        }

        /** 输入框真实焦点状态：失焦立即停止光标锚点心跳与硬件 Enter 组合键接管 */
        @android.webkit.JavascriptInterface
        fun setComposerInputActive(active: Boolean) {
            composerInputActive = active
            if (active) {
                cachedImePackageAt = 0L
            }
            if (!::webView.isInitialized) {
                return
            }
            runOnUiThread {
                if (!active) {
                    webView.removeCallbacks(imeAnchorHeartbeat)
                } else if (imeAnchorValid) {
                    webView.removeCallbacks(imeAnchorHeartbeat)
                    webView.post(imeAnchorHeartbeat)
                }
            }
        }

        /** 上报输入框光标位置，修正 WebView 下第三方输入法候选窗/外接键盘候选条定位 */
        @android.webkit.JavascriptInterface
        fun updateImeCursorAnchor(
            x: Float,
            y: Float,
            top: Float,
            bottom: Float,
            selectionStart: Int,
            selectionEnd: Int,
        ) {
            if (!x.isFinite() || !y.isFinite() || !top.isFinite() || !bottom.isFinite()) {
                return
            }
            imeAnchorX = x
            imeAnchorY = y
            imeAnchorTop = top
            imeAnchorBottom = bottom
            imeAnchorSelStart = selectionStart
            imeAnchorSelEnd = selectionEnd
            imeAnchorValid = true
            runOnUiThread {
                if (!composerInputActive) {
                    return@runOnUiThread
                }
                applyImeCursorAnchor()
                // 输入激活期间定时重报正确锚点，失焦后立即停止，避免输入法在收起时被锚点更新重新唤起
                webView.removeCallbacks(imeAnchorHeartbeat)
                webView.postDelayed(imeAnchorHeartbeat, 24)
            }
        }

        /** 当前硬件键盘修饰键位掩码：1 Ctrl / 2 Shift / 4 Alt / 8 Meta */
        @android.webkit.JavascriptInterface
        fun hardwareModifiersMask(): Int = hardwareModifiersMask

        /** 按键测试界面开关：仅打开测试页时转发原始 KeyEvent，平时零开销 */
        @android.webkit.JavascriptInterface
        fun setKeyTestActive(active: Boolean) {
            keyTestActive = active
            if (active) {
                lastForwardedKeyStamp = Long.MIN_VALUE
            }
        }

        /** 按键悬浮窗开关：让悬浮窗同样能看到被原生/输入法拦截的 Shift、Ctrl+Enter 等按键 */
        @android.webkit.JavascriptInterface
        fun setKeyFloatActive(active: Boolean) {
            keyFloatActive = active
            if (active) {
                lastForwardedKeyStamp = Long.MIN_VALUE
            }
        }

        /** 记录界面语言，供 DS 官方登录页跟随（zh / en） */
        @android.webkit.JavascriptInterface
        fun setLocale(locale: String) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("web_locale", locale).apply()
            try {
                dsEngine?.updateLocale(locale)
            } catch (_: Exception) {
            }
        }

        /** 分享文本/链接：target=wechat 优先微信，否则拉起系统分享面板 */
        /** 离屏分享页：渲染精简长图并直接保存到系统相册 */
        @android.webkit.JavascriptInterface
        fun renderShareImage(payload: String, requestId: String): Boolean {
            runOnUiThread {
                try {
                    startShareRender(payload, requestId)
                } catch (e: Exception) {
                    emitShareImageDone(false)
                }
            }
            return true
        }

        @android.webkit.JavascriptInterface
        fun shareText(text: String, title: String, target: String): Boolean {
            return try {
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, text)
                    putExtra(Intent.EXTRA_SUBJECT, title)
                }
                runOnUiThread {
                    if (target == "wechat") {
                        try {
                            startActivity(Intent(send).setPackage("com.tencent.mm"))
                        } catch (_: Exception) {
                            startActivity(Intent.createChooser(send, title.ifBlank { "分享" }))
                        }
                    } else {
                        startActivity(Intent.createChooser(send, title.ifBlank { "分享" }))
                    }
                }
                true
            } catch (_: Exception) {
                false
            }
        }

        /** WebView 调试当前是否开启 */
        @android.webkit.JavascriptInterface
        fun webviewDebugEnabled(): Boolean =
            getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_WEBVIEW_DEBUG, false)

        /**
         * 切换 WebView 调试：写入偏好并立即生效。
         * 调试会暴露页面内容与网络请求，默认关闭。
         */
        @android.webkit.JavascriptInterface
        fun setWebviewDebug(enabled: Boolean): Boolean {
            getSharedPreferences(PREFS, MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_WEBVIEW_DEBUG, enabled)
                .apply()
            runOnUiThread {
                WebView.setWebContentsDebuggingEnabled(enabled)
            }
            return enabled
        }

        /**
         * 切换输入法对窗口的影响：
         * - true  → ADJUST_RESIZE，主输入框随键盘上移（默认）
         * - false → ADJUST_NOTHING，键盘覆盖不挤压窗口，侧边栏搜索聚焦时使用
         */
        @android.webkit.JavascriptInterface
        fun setKeyboardResize(enabled: Boolean) {
            runOnUiThread {
                window.setSoftInputMode(
                    if (enabled) WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                    else WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                )
                // 模式变了要重新派发一次 insets：内边距的算法跟着模式走，
                // 不重算的话键盘已经收起、窗口却还留着上一次的 IME 内边距
                val content = findViewById<android.view.ViewGroup>(android.R.id.content)
                if (content != null) {
                    ViewCompat.requestApplyInsets(content)
                }
            }
        }

        /** 当前是否处于「键盘挤压窗口」模式（用于前端校验） */
        @android.webkit.JavascriptInterface
        fun keyboardResizeEnabled(): Boolean =
            (window.attributes.softInputMode and WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST) ==
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE

        /** 不同意免责声明时退出应用 */
        @android.webkit.JavascriptInterface
        fun exitApp() {
            runOnUiThread {
                finishAffinity()
            }
        }

        /** 逐项申请运行时权限（引导页使用）：mic / camera / media */
        @android.webkit.JavascriptInterface
        fun requestPermission(name: String) {
            val permission = permissionOf(name) ?: return
            pendingAppPermission = name
            runOnUiThread {
                androidx.core.app.ActivityCompat.requestPermissions(
                    this@MainActivity,
                    arrayOf(permission),
                    REQ_APP_PERMISSION,
                )
            }
        }

        /** 查询某项运行时权限当前状态：granted / denied */
        @android.webkit.JavascriptInterface
        fun permissionState(name: String): String {
            val permission = permissionOf(name) ?: return "granted"
            val granted = androidx.core.content.ContextCompat.checkSelfPermission(
                this@MainActivity,
                permission,
            ) == android.content.pm.PackageManager.PERMISSION_GRANTED
            return if (granted) "granted" else "denied"
        }

        /**
         * 应用内更新：后台下载 APK，下完另存一份到「下载/dl」并调起系统安装器。
         * 进度通过 window.__dsApkProgress(state, done, total) 回给前端；
         * 返回 false 表示已在下载或 url 为空。
         */
        @android.webkit.JavascriptInterface
        fun downloadApk(url: String, name: String): Boolean {
            if (updateDownloading || url.isBlank()) {
                return false
            }
            val safeName = name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
                .ifBlank { "deeplink-update.apk" }
                .let { if (it.endsWith(".apk", ignoreCase = true)) it else "$it.apk" }
            updateDownloading = true
            emitJs("window.__dsApkProgress && window.__dsApkProgress('downloading',0,0)")
            Thread {
                val dir = File(cacheDir, "update").apply { mkdirs() }
                val file = File(dir, safeName)
                var connection: java.net.HttpURLConnection? = null
                try {
                    connection = (java.net.URL(url).openConnection() as java.net.HttpURLConnection).apply {
                        connectTimeout = 15000
                        readTimeout = 30000
                        instanceFollowRedirects = true
                        setRequestProperty("Accept", "application/octet-stream")
                        setRequestProperty("User-Agent", "Deeplink-Updater")
                    }
                    val code = connection.responseCode
                    if (code !in 200..299) throw java.io.IOException("HTTP $code")
                    val total = connection.contentLengthLong
                    connection.inputStream.use { input ->
                        file.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var done = 0L
                            var lastPercent = -1
                            while (true) {
                                val read = input.read(buffer)
                                if (read <= 0) {
                                    break
                                }
                                output.write(buffer, 0, read)
                                done += read
                                val percent = if (total > 0) ((done * 100) / total).toInt() else -1
                                if (percent != lastPercent) {
                                    lastPercent = percent
                                    emitJs(
                                        "window.__dsApkProgress && " +
                                            "window.__dsApkProgress('downloading',$done,$total)"
                                    )
                                }
                            }
                        }
                    }
                    if (file.length() <= 0L) {
                        throw java.io.IOException("empty body")
                    }
                    updateApkFile = file
                    record("update", "APK 下载完成 ${file.length()} bytes")
                    copyApkToDownloads(file, safeName)
                    emitJs(
                        "window.__dsApkProgress && " +
                            "window.__dsApkProgress('ready',${file.length()},${file.length()})"
                    )
                    runOnUiThread { installApkFile(file) }
                    updateDownloading = false
                } catch (e: Exception) {
                    record("update", "APK 下载失败 ${e.javaClass.simpleName}")
                    runCatching { file.delete() }
                    emitJs("window.__dsApkProgress && window.__dsApkProgress('error',0,0)")
                    updateDownloading = false
                } finally {
                    runCatching { connection?.disconnect() }
                }
            }.start()
            return true
        }

        @android.webkit.JavascriptInterface
        fun installUpdate(): Boolean {
            val file = updateApkFile
            if (file == null || !file.exists()) {
                return false
            }
            runOnUiThread { installApkFile(file) }
            return true
        }

        /** 当前是否已获得「安装未知应用」授权，前端据此决定按钮文案 */
        @android.webkit.JavascriptInterface
        fun canInstallApk(): Boolean = canRequestPackageInstalls()

        /** 主动打开「安装未知应用」授权页 */
        @android.webkit.JavascriptInterface
        fun openInstallSettings(): Boolean = openUnknownSourcesSettings()

    }

    /** Harness 账号：登录 / 刷新 / 退出 */
    inner class AuthBridge {
        @android.webkit.JavascriptInterface
        fun cached(): String = auth.cached()

        /** 账号通道对话时，前端需要用它代替 API Key（x-dsh-auth-token） */
        @android.webkit.JavascriptInterface
        fun token(): String = auth.token()

        @android.webkit.JavascriptInterface
        fun signIn() {
            auth.signIn()
        }

        /** 接口管理：再登录一个 DSH 账号（成功后存入 LocalAccounts） */
        @android.webkit.JavascriptInterface
        fun loginDsh() {
            pendingDshAdd = true
            auth.signIn()
        }

        @android.webkit.JavascriptInterface
        fun refresh() {
            auth.refresh()
        }

        @android.webkit.JavascriptInterface
        fun signOut() {
            auth.signOut()
        }
    }

    /** 本地多账号（API / DSH / DS 网页）管理：只做增删改查与余额，令牌不出原生层太久 */
    inner class LocalAccountsBridge {
        @android.webkit.JavascriptInterface
        fun list(): String = localAccounts.listJson()

        @android.webkit.JavascriptInterface
        fun addApi(name: String, key: String, baseUrl: String): String =
            localAccounts.addApi(name, key, baseUrl)

        @android.webkit.JavascriptInterface
        fun addDsh(name: String, token: String, avatar: String, email: String): String =
            localAccounts.addDsh(name, token, avatar, email)

        @android.webkit.JavascriptInterface
        fun addDs(name: String, token: String, avatar: String): String =
            localAccounts.addDs(name, token, avatar)

        @android.webkit.JavascriptInterface
        fun addDsImported(name: String, token: String, avatar: String, uid: String): String =
            localAccounts.addDsImported(name, token, avatar, uid)

        /** 旧 DS 账号没有昵称/头像时，用官方当前用户接口补一次 */
        @android.webkit.JavascriptInterface
        fun refreshDsProfile(accountId: String, force: Boolean) {
            localAccounts.refreshDsProfile(accountId, force)
        }

        @android.webkit.JavascriptInterface
        fun dsSearch(accountId: String, query: String, beforeSeqId: String, requestId: String) {
            localAccounts.dsSearch(accountId, query, beforeSeqId, requestId)
        }

        @android.webkit.JavascriptInterface
        fun dsUsage(accountId: String, requestId: String) {
            localAccounts.dsUsage(accountId, requestId)
        }

        /** 打开内置网页登录；accountId 非空表示重新登录已有账号 */
        @android.webkit.JavascriptInterface
        fun loginDs(accountId: String) {
            pendingDsAccountId = accountId
            startActivityForResult(Intent(this@MainActivity, DsWebLoginActivity::class.java), REQ_DS_LOGIN)
        }

        @android.webkit.JavascriptInterface
        fun migrateLegacyApi(key: String): String = localAccounts.migrateLegacyApi(key)

        @android.webkit.JavascriptInterface
        fun rename(id: String, name: String): String = localAccounts.rename(id, name)

        @android.webkit.JavascriptInterface
        fun remove(id: String): String = localAccounts.remove(id)

        @android.webkit.JavascriptInterface
        fun setModels(id: String, modelsJson: String): String =
            localAccounts.setModels(id, modelsJson)

        @android.webkit.JavascriptInterface
        fun setDefaultModel(id: String, model: String): String =
            localAccounts.setDefaultModel(id, model)

        @android.webkit.JavascriptInterface
        fun setEnabled(id: String, enabled: Boolean): String =
            localAccounts.setEnabled(id, enabled)

        @android.webkit.JavascriptInterface
        fun refreshBalance(id: String) {
            localAccounts.refreshBalance(id)
        }

        @android.webkit.JavascriptInterface
        fun dsList(accountId: String, cursor: String, requestId: String) {
            localAccounts.dsList(accountId, cursor, requestId)
        }

        @android.webkit.JavascriptInterface
        fun dsDetail(accountId: String, sessionId: String, requestId: String) {
            localAccounts.dsDetail(accountId, sessionId, requestId)
        }

        @android.webkit.JavascriptInterface
        fun dsAction(
            accountId: String,
            sessionId: String,
            action: String,
            title: String,
            pinned: Boolean,
            requestId: String,
        ) {
            localAccounts.dsAction(accountId, sessionId, action, title, pinned, requestId)
        }

        @android.webkit.JavascriptInterface
        fun dsShare(accountId: String, sessionId: String, messageIdsJson: String, requestId: String) {
            localAccounts.dsShare(accountId, sessionId, messageIdsJson, requestId)
        }

        @android.webkit.JavascriptInterface
        fun dsFeedback(accountId: String, sessionId: String, messageId: String, type: String, requestId: String) {
            localAccounts.dsFeedback(accountId, sessionId, messageId, type, requestId)
        }
    }

    /** DS 网页聊天：把页面请求转给隐藏 WebView 引擎 */
    inner class DsChatBridge {
        @android.webkit.JavascriptInterface
        fun start(
            accountId: String,
            sessionId: String,
            prompt: String,
            thinking: Boolean,
            search: Boolean,
            refFileIds: String,
            requestId: String,
        ) {
            runOnUiThread {
                dsEngine().start(requestId, accountId, sessionId, prompt, thinking, search, refFileIds)
            }
        }

        /** 本地 DS 账号的「重新生成」：直接走官方接口，不经过中继服务器 */
        @android.webkit.JavascriptInterface
        fun regenerate(
            accountId: String,
            sessionId: String,
            chatMessageId: String,
            parentMessageId: String,
            thinking: Boolean,
            search: Boolean,
            requestId: String,
        ) {
            runOnUiThread {
                dsEngine().regenerate(
                    requestId,
                    accountId,
                    sessionId,
                    chatMessageId,
                    parentMessageId,
                    thinking,
                    search,
                )
            }
        }

        /** 本地 DS 账号的「编辑提问」 */
        @android.webkit.JavascriptInterface
        fun edit(
            accountId: String,
            sessionId: String,
            messageId: String,
            prompt: String,
            thinking: Boolean,
            search: Boolean,
            requestId: String,
        ) {
            runOnUiThread {
                dsEngine().edit(requestId, accountId, sessionId, messageId, prompt, thinking, search)
            }
        }

        @android.webkit.JavascriptInterface
        fun upload(
            accountId: String,
            base64: String,
            name: String,
            mime: String,
            requestId: String,
        ) {
            runOnUiThread {
                dsEngine().upload(requestId, accountId, base64, name, mime)
            }
        }

        @android.webkit.JavascriptInterface
        fun download(url: String, requestId: String) {
            runOnUiThread {
                dsEngine().download(url, requestId)
            }
        }

        @android.webkit.JavascriptInterface
        fun stop(requestId: String) {
            runOnUiThread {
                dsEngine().stop(requestId)
            }
        }
    }

    /** 生成期间的唤醒锁：退到后台时保持网络与 CPU，避免回答被系统中断 */
    inner class PowerBridge {
        @android.webkit.JavascriptInterface
        fun begin() {
            runOnUiThread {
                try {
                    if (wakeLock == null) {
                        val power = getSystemService(POWER_SERVICE) as android.os.PowerManager
                        wakeLock = power.newWakeLock(
                            android.os.PowerManager.PARTIAL_WAKE_LOCK,
                            "dschat:stream"
                        ).apply { acquire(10 * 60 * 1000L) }
                    }
                } catch (_: Exception) {
                }
            }
        }

        @android.webkit.JavascriptInterface
        fun end() {
            runOnUiThread {
                try {
                    wakeLock?.takeIf { it.isHeld }?.release()
                } catch (_: Exception) {
                }
                wakeLock = null
            }
        }
    }

    /** 保存网页生成的下载文件（历史记录 ZIP）到系统「下载」目录，按块写入以控制内存 */
    inner class FileBridge {
        /** 把网页传来的附件写入缓存目录，交给系统默认应用打开（预览已发送的照片 / 文件） */
        @android.webkit.JavascriptInterface
        fun openFile(base64: String, name: String, mime: String) {
            runOnUiThread {
                try {
                    val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                    val dir = File(cacheDir, "open").apply { mkdirs() }
                    val safeName = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "file" }
                    val target = File(dir, safeName)
                    target.writeBytes(bytes)
                    val uri = FileProvider.getUriForFile(
                        this@MainActivity,
                        "$packageName.fileprovider",
                        target,
                    )
                    val type = mime.ifBlank { "application/octet-stream" }
                    val intent = Intent(Intent.ACTION_VIEW).apply {
                        setDataAndType(uri, type)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    startActivity(intent)
                } catch (_: Exception) {
                }
            }
        }

        /** 打开系统文件选择器挑选历史 ZIP，选完由原生复制并回调前端 */
        @android.webkit.JavascriptInterface
        fun pickArchive() {
            this@MainActivity.pickArchive()
        }

        /** 前端轮询导入包准备状态；拿到 ready 后自行 fetch /local/import.zip */
        @android.webkit.JavascriptInterface
        fun archiveState(): String = archiveState

        @android.webkit.JavascriptInterface
        fun resetArchiveState() {
            archiveState = org.json.JSONObject().put("state", "idle").toString()
        }

        /** 前端已经读完导入包：立刻删掉私有目录里的副本，避免 100MB+ 常驻 */
        @android.webkit.JavascriptInterface
        fun releaseArchive() {
            archiveState = org.json.JSONObject().put("state", "idle").toString()
            Thread {
                try {
                    File(filesDir, "shared/import.zip").delete()
                } catch (_: Exception) {
                }
            }.start()
        }

        /** 前端取走系统分享进来的文件（JSON 数组字符串），取走即清空队列 */
        @android.webkit.JavascriptInterface
        fun takeSharedFiles(): String = synchronized(pendingShareFiles) {
            val array = JSONArray()
            for (item in pendingShareFiles) {
                array.put(item)
            }
            pendingShareFiles.clear()
            array.toString()
        }

        /** 前端读取完分享文件后释放对应的批次目录 */
        @android.webkit.JavascriptInterface
        fun releaseSharedFiles(batches: String) {
            Thread {
                try {
                    val root = File(filesDir, "shared/share").canonicalFile
                    val array = JSONArray(batches)
                    for (i in 0 until array.length()) {
                        val id = array.optString(i)
                        if (!id.matches(Regex("[A-Za-z0-9_-]+"))) continue
                        val dir = File(root, id)
                        if (dir.canonicalPath.startsWith(root.path + File.separator)) {
                            dir.deleteRecursively()
                        }
                    }
                } catch (_: Exception) {
                }
            }.start()
        }

        @android.webkit.JavascriptInterface
        fun begin(name: String): Boolean {
            record("file", "开始保存文件 ext=${name.substringAfterLast('.', "")}")
            closeSaveStream()
            val safeName = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty {
                "deepseek_data.zip"
            }
            return try {
                val mime =
                    if (safeName.endsWith(".zip")) "application/zip" else "application/octet-stream"
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = android.content.ContentValues().apply {
                        put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, safeName)
                        put(android.provider.MediaStore.MediaColumns.MIME_TYPE, mime)
                        put(
                            android.provider.MediaStore.MediaColumns.RELATIVE_PATH,
                            android.os.Environment.DIRECTORY_DOWNLOADS
                        )
                    }
                    val uri = contentResolver.insert(
                        android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                        values,
                    ) ?: return false
                    saveStream = contentResolver.openOutputStream(uri)
                } else {
                    val dir = android.os.Environment.getExternalStoragePublicDirectory(
                        android.os.Environment.DIRECTORY_DOWNLOADS
                    )
                    dir.mkdirs()
                    saveStream = File(dir, safeName).outputStream()
                }
                saveName = safeName
                saveStream != null
            } catch (e: Exception) {
                closeSaveStream()
                false
            }
        }

        @android.webkit.JavascriptInterface
        fun append(base64: String): Boolean = try {
            val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
            saveStream?.write(bytes)
            true
        } catch (_: Exception) {
            false
        }

        @android.webkit.JavascriptInterface
        fun end() {
            record("file", "保存结束")
            val name = saveName
            closeSaveStream()
            if (name != null) {
                runOnUiThread {
                    android.widget.Toast.makeText(
                        this@MainActivity,
                        "已保存到「下载」：$name",
                        android.widget.Toast.LENGTH_LONG,
                    ).show()
                }
            }
        }

        @android.webkit.JavascriptInterface
        fun abort() {
            record("file", "保存中止")
            closeSaveStream()
        }

        /** 附件下载：拉起系统「保存到哪里」选择器，用户选完目录再写入 */
        @android.webkit.JavascriptInterface
        fun saveFile(base64: String, name: String, mime: String) {
            runOnUiThread {
                try {
                    val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                    val safeName = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "file" }
                    val type = mime.ifBlank {
                        val ext = safeName.substringAfterLast('.', "").lowercase()
                        android.webkit.MimeTypeMap.getSingleton()
                            .getMimeTypeFromExtension(ext)
                            ?: "application/octet-stream"
                    }
                    pendingSaveBytes = bytes
                    pendingSaveName = safeName
                    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        setType(type)
                        putExtra(Intent.EXTRA_TITLE, safeName)
                    }
                    startActivityForResult(intent, REQ_SAVE_FILE)
                } catch (e: Exception) {
                    pendingSaveBytes = null
                    android.widget.Toast.makeText(
                        this@MainActivity,
                        "保存失败：${e.message ?: "未知错误"}",
                        android.widget.Toast.LENGTH_SHORT,
                    ).show()
                }
            }
        }

        /** 存储分析：后台统计应用数据目录，避免在主线程遍历大目录 */
        @android.webkit.JavascriptInterface
        fun storageInfo(requestId: String) {
            Thread {
                try {
                    val dataDir = java.io.File(applicationInfo.dataDir)
                    val webview = sizeOfTree(java.io.File(dataDir, "app_webview"))
                    val webDirs = webCacheDirs(dataDir)
                    val cacheBytes = webDirs.sumOf { sizeOfTree(it) }
                    val cacheDirPath = cacheDir.canonicalPath + java.io.File.separator
                    val webInCacheDir = webDirs
                        .filter { it.canonicalPath.startsWith(cacheDirPath) }
                        .sumOf { sizeOfTree(it) }
                    val tempCacheBytes =
                        (sizeOfTree(cacheDir) - webInCacheDir).coerceAtLeast(0L)
                    val json = org.json.JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("total", sizeOfTree(dataDir))
                        .put("webview", webview)
                        .put("cache", cacheBytes)
                        .put("tempCache", tempCacheBytes)
                        .put("asr", localAsr.totalBytes())
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__dsStorageInfo && window.__dsStorageInfo($json)",
                            null,
                        )
                    }
                } catch (e: Exception) {
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__dsStorageInfo && window.__dsStorageInfo(" +
                                org.json.JSONObject()
                                    .put("requestId", requestId)
                                    .put("ok", false)
                                    .put("error", e.message ?: "统计失败") +
                                ")",
                            null,
                        )
                    }
                }
            }.start()
        }

        @android.webkit.JavascriptInterface
        fun clearWebCache(requestId: String) {
            runOnUiThread {
                try {
                    webView.clearCache(true)
                } catch (_: Exception) {
                }
                try {
                    dsEngine?.clearCache()
                } catch (_: Exception) {
                }
                // Service Worker 的 CacheStorage 也通过页面 API 清一次
                try {
                    webView.evaluateJavascript(
                        "(function(){try{if(window.caches){caches.keys().then(function(ks){ks.forEach(function(k){caches.delete(k)})})}}catch(e){}})()",
                        null,
                    )
                } catch (_: Exception) {
                }
                Thread {
                    // 等 WebView 自己的 clearCache 落盘后再清理磁盘缓存目录；多轮重试避免并发写入导致残留
                    try {
                        Thread.sleep(180)
                    } catch (_: Exception) {
                    }
                    try {
                        val dataDir = java.io.File(applicationInfo.dataDir)
                        val cleared = clearCacheDirsWithRetry { webCacheDirs(dataDir) }
                        val json = org.json.JSONObject()
                            .put("requestId", requestId)
                            .put("ok", true)
                            .put("freed", cleared.first)
                            .put("cache", cleared.second)
                        runOnUiThread {
                            webView.evaluateJavascript(
                                "window.__dsWebCacheCleared && window.__dsWebCacheCleared($json)",
                                null,
                            )
                        }
                    } catch (e: Exception) {
                        val json = org.json.JSONObject()
                            .put("requestId", requestId)
                            .put("ok", false)
                            .put("error", e.message ?: "清理失败")
                        runOnUiThread {
                            webView.evaluateJavascript(
                                "window.__dsWebCacheCleared && window.__dsWebCacheCleared($json)",
                                null,
                            )
                        }
                    }
                }.start()
            }
        }

        @android.webkit.JavascriptInterface
        fun clearTempCache(requestId: String) {
            Thread {
                try {
                    val dataDir = java.io.File(applicationInfo.dataDir)
                    val cleared = clearCacheDirsWithRetry { tempCacheDirs(dataDir) }
                    val json = org.json.JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("freed", cleared.first)
                        .put("tempCache", cleared.second)
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__dsTempCacheCleared && window.__dsTempCacheCleared($json)",
                            null,
                        )
                    }
                } catch (e: Exception) {
                    val json = org.json.JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "清理失败")
                    runOnUiThread {
                        webView.evaluateJavascript(
                            "window.__dsTempCacheCleared && window.__dsTempCacheCleared($json)",
                            null,
                        )
                    }
                }
            }.start()
        }

        /** 图片保存：直接进系统相册，不弹保存位置选择器 */
        @android.webkit.JavascriptInterface
        fun saveImageToAlbum(base64: String, name: String): Boolean {
            return try {
                val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                saveImageToAlbumBytes(bytes, name)
            } catch (e: Exception) {
                false
            }
        }
    }

    private var pendingSaveBytes: ByteArray? = null
    private var pendingSaveName = ""
    private var pendingAlbumBytes: ByteArray? = null
    private var pendingAlbumName = ""

    private var wakeLock: android.os.PowerManager.WakeLock? = null
    private var saveStream: java.io.OutputStream? = null
    private var saveName: String? = null
    /** 导入包准备状态：idle / copying / ready / error / cancelled，前端通过轮询读取 */
    @Volatile
    private var archiveState: String =
        org.json.JSONObject().put("state", "idle").toString()

    /** 图片直接写入系统相册（Pictures/DeepSeek），不走“保存到哪里”选择器 */
    private fun saveImageToAlbumBytes(bytes: ByteArray, name: String): Boolean {
        val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "image.png" }
        if (Build.VERSION.SDK_INT <= 28 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
                PackageManager.PERMISSION_GRANTED
        ) {
            pendingAlbumBytes = bytes
            pendingAlbumName = safe
            runOnUiThread {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.WRITE_EXTERNAL_STORAGE),
                    REQ_SAVE_IMAGE
                )
            }
            return false
        }
        return try {
            if (Build.VERSION.SDK_INT >= 29) {
                val values = android.content.ContentValues().apply {
                    put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, safe)
                    put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/png")
                    put(
                        android.provider.MediaStore.Images.Media.RELATIVE_PATH,
                        android.os.Environment.DIRECTORY_PICTURES + "/DeepSeek"
                    )
                    put(android.provider.MediaStore.Images.Media.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(
                    android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    values
                ) ?: return false
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) }
                values.clear()
                values.put(android.provider.MediaStore.Images.Media.IS_PENDING, 0)
                contentResolver.update(uri, values, null, null)
            } else {
                val dir = File(
                    android.os.Environment.getExternalStoragePublicDirectory(
                        android.os.Environment.DIRECTORY_PICTURES
                    ),
                    "DeepSeek"
                ).apply { mkdirs() }
                val file = File(dir, safe)
                file.outputStream().use { it.write(bytes) }
                android.media.MediaScannerConnection.scanFile(
                    this@MainActivity,
                    arrayOf(file.absolutePath),
                    arrayOf("image/png"),
                    null
                )
            }
            runOnUiThread {
                android.widget.Toast.makeText(
                    this@MainActivity,
                    "已保存到系统相册",
                    android.widget.Toast.LENGTH_SHORT
                ).show()
            }
            true
        } catch (e: Exception) {
            runOnUiThread {
                android.widget.Toast.makeText(
                    this@MainActivity,
                    "保存图片失败：${e.message ?: "未知错误"}",
                    android.widget.Toast.LENGTH_LONG
                ).show()
            }
            false
        }
    }

    private fun closeSaveStream() {
        try {
            saveStream?.close()
        } catch (_: Exception) {
        }
        saveStream = null
        saveName = null
    }

    /** 清理 files/shared 下的导入包、语音临时文件与过期的分享缓存 */
    private fun cleanupSharedTemps() {
        Thread {
            try {
                val dir = File(filesDir, "shared")
                File(dir, "import.zip").delete()
                File(dir, "voice.wav").delete()
                val shareRoot = File(dir, "share")
                val expireBefore = System.currentTimeMillis() - 24L * 60 * 60 * 1000
                shareRoot.listFiles()?.forEach { child ->
                    try {
                        if (child.isDirectory && child.lastModified() < expireBefore) {
                            child.deleteRecursively()
                        }
                    } catch (_: Exception) {
                    }
                }
            } catch (_: Exception) {
            }
        }.start()
    }

    /** 只统计/清理真正的 WebView 缓存目录，避免把照片、更新包等临时文件算作网页缓存 */
    private fun webCacheDirs(dataDir: java.io.File): List<java.io.File> {
        val result = mutableListOf<java.io.File>()
        result.add(java.io.File(cacheDir, "WebView"))
        result.add(java.io.File(cacheDir, "org.chromium.android_webview"))
        result.add(java.io.File(cacheDir, "webview_cache"))
        result.add(java.io.File(cacheDir, "http-cache"))
        val defaultDir = java.io.File(dataDir, "app_webview/Default")
        defaultDir.listFiles()?.forEach { child ->
            if (child.isDirectory && child.name.contains("Cache", ignoreCase = true)) {
                result.add(child)
            }
        }
        result.add(java.io.File(defaultDir, "HTTP Cache"))
        result.add(java.io.File(defaultDir, "Service Worker/CacheStorage"))
        result.add(java.io.File(defaultDir, "Service Worker/ScriptCache"))
        result.add(java.io.File(dataDir, "app_webview/GPUCache"))
        result.add(java.io.File(dataDir, "code_cache"))
        return result.distinctBy { it.canonicalPath }
    }

    /** cacheDir 里除 WebView 缓存之外的临时文件（照片缩略图、更新包、临时打开文件等） */
    private fun tempCacheDirs(dataDir: java.io.File): List<java.io.File> {
        val webNames = setOf(
            "WebView",
            "org.chromium.android_webview",
            "webview_cache",
            "http-cache",
        )
        val result = mutableListOf<java.io.File>()
        cacheDir.listFiles()?.forEach { child ->
            if (child.name !in webNames) {
                result.add(child)
            }
        }
        return result
    }

    /** 多轮重试清理缓存目录，返回（释放字节数, 剩余字节数） */
    private fun clearCacheDirsWithRetry(dirsProvider: () -> List<java.io.File>): Pair<Long, Long> {
        val initial = dirsProvider().sumOf { sizeOfTree(it) }
        var remaining = initial
        for (pass in 0 until 6) {
            for (dir in dirsProvider()) {
                deleteChildren(dir)
            }
            remaining = dirsProvider().sumOf { sizeOfTree(it) }
            if (remaining <= 0L) {
                break
            }
            if (pass < 5) {
                try {
                    Thread.sleep(if (pass == 0) 140L else 240L)
                } catch (_: Exception) {
                }
            }
        }
        val freed = (initial - remaining).coerceAtLeast(0L)
        return freed to remaining
    }

    private fun sizeOfTree(file: java.io.File): Long {
        if (!file.exists()) return 0L
        if (file.isFile) return file.length()
        var sum = 0L
        file.listFiles()?.forEach { child -> sum += sizeOfTree(child) }
        return sum
    }

    /** 清空目录内容但保留目录本身，避免正在运行的 WebView 丢失路径 */
    private fun deleteChildren(dir: java.io.File) {
        if (!dir.exists()) return
        if (dir.isFile) {
            deleteFileBestEffort(dir)
            return
        }
        dir.listFiles()?.forEach { child ->
            if (child.isDirectory) {
                deleteChildren(child)
                child.delete()
            } else {
                deleteFileBestEffort(child)
            }
        }
    }

    private fun deleteFileBestEffort(file: java.io.File) {
        if (file.delete()) return
        try {
            file.setWritable(true)
            file.delete()
        } catch (_: Exception) {
        }
    }

    private var shareRenderWebView: WebView? = null
    private var shareRenderPayload = ""
    private var shareRenderToken = 0
    private var shareRenderTimeout: Runnable? = null
    private val shareMaxHeightPx = 24000

    private fun emitShareImageDone(ok: Boolean) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__dsShareImageDone && window.__dsShareImageDone($ok)",
                null
            )
        }
    }

    private fun cleanupShareRender() {
        val view = shareRenderWebView
        shareRenderWebView = null
        shareRenderTimeout?.let { runnable ->
            try {
                view?.removeCallbacks(runnable)
            } catch (_: Exception) {
            }
        }
        shareRenderTimeout = null
        if (view != null) {
            try {
                (view.parent as? android.view.ViewGroup)?.removeView(view)
            } catch (_: Exception) {
            }
            try {
                view.destroy()
            } catch (_: Exception) {
            }
        }
    }

    private fun startShareRender(payload: String, requestId: String) {
        cleanupShareRender()
        shareRenderPayload = payload
        val token = ++shareRenderToken
        val wv = WebView(this)
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = false
            textZoom = 100
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/local/", SharedFileHandler())
            .addPathHandler("/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? = assetLoader.shouldInterceptRequest(request.url)
        }
        wv.addJavascriptInterface(object {
            @android.webkit.JavascriptInterface
            fun getPayload(): String = shareRenderPayload

            @android.webkit.JavascriptInterface
            fun ready(height: Int) {
                runOnUiThread {
                    if (shareRenderToken == token) {
                        shareRenderTimeout?.let { runnable ->
                            try {
                                wv.removeCallbacks(runnable)
                            } catch (_: Exception) {
                            }
                        }
                        shareRenderTimeout = null
                        captureShareRender(wv, height, token)
                    }
                }
            }
        }, "AndroidShare")
        val dm = resources.displayMetrics
        val widthPx = Math.round(360f * dm.density)
        val content = findViewById<android.view.ViewGroup>(android.R.id.content)
        val params = android.widget.FrameLayout.LayoutParams(widthPx, 100)
        content.addView(wv, params)
        wv.translationX = 20000f
        shareRenderWebView = wv
        wv.loadUrl("https://appassets.androidplatform.net/www/index.html?shareRender=1")
        val timeout = Runnable {
            if (shareRenderToken == token && shareRenderWebView === wv) {
                cleanupShareRender()
                emitShareImageDone(false)
            }
        }
        shareRenderTimeout = timeout
        wv.postDelayed(timeout, 25000)
    }

    private fun captureShareRender(wv: WebView, heightCss: Int, token: Int, force: Boolean = false) {
        if (shareRenderToken != token || shareRenderWebView !== wv) {
            return
        }
        if (isFinishing || isDestroyed) {
            cleanupShareRender()
            emitShareImageDone(false)
            return
        }
        val dm = resources.displayMetrics
        val widthPx = Math.round(360f * dm.density)
        val requestedHeightPx = Math.max(
            200,
            Math.ceil((Math.max(1, heightCss) * dm.density).toDouble()).toInt()
        )
        if (requestedHeightPx > shareMaxHeightPx && !force) {
            try {
                android.app.AlertDialog.Builder(this)
                    .setTitle("对话过长")
                    .setMessage("当前对话过长，导出将截断对话内容，是否继续？")
                    .setPositiveButton("继续导出") { _, _ ->
                        captureShareRender(wv, heightCss, token, true)
                    }
                    .setNegativeButton("取消") { _, _ ->
                        if (shareRenderToken == token) {
                            cleanupShareRender()
                            emitShareImageDone(false)
                        }
                    }
                    .setOnCancelListener {
                        if (shareRenderToken == token) {
                            cleanupShareRender()
                            emitShareImageDone(false)
                        }
                    }
                    .show()
            } catch (_: Exception) {
                cleanupShareRender()
                emitShareImageDone(false)
            }
            return
        }
        val heightPx = Math.min(shareMaxHeightPx, requestedHeightPx)
        wv.layoutParams = wv.layoutParams.apply {
            width = widthPx
            height = heightPx
        }
        wv.measure(
            android.view.View.MeasureSpec.makeMeasureSpec(widthPx, android.view.View.MeasureSpec.EXACTLY),
            android.view.View.MeasureSpec.makeMeasureSpec(heightPx, android.view.View.MeasureSpec.EXACTLY)
        )
        wv.layout(0, 0, widthPx, heightPx)
        wv.postDelayed({
            if (shareRenderToken != token) {
                return@postDelayed
            }
            try {
                val bitmap = android.graphics.Bitmap.createBitmap(
                    widthPx,
                    heightPx,
                    android.graphics.Bitmap.Config.ARGB_8888
                )
                val canvas = android.graphics.Canvas(bitmap)
                canvas.drawColor(Color.WHITE)
                wv.draw(canvas)
                val out = java.io.ByteArrayOutputStream()
                bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
                val ok = saveImageToAlbumBytes(
                    out.toByteArray(),
                    "deepseek-share-${System.currentTimeMillis()}.png"
                )
                bitmap.recycle()
                cleanupShareRender()
                emitShareImageDone(ok)
            } catch (e: Exception) {
                cleanupShareRender()
                android.widget.Toast.makeText(
                    this,
                    "生成图片失败：${e.message ?: "未知错误"}",
                    android.widget.Toast.LENGTH_LONG
                ).show()
                emitShareImageDone(false)
            }
        }, 280)
    }

    /** 把 /local/ 前缀映射到应用私有目录，供网页用 fetch 读取原生准备的文件 */
    inner class SharedFileHandler : WebViewAssetLoader.PathHandler {
        override fun handle(path: String): WebResourceResponse? {
            val root = File(filesDir, "shared").apply { mkdirs() }
            val file = File(root, path)
            if (!file.canonicalPath.startsWith(root.canonicalPath)) {
                return null
            }
            if (!file.isFile) {
                return WebResourceResponse(
                    "text/plain", "utf-8", 404, "Not Found", emptyMap(), null
                )
            }
            val mime = mimeForExtension(file.extension)
            // 必须显式 no-store：否则 WebView 会按 URL 缓存上一次（可能是别的文件）的响应
            return WebResourceResponse(
                mime,
                null,
                200,
                "OK",
                mapOf(
                    "Cache-Control" to "no-store, no-cache, must-revalidate",
                    "Pragma" to "no-cache",
                ),
                file.inputStream()
            )
        }
    }

    /** 原生文件选择器：考的是「把选中文件复制到应用目录再交给网页」，绕开 WebView 读 content:// 大文件的问题 */
    private fun pickArchive() {
        runOnUiThread {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    // 不同文件管理器给 ZIP 的 MIME 不一致，放开类型由我们自己做格式校验
                    type = "*/*"
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                archiveState = org.json.JSONObject().put("state", "idle").toString()
                startActivityForResult(intent, REQ_PICK_ARCHIVE)
            } catch (e: Exception) {
                emitJs("window.__dsArchiveError && window.__dsArchiveError('无法打开文件选择器')")
            }
        }
    }

    private fun importArchiveFromUri(uri: Uri) {
        archiveState = org.json.JSONObject().put("state", "copying").toString()
        emitJs("window.__dsArchiveBusy && window.__dsArchiveBusy(true)")
        Thread {
            try {
                val dir = File(filesDir, "shared").apply { mkdirs() }
                File(dir, "import.zip").delete()
                val target = File(dir, "import.zip")
                contentResolver.openInputStream(uri).use { input ->
                    if (input == null) {
                        throw IllegalStateException("无法读取所选文件")
                    }
                    target.outputStream().use { output -> input.copyTo(output, 128 * 1024) }
                }
                val name = displayName(uri) ?: "deepseek_data.zip"
                archiveState = org.json.JSONObject()
                    .put("state", "ready")
                    .put("name", name)
                    .put("size", target.length())
                    .toString()
                emitJs(
                    "window.__dsArchiveReady && window.__dsArchiveReady({" +
                        "url:'https://appassets.androidplatform.net/local/import.zip'," +
                        "name:${org.json.JSONObject.quote(name)}," +
                        "size:${target.length()}})"
                )
            } catch (e: Exception) {
                archiveState = org.json.JSONObject()
                    .put("state", "error")
                    .put("message", e.message ?: "读取文件失败")
                    .toString()
                emitJs(
                    "window.__dsArchiveError && window.__dsArchiveError(" +
                        "${org.json.JSONObject.quote(e.message ?: "读取文件失败")})"
                )
            } finally {
                emitJs("window.__dsArchiveBusy && window.__dsArchiveBusy(false)")
            }
        }.start()
    }

    private fun displayName(uri: Uri): String? {
        return try {
            contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (index >= 0 && cursor.moveToFirst()) cursor.getString(index) else null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun emitJs(script: String) {
        runOnUiThread { webView.evaluateJavascript(script, null) }
    }

    /** 从 Content-Disposition 里取文件名，取不到时用带日期的默认名 */
    private fun guessFileName(contentDisposition: String?): String {
        val match = Regex("filename=\"?([^\";]+)\"?").find(contentDisposition ?: "")
        val fromHeader = match?.groupValues?.getOrNull(1)
        if (!fromHeader.isNullOrBlank()) {
            return fromHeader
        }
        val stamp = java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US).format(java.util.Date())
        return "deepseek_data-$stamp.zip"
    }


    /**
     * 原生录音：AudioRecord 采 16kHz 单声道 PCM，停止时拼成 WAV 放在应用目录，
     * 前端用 /local/voice.wav 取回。比 WebView 的 getUserMedia 在安卓上可靠。
     */
    inner class VoiceBridge {
        @android.webkit.JavascriptInterface
        fun localAsrStatus(modelId: String): String = localAsr.status(modelId).toString()

        @android.webkit.JavascriptInterface
        fun localAsrDownload(modelId: String) {
            localAsr.ensureDownloaded(modelId)
        }

        @android.webkit.JavascriptInterface
        fun localAsrTranscribe(base64: String, modelId: String, requestId: String) {
            localAsr.transcribe(base64, modelId, requestId)
        }

        @android.webkit.JavascriptInterface
        fun localAsrRelease() {
            localAsr.release()
        }

        @android.webkit.JavascriptInterface
        fun localAsrClear(): Long = localAsr.clearDownloaded()

        @android.webkit.JavascriptInterface
        fun hasPermission(): Boolean =
            ContextCompat.checkSelfPermission(
                this@MainActivity,
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED

        @android.webkit.JavascriptInterface
        fun requestPermission() {
            runOnUiThread {
                ActivityCompat.requestPermissions(
                    this@MainActivity,
                    arrayOf(Manifest.permission.RECORD_AUDIO),
                    REQ_MIC
                )
            }
        }

        /** 返回 {"ok":true} 或 {"ok":false,"reason":"permission|busy|no_device"} */
        @android.webkit.JavascriptInterface
        fun start(): String {
            if (!hasPermission()) {
                return """{"ok":false,"reason":"permission"}"""
            }
            if (recording) {
                return """{"ok":false,"reason":"busy"}"""
            }
            val minBuffer = android.media.AudioRecord.getMinBufferSize(
                RECORD_RATE,
                android.media.AudioFormat.CHANNEL_IN_MONO,
                android.media.AudioFormat.ENCODING_PCM_16BIT,
            )
            if (minBuffer <= 0) {
                return """{"ok":false,"reason":"no_device"}"""
            }
            val recorder = try {
                android.media.AudioRecord(
                    android.media.MediaRecorder.AudioSource.MIC,
                    RECORD_RATE,
                    android.media.AudioFormat.CHANNEL_IN_MONO,
                    android.media.AudioFormat.ENCODING_PCM_16BIT,
                    maxOf(minBuffer * 2, 8192),
                )
            } catch (e: Exception) {
                return """{"ok":false,"reason":"no_device"}"""
            }
            if (recorder.state != android.media.AudioRecord.STATE_INITIALIZED) {
                recorder.release()
                return """{"ok":false,"reason":"no_device"}"""
            }
            val dir = File(filesDir, "shared").apply { mkdirs() }
            File(dir, "voice.wav").delete()
            val pcm = File(dir, "voice.pcm")
            pcm.delete()
            try {
                recorder.startRecording()
            } catch (e: Exception) {
                recorder.release()
                return """{"ok":false,"reason":"no_device"}"""
            }
            audioRecord = recorder
            recordPcm = pcm
            recording = true
            recordStartedAt = System.currentTimeMillis()
            recordThread = Thread {
                try {
                    java.io.BufferedOutputStream(pcm.outputStream(), 64 * 1024).use { out ->
                        val buffer = ShortArray(2048)
                        val bytes = ByteArray(buffer.size * 2)
                        while (recording) {
                            val read = recorder.read(buffer, 0, buffer.size)
                            if (read <= 0) {
                                continue
                            }
                            for (i in 0 until read) {
                                val sample = buffer[i].toInt()
                                bytes[i * 2] = (sample and 0xFF).toByte()
                                bytes[i * 2 + 1] = ((sample shr 8) and 0xFF).toByte()
                            }
                            out.write(bytes, 0, read * 2)
                            if (System.currentTimeMillis() - recordStartedAt >= MAX_RECORD_MS) {
                                recording = false
                                emitJs("window.__dsVoiceLimit && window.__dsVoiceLimit()")
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }.apply { isDaemon = true; start() }
            return """{"ok":true}"""
        }

        /** 停止并返回 {"ok":true,"url":"..."}；没采到数据时 ok=false */
        @android.webkit.JavascriptInterface
        fun stop(): String {
            val recorder = audioRecord
            recording = false
            try {
                recordThread?.join(1200)
            } catch (_: Exception) {
            }
            recordThread = null
            try {
                if (recorder != null && recorder.state == android.media.AudioRecord.STATE_INITIALIZED) {
                    recorder.stop()
                }
            } catch (_: Exception) {
            }
            try {
                recorder?.release()
            } catch (_: Exception) {
            }
            audioRecord = null
            val pcm = recordPcm
            recordPcm = null
            if (pcm == null || !pcm.isFile || pcm.length() < 2) {
                pcm?.delete()
                return """{"ok":false,"reason":"empty"}"""
            }
            return try {
                val target = File(pcm.parentFile, "voice.wav")
                writeWav(pcm, target)
                pcm.delete()
                """{"ok":true,"url":"https://appassets.androidplatform.net/local/voice.wav?v=${System.currentTimeMillis()}","size":${target.length()}}"""
            } catch (e: Exception) {
                """{"ok":false,"reason":"write"}"""
            }
        }

        @android.webkit.JavascriptInterface
        fun cancel() {
            recording = false
            try {
                recordThread?.join(600)
            } catch (_: Exception) {
            }
            recordThread = null
            try {
                audioRecord?.release()
            } catch (_: Exception) {
            }
            audioRecord = null
            recordPcm?.delete()
            recordPcm = null
        }
    }

    /** 给裸 PCM 加 44 字节 WAV 头（16kHz / 单声道 / 16-bit） */
    private fun writeWav(pcm: File, target: File) {
        val dataLength = pcm.length().toInt()
        java.io.BufferedOutputStream(target.outputStream(), 64 * 1024).use { out ->
            val header = java.nio.ByteBuffer.allocate(44).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            header.put("RIFF".toByteArray())
            header.putInt(36 + dataLength)
            header.put("WAVE".toByteArray())
            header.put("fmt ".toByteArray())
            header.putInt(16)
            header.putShort(1)
            header.putShort(1)
            header.putInt(RECORD_RATE)
            header.putInt(RECORD_RATE * 2)
            header.putShort(2)
            header.putShort(16)
            header.put("data".toByteArray())
            header.putInt(dataLength)
            out.write(header.array())
            pcm.inputStream().use { it.copyTo(out, 64 * 1024) }
        }
    }

    /** 暴露少量原生能力给前端（最近照片等） */
    inner class MediaBridge {
        @android.webkit.JavascriptInterface
        fun ping(): String = "ok"

        /** 返回相册最近 N 张图片的缩略图（data URI），供快捷面板预览 */
        @android.webkit.JavascriptInterface
        fun getRecentPhotos(limit: Int): String {
            val result = org.json.JSONArray()
            val projection = arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DATE_ADDED,
            )
            try {
                contentResolver.query(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    projection,
                    null,
                    null,
                    "${MediaStore.Images.Media.DATE_ADDED} DESC",
                )?.use { cursor ->
                    val idColumn = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                    var count = 0
                    while (cursor.moveToNext() && count < limit) {
                        val id = cursor.getLong(idColumn)
                        val uri = android.content.ContentUris.withAppendedId(
                            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                            id,
                        )
                        val thumb = loadThumbnail(uri)
                        if (!thumb.isNullOrEmpty()) {
                            result.put(
                                org.json.JSONObject().apply {
                                    put("id", id.toString())
                                    put("thumb", thumb)
                                }
                            )
                            count++
                        }
                    }
                }
            } catch (_: Exception) {
            }
            return result.toString()
        }

        /** 预览图缓存：同一张图重复打开面板时不再解码 */
        private val previewCache = android.util.LruCache<String, String>(48)

        /** 只列最近照片的 id 与时间，不做解码，供前端做增量比对（很轻） */
        @android.webkit.JavascriptInterface
        fun listRecentPhotos(limit: Int): String {
            val result = org.json.JSONArray()
            val projection = arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DATE_ADDED,
            )
            try {
                contentResolver.query(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    projection,
                    null,
                    null,
                    "${MediaStore.Images.Media.DATE_ADDED} DESC",
                )?.use { cursor ->
                    val idColumn = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                    val dateColumn = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_ADDED)
                    var count = 0
                    while (cursor.moveToNext() && count < limit) {
                        result.put(
                            org.json.JSONObject().apply {
                                put("id", cursor.getLong(idColumn).toString())
                                put("dateAdded", cursor.getLong(dateColumn))
                            }
                        )
                        count++
                    }
                }
            } catch (_: Exception) {
            }
            return result.toString()
        }

        /** 单张预览：按长边解码到 size，JPEG 85，够清晰又不至于传几 MB 的 base64 */
        @android.webkit.JavascriptInterface
        fun getPhotoPreview(id: String, size: Int): String {
            val target = size.coerceIn(240, 720)
            val key = "$id@$target"
            previewCache.get(key)?.let { return it }
            return try {
                val uri = android.content.ContentUris.withAppendedId(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    id.toLong(),
                )
                val options = android.graphics.BitmapFactory.Options().apply {
                    inJustDecodeBounds = true
                }
                contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, options)
                }
                var sample = 1
                val longest = maxOf(options.outWidth, options.outHeight)
                while (longest / sample > target * 2) {
                    sample *= 2
                }
                val decodeOptions = android.graphics.BitmapFactory.Options().apply {
                    inSampleSize = sample
                }
                val bitmap = contentResolver.openInputStream(uri)?.use {
                    android.graphics.BitmapFactory.decodeStream(it, null, decodeOptions)
                } ?: return ""
                val scale = target.toFloat() / maxOf(bitmap.width, bitmap.height)
                val scaled = if (scale < 1f) {
                    android.graphics.Bitmap.createScaledBitmap(
                        bitmap,
                        (bitmap.width * scale).toInt().coerceAtLeast(1),
                        (bitmap.height * scale).toInt().coerceAtLeast(1),
                        true,
                    )
                } else {
                    bitmap
                }
                val stream = java.io.ByteArrayOutputStream()
                scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, 85, stream)
                if (scaled !== bitmap) {
                    scaled.recycle()
                }
                bitmap.recycle()
                val data = "data:image/jpeg;base64," + android.util.Base64.encodeToString(
                    stream.toByteArray(),
                    android.util.Base64.NO_WRAP,
                )
                previewCache.put(key, data)
                data
            } catch (_: Exception) {
                ""
            }
        }

        /** 读取选中照片的原图（data URI），供上传 */
        @android.webkit.JavascriptInterface
        fun getPhotoData(id: String): String {
            return try {
                val uri = android.content.ContentUris.withAppendedId(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    id.toLong(),
                )
                val bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: return ""
                val mime = contentResolver.getType(uri) ?: "image/jpeg"
                "data:$mime;base64," + android.util.Base64.encodeToString(
                    bytes,
                    android.util.Base64.NO_WRAP,
                )
            } catch (_: Exception) {
                ""
            }
        }

        private fun loadThumbnail(uri: Uri): String? {
            return try {
                val bitmap = if (Build.VERSION.SDK_INT >= 29) {
                    contentResolver.loadThumbnail(uri, android.util.Size(240, 240), null)
                } else {
                    MediaStore.Images.Media.getBitmap(contentResolver, uri)
                }
                val stream = java.io.ByteArrayOutputStream()
                val scaled = android.graphics.Bitmap.createScaledBitmap(
                    bitmap,
                    minOf(240, bitmap.width),
                    minOf(240, bitmap.height),
                    true,
                )
                scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, 70, stream)
                "data:image/jpeg;base64," + android.util.Base64.encodeToString(
                    stream.toByteArray(),
                    android.util.Base64.NO_WRAP,
                )
            } catch (_: Exception) {
                null
            }
        }
    }

    companion object {
        private const val REQ_FILE = 1001
        private const val REQ_CAMERA = 1002
        private const val REQ_PERMISSION = 1003
        private const val REQ_MIC = 1005
        private const val PREFS = "ds_settings"
        private const val KEY_WEBVIEW_DEBUG = "webview_debug"
        private const val KEY_LAST_DARK = "last_dark"
        private const val REQ_APP_PERMISSION = 1006
        private const val REQ_DS_LOGIN = 1007
        private const val RECORD_RATE = 16000
        private const val MAX_RECORD_MS = 120_000L
        private const val REQ_PICK_ARCHIVE = 1004
        private const val REQ_SAVE_FILE = 1008
        private const val REQ_SAVE_IMAGE = 1009
        /** 原生日志环形缓冲的行数上限 */
        private const val NATIVE_LOG_MAX = 400
    }
}
