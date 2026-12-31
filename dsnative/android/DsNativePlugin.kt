package dev.mygo

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentCallbacks
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Rect
import android.media.ExifInterface
import android.media.MediaScannerConnection
import android.net.Uri
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.view.WindowManager
import android.view.inputmethod.CursorAnchorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.OnBackPressedDispatcherOwner
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.core.view.WindowInsetsCompat
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.BufferedWriter
import java.io.FileOutputStream
import java.io.OutputStreamWriter
import android.widget.Toast
import java.util.concurrent.Executors
import kotlin.math.abs

class DsNativePlugin : MyGoPlugin {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var hookedActivity: Activity? = null

    /* ---------- key / IME state ---------- */
    private var composerNewlineActionEnabled = false
    private var composerTextFocused = false
    private val newlineMenuId = 0x4c4e
    private var composerInputActive = false
    private var hardwareModifiersMask = 0
    private var keyTestActive = false
    private var keyFloatActive = false
    private var lastForwardedKeyStamp = Long.MIN_VALUE

    @Volatile
    private var cachedImePackage = ""

    @Volatile
    private var cachedImePackageAt = 0L

    private var imeAnchorValid = false
    private var imeAnchorX = 0f
    private var imeAnchorY = 0f
    private var imeAnchorTop = 0f
    private var imeAnchorBottom = 0f
    private var imeAnchorSelStart = 0
    private var imeAnchorSelEnd = 0

    /* ---------- hardware Enter / WeChat Shift state ---------- */
    private var swallowedEnterDownTime = Long.MIN_VALUE
    private var swallowedEnterUpTime = Long.MIN_VALUE
    private var wechatShiftKeyCode = 0
    private var wechatShiftSolo = false
    private var wakeLock: PowerManager.WakeLock? = null
    private var wakeLockCount = 0
    private val wakeLockMu = Any()
    private var lastSystemDark: Boolean? = null
    private var imeDecor: View? = null
    private var imeListener: ViewTreeObserver.OnGlobalLayoutListener? = null
    private var lastImeCss = -1

    /* ---------- edge-to-edge safe area ---------- */
    private var mainWindowId = 0L
    private val edgeWebViews: MutableSet<WebView> =
        java.util.Collections.newSetFromMap(java.util.WeakHashMap<WebView, Boolean>())
    private var edgeApplyPending = false
    private var lastFullscreenLandscape: Boolean? = null
    @Volatile
    private var safeAreaJson = "{\"top\":0,\"left\":0,\"right\":0,\"bottom\":0}"

    @Volatile
    private var appLocale = "zh-CN"

    @Volatile
    private var keyboardResize = true

    private fun tr(zh: String, en: String): String =
        if (appLocale.lowercase().startsWith("en")) en else zh

    private fun applyKeyboardResize() {
        val activity = hookedActivity ?: PluginHost.activity
        try {
            activity?.window?.setSoftInputMode(
                if (keyboardResize) WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE
                else WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
            )
        } catch (_: Exception) {
        }
        try {
            HostImpl.windows.values.filterIsInstance<WebWindow>().forEach { window ->
                val web = window.web
                if (edgeWebViews.contains(web)) {
                    applyEdgeMargins(web)
                    return@forEach
                }
                ViewCompat.setOnApplyWindowInsetsListener(web) { v, insets ->
                    if (!keyboardResize) {
                        val lp = v.layoutParams as? ViewGroup.MarginLayoutParams
                        if (lp != null) {
                            val bottom = HostImpl.bars.bottom
                            if (lp.bottomMargin != bottom) {
                                lp.bottomMargin = bottom
                                v.layoutParams = lp
                            }
                        }
                    }
                    insets
                }
                if (!keyboardResize) {
                    val lp = web.layoutParams as? ViewGroup.MarginLayoutParams
                    if (lp != null) {
                        val bottom = HostImpl.bars.bottom
                        if (lp.bottomMargin != bottom) {
                            lp.bottomMargin = bottom
                            web.layoutParams = lp
                        }
                    }
                }
            }
            HostImpl.root?.let { ViewCompat.requestApplyInsets(it) }
        } catch (_: Exception) {
        }
    }

    private fun scheduleEdgeApply() {
        if (edgeApplyPending) {
            return
        }
        edgeApplyPending = true
        main.post {
            edgeApplyPending = false
            applyEdgeToEdge()
        }
    }

    private fun ensureEdgeWeb(web: WebView) {
        if (!edgeWebViews.add(web)) {
            return
        }
        ViewCompat.setOnApplyWindowInsetsListener(web) { v, insets ->
            try {
                applyEdgeMargins(v as? WebView ?: web)
            } catch (_: Exception) {
            }
            insets
        }
        web.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            val webView = v as? WebView ?: return@addOnLayoutChangeListener
            if (!edgeWebViews.contains(webView)) {
                return@addOnLayoutChangeListener
            }
            val lp = webView.layoutParams as? ViewGroup.MarginLayoutParams ?: return@addOnLayoutChangeListener
            if (lp.leftMargin != 0 || lp.topMargin != 0 || lp.rightMargin != 0) {
                scheduleEdgeApply()
            }
        }
        try {
            web.requestApplyInsets()
        } catch (_: Exception) {
        }
    }

    private fun applyEdgeMargins(web: WebView) {
        val activity = PluginHost.activity ?: return
        val bars = HostImpl.bars
        val ime = HostImpl.ime
        val lp = web.layoutParams as? ViewGroup.MarginLayoutParams
        if (lp != null) {
            val bottom = if (keyboardResize) maxOf(bars.bottom, ime.bottom) else bars.bottom
            if (lp.leftMargin != 0 || lp.topMargin != 0 || lp.rightMargin != 0 || lp.bottomMargin != bottom) {
                lp.setMargins(0, 0, 0, bottom)
                web.layoutParams = lp
            }
        }
        val density = activity.resources.displayMetrics.density.coerceAtLeast(0.1f)
        fun css(px: Int): Double = Math.round((px / density) * 100.0) / 100.0
        val json = JSONObject()
            .put("top", css(bars.top))
            .put("left", css(bars.left))
            .put("right", css(bars.right))
            .put("bottom", 0)
            .toString()
        if (json != safeAreaJson) {
            safeAreaJson = json
            try {
                PluginHost.emit("dsnative", "safeArea", JSONObject(json))
            } catch (_: Exception) {
            }
        }
    }

    private fun syncFullscreen(activity: Activity, force: Boolean = false) {
        if (cameraModeActive) {
            return
        }
        val landscape = activity.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
        if (!force && lastFullscreenLandscape == landscape) {
            return
        }
        lastFullscreenLandscape = landscape
        try {
            PluginHost.emit("dsnative", "fullscreen", JSONObject().put("landscape", landscape))
        } catch (_: Exception) {
        }
    }

    private fun applyEdgeToEdge() {
        val activity = PluginHost.activity ?: return
        if (Build.VERSION.SDK_INT >= 28) {
            try {
                val attrs = activity.window.attributes
                val mode = if (Build.VERSION.SDK_INT >= 30) {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                } else {
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
                if (attrs.layoutInDisplayCutoutMode != mode) {
                    attrs.layoutInDisplayCutoutMode = mode
                    activity.window.attributes = attrs
                }
            } catch (_: Exception) {
            }
        }
        syncFullscreen(activity)
        val id = mainWindowId
        if (id == 0L) {
            return
        }
        val window = HostImpl.windows[id] as? WebWindow ?: return
        ensureEdgeWeb(window.web)
        applyEdgeMargins(window.web)
    }

    private fun cacheDirsToClear(): List<File> {
        val ctx = PluginHost.context
        val data = File(ctx.applicationInfo.dataDir)
        val defaults = File(data, "app_webview/Default")
        return listOf(
            File(ctx.cacheDir, "WebView"),
            File(ctx.cacheDir, "org.chromium.android_webview"),
            File(defaults, "HTTP Cache"),
            File(defaults, "Code Cache"),
            File(defaults, "GPUCache"),
            File(defaults, "DawnCache"),
            File(defaults, "DawnGraphiteCache"),
            File(defaults, "DawnWebGPUCache"),
            File(defaults, "Cache"),
            File(defaults, "Service Worker/CacheStorage"),
            File(defaults, "Service Worker/ScriptCache"),
        )
    }

    private fun dirBytes(dir: File): Long {
        if (!dir.exists()) return 0L
        if (dir.isFile) return dir.length()
        var total = 0L
        try {
            dir.listFiles()?.forEach { total += dirBytes(it) }
        } catch (_: Exception) {
        }
        return total
    }

    private fun clearDirContents(dir: File) {
        if (!dir.exists()) return
        try {
            dir.listFiles()?.forEach { child ->
                if (child.isDirectory) child.deleteRecursively() else child.delete()
            }
        } catch (_: Exception) {
        }
    }

    private fun clearWebCache(reply: PluginReply) {
        try {
            for (dir in cacheDirsToClear()) {
                clearDirContents(dir)
            }
            main.post {
                try {
                    HostImpl.windows.values.filterIsInstance<WebWindow>().forEach { window ->
                        try {
                            window.web.clearCache(true)
                        } catch (_: Exception) {
                        }
                    }
                    reply.success(true)
                } catch (e: Exception) {
                    reply.failure(PluginFailure("Failed", e.message ?: "clear cache failed"))
                }
            }
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: "clear cache failed"))
        }
    }

    private fun webViewCacheSize(reply: PluginReply) {
        val bytes = cacheDirsToClear().sumOf { dirBytes(it) }
        reply.success(JSONObject().put("bytes", bytes))
    }

    private fun packageStorageInfo(reply: PluginReply) {
        val ctx = PluginHost.context
        var appBytes = 0L
        var dataBytes = -1L
        var cacheBytes = -1L
        try {
            val ssm = ctx.getSystemService(Context.STORAGE_STATS_SERVICE) as? android.app.usage.StorageStatsManager
            if (ssm != null) {
                val stats = ssm.queryStatsForUid(
                    android.os.storage.StorageManager.UUID_DEFAULT,
                    android.os.Process.myUid()
                )
                appBytes = stats.appBytes
                dataBytes = stats.dataBytes
                cacheBytes = stats.cacheBytes
            }
        } catch (_: Throwable) {
        }
        if (appBytes <= 0L) {
            try {
                val ai = ctx.packageManager.getPackageInfo(ctx.packageName, 0).applicationInfo
                if (ai != null) {
                    val apks = mutableSetOf<String>()
                    ai.sourceDir?.let { apks.add(it) }
                    ai.splitSourceDirs?.forEach { apks.add(it) }
                    ai.splitPublicSourceDirs?.forEach { apks.add(it) }
                    apks.forEach { appBytes += File(it).length() }
                    ai.nativeLibraryDir?.let { appBytes += dirBytes(File(it)) }
                    val installDir = ai.sourceDir?.let { File(it).parentFile }
                    if (installDir != null) {
                        val oat = File(installDir, "oat")
                        if (oat.exists()) appBytes += dirBytes(oat)
                    }
                }
            } catch (_: Throwable) {
            }
        }
        reply.success(
            JSONObject()
                .put("ok", true)
                .put("appBytes", appBytes)
                .put("dataBytes", dataBytes)
                .put("cacheBytes", cacheBytes)
        )
    }

    /* ---------- native picker / camera ---------- */
    private val pickerLock = Any()
    private var pickerStateJson = "{\"state\":\"idle\"}"
    private val nativeCameraLock = Any()
    private val nativeCameraViews = HashMap<Long, NativeCameraView>()
    private var cameraBarsActive = false
    private var cameraSavedStatusBarColor = 0
    private var cameraSavedNavBarColor = 0
    private var cameraSavedDecorBg: android.graphics.drawable.Drawable? = null
    private var cameraStackView: View? = null
    private var cameraBarsKeeper: Runnable? = null
    @Volatile
    private var cameraModeActive = false
    private var cameraSavedChildCount = 0
    private val cameraSavedChildVis = HashMap<View, Int>()
    private var cameraSavedRootBg: android.graphics.drawable.Drawable? = null
    private var cameraBackdrop: View? = null
    private var cameraParkRunnable: Runnable? = null
    private var cameraOpenWatcher: ViewTreeObserver.OnPreDrawListener? = null
    private var cameraSlideRequested = false
    private var cameraSlideInStarted = false
    private var cameraSavedWindowFlags = 0
    private var cameraSavedSystemUiVisibility = 0

    /* ---------- offscreen share image render ---------- */
    @Volatile
    private var shareRenderWebView: WebView? = null
    private var shareRenderPayload = ""
    @Volatile
    private var shareRenderToken = 0
    private var shareRenderTimeout: Runnable? = null
    private val shareMaxHeightPx = 24000
    private var pendingAlbumPath = ""
    private var pendingAlbumName = ""

    /* ---------- legacy WebView storage migration ---------- */
    @Volatile
    private var legacyStarted = false

    @Volatile
    private var legacyState = "idle"

    @Volatile
    private var legacyError = ""

    private var legacyWebView: WebView? = null
    private var legacyTimeout: Runnable? = null
    @Volatile
    private var legacyGen = 0
    @Volatile
    private var legacyRetryAt = 0L
    private var legacyFileStream: FileOutputStream? = null
    private val legacyWriters = HashMap<String, BufferedWriter>()
    @Volatile
    private var legacyProgress = 0
    private var legacyFileIndex = 0
    private var legacyFileMeta: JSONObject? = null
    private var legacyLocalCount = 0
    private val legacyStoreCounts = LinkedHashMap<String, Int>()
    private val legacyLock = Any()

    private val imeAnchorHeartbeat = object : Runnable {
        override fun run() {
            if (!composerInputActive || !imeAnchorValid) {
                return
            }
            applyImeCursorAnchor()
            main.postDelayed(this, 24)
        }
    }

    init {
        DsKeepAliveService.onSystemStop = { releaseWakeLockState() }
        try {
            val app = PluginHost.context.applicationContext as? Application
            app?.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
                override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
                override fun onActivityStarted(activity: Activity) {}
                override fun onActivityResumed(activity: Activity) {
                    installForActivity(activity)
                    startLegacyWebMigration(activity)
                    try {
                        PluginHost.emit("dsnative", "updateResume", null)
                    } catch (_: Exception) {
                    }
                }

                override fun onActivityPaused(activity: Activity) {
                    if (activity === hookedActivity) {
                        main.removeCallbacks(imeAnchorHeartbeat)
                        if (hardwareModifiersMask != 0) {
                            hardwareModifiersMask = 0
                            emitModifiers()
                        }
                        try {
                            PluginHost.emit("dsnative", "updatePause", null)
                        } catch (_: Exception) {
                        }
                    }
                }

                override fun onActivityStopped(activity: Activity) {
                    if (activity === hookedActivity) {
                        try {
                            PluginHost.emit("dsnative", "appStop", null)
                        } catch (_: Exception) {
                        }
                    }
                }
                override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
                override fun onActivityDestroyed(activity: Activity) {
                    if (activity === hookedActivity) {
                        main.removeCallbacks(imeAnchorHeartbeat)
                        cleanupShareRender()
                        releaseWakeLockAll()
                        hookedActivity = null
                        removeImeListener()
                    }
                    if (legacyState == "running" || legacyWebView != null) {
                        legacyGen += 1
                        legacyCancelTimeout()
                        val web = legacyWebView
                        legacyWebView = null
                        if (web != null) {
                            try {
                                (web.parent as? ViewGroup)?.removeView(web)
                                web.destroy()
                            } catch (_: Exception) {
                            }
                        }
                        if (legacyState == "running") {
                            legacyStarted = false
                            legacyState = "idle"
                            legacyError = ""
                        }
                    }
                }
            })
        } catch (_: Exception) {
        }
        try {
            val app = PluginHost.context.applicationContext
            lastSystemDark = (app.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
            app.registerComponentCallbacks(object : ComponentCallbacks {
                override fun onConfigurationChanged(newConfig: Configuration) {
                    val dark = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                        Configuration.UI_MODE_NIGHT_YES
                    if (lastSystemDark != dark) {
                        lastSystemDark = dark
                        try {
                            PluginHost.emit("dsnative", "systemDark", dark)
                        } catch (_: Exception) {
                        }
                    }
                }

                override fun onLowMemory() {}
            })
        } catch (_: Exception) {
        }
        try {
            PluginHost.registerView("dsnative-camera") { ctx, id, _ ->
                val view = NativeCameraView(ctx, id, object : NativeCameraHost {
                    override fun sharedDir(): File = nativeSharedDir()
                    override fun setReady(info: JSONObject) = setPickerState("ready", JSONArray().put(info))
                    override fun setError(message: String) = setPickerState("error", error = message)
                    override fun cancelIfPicking() = cancelPickerIfPicking()
                    override fun onDetached(viewId: Long) {
                        synchronized(nativeCameraLock) { nativeCameraViews.remove(viewId) }
                    }
                    override fun tr(zh: String, en: String): String = this@DsNativePlugin.tr(zh, en)
                })
                synchronized(nativeCameraLock) { nativeCameraViews[id] = view }
                view
            }
        } catch (_: Exception) {
        }
    }

    override fun call(method: String, args: JSONObject, reply: PluginReply) {
        when (method) {
            "listPhotos" -> io.execute { listPhotos(args, reply) }
            "photoPreview" -> io.execute { photoPreview(args, reply) }
            "photoData" -> io.execute { photoData(args, reply) }
            "photoFile" -> io.execute { photoFile(args, reply) }
            "openFile" -> openFile(args, reply)
            "installApk" -> installApk(args, reply)
            "canInstallApk" -> canInstallApk(reply)
            "openInstallSettings" -> openInstallSettings(reply)
            "installBack" -> installBack(args, reply)
            "legacyWebState" -> legacyWebState(reply)
            "legacyWebCleanup" -> io.execute { legacyWebCleanup(reply) }
            "capturePhoto" -> capturePhoto(args, reply)
            "nativeCameraSupported" -> reply.success(nativeCameraSupported())
            "cameraBars" -> {
                cameraBars(args.optBoolean("active", false))
                reply.success(true)
            }
            "nativeCameraSlide" -> {
                cameraSlide(args.optBoolean("show", true))
                reply.success(true)
            }
            "nativeCameraHasLastFrame" -> reply.success(cameraLastFrameValid())
            "nativeCameraSaveFrame" -> {
                nativeCameraViewFor(args)?.saveLastFrameNow()
                reply.success(true)
            }
            "nativeCameraBegin" -> {
                setPickerState("picking")
                io.execute { cleanNativeSharedDir() }
                reply.success(true)
            }
            "nativeCameraSetPreviewRect" -> {
                nativeCameraViewFor(args)?.setPreviewRect(
                    args.optDouble("x", 0.0).toFloat(),
                    args.optDouble("y", 0.0).toFloat(),
                    args.optDouble("w", 0.0).toFloat(),
                    args.optDouble("h", 0.0).toFloat()
                )
                reply.success(true)
            }
            "nativeCameraSetZoom" -> {
                nativeCameraViewFor(args)?.setZoomTarget(args.optDouble("zoom", 1.0).toFloat(), args.optBoolean("animate", false))
                reply.success(true)
            }
            "nativeCameraSetFlash" -> {
                nativeCameraViewFor(args)?.setFlash(args.optBoolean("on", false))
                reply.success(true)
            }
            "nativeCameraSwitch" -> {
                nativeCameraViewFor(args)?.setFront(args.optBoolean("front", false))
                reply.success(true)
            }
            "nativeCameraCapture" -> {
                nativeCameraViewFor(args)?.capture()
                reply.success(true)
            }
            "nativeCameraCancel" -> {
                nativeCameraViewFor(args)?.suppressCancel()
                setPickerState("cancelled")
                reply.success(true)
            }
            "nativeCameraAbort" -> {
                nativeCameraViewFor(args)?.suppressCancel()
                reply.success(true)
            }
            "nativeCameraError" -> {
                nativeCameraViewFor(args)?.suppressCancel()
                setPickerState("error", error = args.optString("message"))
                reply.success(true)
            }
            "pickFiles" -> pickFiles(args, reply)
            "pickImages" -> pickFiles(args, reply, imagesOnly = true)
            "pickerState" -> pickerState(reply)
            "safeArea" -> reply.success(safeAreaJson)
            "setLocale" -> {
                appLocale = args.optString("locale", "zh-CN").ifBlank { "zh-CN" }
                reply.success(true)
            }
            "setKeyboardResize" -> {
                keyboardResize = args.optBoolean("enabled", true)
                main.post { applyKeyboardResize() }
                reply.success(true)
            }
            "clearWebCache" -> io.execute { clearWebCache(reply) }
            "webViewCacheSize" -> io.execute { webViewCacheSize(reply) }
            "webviewVersion" -> {
                val ua = try {
                    WebSettings.getDefaultUserAgent(PluginHost.context)
                } catch (_: Exception) {
                    ""
                }
                val version = Regex("Chrome/([0-9.]+)").find(ua)?.groupValues?.getOrNull(1) ?: ""
                reply.success(version)
            }
            "packageStorageInfo" -> io.execute { packageStorageInfo(reply) }
            "pickerReset" -> {
                pickerReset()
                reply.success(true)
            }
            "moveToBack" -> {
                val activity = PluginHost.activity
                if (activity == null) {
                    reply.failure(PluginFailure("NoActivity", "activity not ready"))
                } else {
                    main.post { activity.moveTaskToBack(true) }
                    reply.success(true)
                }
            }
            "saveImageToAlbum" -> io.execute { saveImageToAlbum(args, reply) }
            "renderShareImage" -> renderShareImage(args, reply)
            "saveDownload" -> io.execute { saveDownload(args, reply) }
            "shareText" -> shareText(args, reply)
            "clipboardWrite" -> {
                val text = args.optString("text", "")
                main.post {
                    try {
                        val cm = PluginHost.context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        cm.setPrimaryClip(ClipData.newPlainText("text", text))
                        reply.success(true)
                    } catch (e: Exception) {
                        reply.failure(PluginFailure("Clipboard", e.message ?: "clipboard write failed"))
                    }
                }
            }
            "clipboardRead" -> {
                main.post {
                    try {
                        val ctx = PluginHost.context
                        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        val clip = cm.primaryClip
                        val text = if (clip != null && clip.itemCount > 0) {
                            clip.getItemAt(0).coerceToText(ctx)?.toString() ?: ""
                        } else ""
                        reply.success(text)
                    } catch (e: Exception) {
                        reply.failure(PluginFailure("Clipboard", e.message ?: "clipboard read failed"))
                    }
                }
            }
            "shareImage" -> shareImage(args, reply)
            "wakeBegin" -> wakeBegin(args, reply)
            "wakeEnd" -> wakeEnd(reply)
            "wakeStopAll" -> {
                releaseWakeLockAll()
                reply.success(null)
            }
            "setWebViewDebug" -> setWebViewDebug(args, reply)
            "isSystemDark" -> isSystemDark(reply)
            "setComposerState" -> setComposerState(args, reply)
            "setKeyMonitor" -> setKeyMonitor(args, reply)
            "updateImeCursorAnchor" -> updateImeCursorAnchor(args, reply)
            "getKeyState" -> reply.success(JSONObject().put("mask", hardwareModifiersMask))
            "photoPermissionState" -> reply.success(JSONObject().put("status", photoPermissionStatus()))
            "requestPhotoPermission" -> requestPhotoPermission(reply)
            else -> reply.failure(PluginFailure("NoMethod", method))
        }
    }

    /* ---------- setup / lifecycle ---------- */

    private fun removeImeListener() {
        try {
            imeDecor?.let { decor ->
                imeListener?.let { decor.viewTreeObserver.removeOnGlobalLayoutListener(it) }
            }
        } catch (_: Exception) {
        }
        imeDecor = null
        imeListener = null
        lastImeCss = -1
    }

    private fun attachImeListener(activity: Activity) {
        val decor = activity.window?.decorView ?: return
        if (decor === imeDecor) {
            return
        }
        removeImeListener()
        val density = activity.resources.displayMetrics.density.coerceAtLeast(0.1f)
        val listener = ViewTreeObserver.OnGlobalLayoutListener {
            try {
                val insets = ViewCompat.getRootWindowInsets(decor)
                val imePx = insets?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0
                val css = Math.round(imePx / density)
                if (css != lastImeCss) {
                    lastImeCss = css
                    PluginHost.emit("dsnative", "imeHeight", css)
                }
                syncFullscreen(activity)
                scheduleEdgeApply()
            } catch (_: Exception) {
            }
        }
        decor.viewTreeObserver.addOnGlobalLayoutListener(listener)
        imeDecor = decor
        imeListener = listener
    }

    private fun installForActivity(activity: Activity) {
        attachImeListener(activity)
        try {
            val window: Window = activity.window ?: return
            if (window.callback !is KeyWindowCallback) {
                window.callback = KeyWindowCallback(window.callback)
            }
        } catch (_: Exception) {
        }
        if (activity !== hookedActivity) {
            hookedActivity = activity
            applyKeyboardResize()
            allowMixedContentForAppWindows()
            val owner = activity as? OnBackPressedDispatcherOwner
            if (owner != null) {
                owner.onBackPressedDispatcher.addCallback(
                    activity,
                    object : OnBackPressedCallback(true) {
                        override fun handleOnBackPressed() {
                            PluginHost.emit("dsnative", "back", null)
                        }
                    },
                )
            }
        }
        syncFullscreen(activity, true)
        applyEdgeToEdge()
    }

    private fun allowMixedContentForAppWindows() {
        try {
            HostImpl.windows.values.filterIsInstance<WebWindow>().forEach { window ->
                try {
                    window.web.settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun installBack(args: JSONObject, reply: PluginReply) {
        val activity = PluginHost.activity
        if (activity == null) {
            reply.failure(PluginFailure("NoActivity", "activity not ready"))
            return
        }
        val windowId = args.optInt("windowId", 0).toLong()
        if (windowId > 0) {
            mainWindowId = windowId
        }
        installForActivity(activity)
        allowMixedContentForAppWindows()
        applyEdgeToEdge()
        reply.success(null)
    }

    /* ---------- composer / key / IME plugin methods ---------- */

    private fun setComposerState(args: JSONObject, reply: PluginReply) {
        composerNewlineActionEnabled = args.optBoolean("newlineEnabled", false)
        composerTextFocused = args.optBoolean("textFocused", false)
        composerInputActive = args.optBoolean("inputActive", false)
        main.removeCallbacks(imeAnchorHeartbeat)
        if (composerInputActive && imeAnchorValid) {
            main.post(imeAnchorHeartbeat)
        }
        reply.success(null)
    }

    private fun setKeyMonitor(args: JSONObject, reply: PluginReply) {
        keyTestActive = args.optBoolean("keyTest", false)
        keyFloatActive = args.optBoolean("keyFloat", false)
        if (keyTestActive || keyFloatActive) {
            lastForwardedKeyStamp = Long.MIN_VALUE
        }
        reply.success(null)
    }

    private fun updateImeCursorAnchor(args: JSONObject, reply: PluginReply) {
        val x = args.optDouble("x", Double.NaN)
        val y = args.optDouble("y", Double.NaN)
        val top = args.optDouble("top", Double.NaN)
        val bottom = args.optDouble("bottom", Double.NaN)
        if (!x.isFinite() || !y.isFinite() || !top.isFinite() || !bottom.isFinite()) {
            reply.success(null)
            return
        }
        imeAnchorX = x.toFloat()
        imeAnchorY = y.toFloat()
        imeAnchorTop = top.toFloat()
        imeAnchorBottom = bottom.toFloat()
        imeAnchorSelStart = args.optInt("selectionStart", 0)
        imeAnchorSelEnd = args.optInt("selectionEnd", 0)
        imeAnchorValid = true
        if (!composerInputActive) {
            reply.success(null)
            return
        }
        applyImeCursorAnchor()
        main.removeCallbacks(imeAnchorHeartbeat)
        main.postDelayed(imeAnchorHeartbeat, 24)
        reply.success(null)
    }

    private fun applyImeCursorAnchor() {
        if (!imeAnchorValid || !composerInputActive) {
            return
        }
        val activity = hookedActivity ?: PluginHost.activity ?: return
        val web = findWebView(activity) ?: return
        try {
            val loc = IntArray(2)
            web.getLocationOnScreen(loc)
            val builder = CursorAnchorInfo.Builder()
            builder.setMatrix(Matrix())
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
            val imm = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.updateCursorAnchorInfo(web, builder.build())
        } catch (_: Exception) {
        }
    }

    private fun findWebView(activity: Activity): WebView? {
        val root = activity.window?.decorView ?: return null
        val found = ArrayList<WebView>()
        fun walk(view: View) {
            if (view is WebView) {
                found.add(view)
                return
            }
            if (view is ViewGroup) {
                for (i in 0 until view.childCount) {
                    walk(view.getChildAt(i))
                }
            }
        }
        try {
            walk(root)
        } catch (_: Exception) {
        }
        return found.firstOrNull { it.isShown && it.width > 0 && it.height > 0 && it.windowToken != null }
            ?: found.firstOrNull { it.windowToken != null }
    }

    /* ---------- key routing (parity with legacy MainActivity / DsWebView) ---------- */

    private inner class KeyWindowCallback(
        val base: Window.Callback,
    ) : Window.Callback by base {
        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            currentBaseCallback = base
            return dispatchHardwareKey(event)
        }

        override fun onActionModeStarted(mode: ActionMode) {
            try {
                attachNewlineMenuItem(mode)
            } catch (_: Exception) {
            }
            base.onActionModeStarted(mode)
        }
    }

    /** WebView 长按选择菜单由系统浮动 ActionMode 承载，开始后补一个「换行」项 */
    private fun attachNewlineMenuItem(mode: ActionMode) {
        if (!composerNewlineActionEnabled || !composerTextFocused) {
            return
        }
        val menu = mode.menu ?: return
        val item = menu.findItem(newlineMenuId) ?: menu.add(
            Menu.NONE,
            newlineMenuId,
            Menu.NONE,
            tr("换行", "New line"),
        )
        item.isVisible = true
        item.setOnMenuItemClickListener {
            try {
                PluginHost.emit("dsnative", "insertNewline", null)
            } catch (_: Exception) {
            }
            mode.finish()
            true
        }
        mode.invalidate()
    }

    private fun dispatchHardwareKey(event: KeyEvent): Boolean {
        updateHardwareModifiers(event)
        if (event.keyCode == KeyEvent.KEYCODE_BACK) {
            if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) {
                try {
                    PluginHost.emit("dsnative", "back", null)
                } catch (_: Exception) {
                }
            }
            return true
        }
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
        val action = event.action
        val shouldNormalize = (action == KeyEvent.ACTION_DOWN || action == KeyEvent.ACTION_UP) &&
            (event.deviceId > 0 || event.source != 0 || event.flags != 0) &&
            !isNativeHardwareKeyIme() &&
            (composerInputActive || (!event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed))
        val superEvent = if (shouldNormalize) {
            KeyEvent(
                event.downTime,
                event.eventTime,
                action,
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
        return baseDispatchKeyEvent(superEvent)
    }

    private var currentBaseCallback: Window.Callback? = null

    private fun baseDispatchKeyEvent(event: KeyEvent): Boolean {
        val activity = hookedActivity ?: PluginHost.activity ?: return false
        val cb = currentBaseCallback ?: activity
        return cb.dispatchKeyEvent(event)
    }

    private fun updateHardwareModifiers(event: KeyEvent) {
        val action = event.action
        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) {
            return
        }
        val before = hardwareModifiersMask
        val modifierBit = when (event.keyCode) {
            KeyEvent.KEYCODE_CTRL_LEFT, KeyEvent.KEYCODE_CTRL_RIGHT -> 1
            KeyEvent.KEYCODE_SHIFT_LEFT, KeyEvent.KEYCODE_SHIFT_RIGHT -> 2
            KeyEvent.KEYCODE_ALT_LEFT, KeyEvent.KEYCODE_ALT_RIGHT -> 4
            KeyEvent.KEYCODE_META_LEFT, KeyEvent.KEYCODE_META_RIGHT -> 8
            else -> 0
        }
        if (modifierBit != 0) {
            hardwareModifiersMask = if (action == KeyEvent.ACTION_DOWN) {
                hardwareModifiersMask or modifierBit
            } else {
                hardwareModifiersMask and modifierBit.inv()
            }
        } else {
            val meta = event.metaState
            var bits = 0
            if (meta and KeyEvent.META_CTRL_ON != 0) bits = bits or 1
            if (meta and KeyEvent.META_SHIFT_ON != 0) bits = bits or 2
            if (meta and KeyEvent.META_ALT_ON != 0) bits = bits or 4
            if (meta and KeyEvent.META_META_ON != 0) bits = bits or 8
            hardwareModifiersMask = hardwareModifiersMask or bits
        }
        if (hardwareModifiersMask != before) {
            emitModifiers()
        }
    }

    private fun emitModifiers() {
        try {
            PluginHost.emit("dsnative", "modifiers", hardwareModifiersMask)
        } catch (_: Exception) {
        }
    }

    private fun forwardKeyTestEvent(event: KeyEvent) {
        if (!(keyTestActive || keyFloatActive)) {
            return
        }
        val action = event.action
        if (action != KeyEvent.ACTION_DOWN && action != KeyEvent.ACTION_UP) {
            return
        }
        val stamp = event.eventTime * 4 + action
        if (stamp == lastForwardedKeyStamp) {
            return
        }
        lastForwardedKeyStamp = stamp
        try {
            val unicode = try {
                event.getUnicodeChar(event.metaState)
            } catch (_: Exception) {
                0
            }
            val payload = JSONObject()
                .put("action", action)
                .put("keyCode", event.keyCode)
                .put("keyCodeName", KeyEvent.keyCodeToString(event.keyCode))
                .put("scanCode", event.scanCode)
                .put("metaState", event.metaState)
                .put("ctrl", event.isCtrlPressed || (hardwareModifiersMask and 1) != 0)
                .put("shift", event.isShiftPressed || (hardwareModifiersMask and 2) != 0)
                .put("alt", event.isAltPressed || (hardwareModifiersMask and 4) != 0)
                .put("meta", event.isMetaPressed || (hardwareModifiersMask and 8) != 0)
                .put("repeatCount", event.repeatCount)
                .put("eventTime", event.eventTime)
                .put("deviceId", event.deviceId)
                .put("unicodeChar", unicode)
            PluginHost.emit("dsnative", "nativeKey", payload)
        } catch (_: Exception) {
        }
    }

    private fun isHardwareShift(event: KeyEvent): Boolean =
        event.keyCode == KeyEvent.KEYCODE_SHIFT_LEFT || event.keyCode == KeyEvent.KEYCODE_SHIFT_RIGHT

    private fun isHardwareEnter(event: KeyEvent): Boolean =
        event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER

    private fun currentInputMethodPackage(): String {
        val now = SystemClock.uptimeMillis()
        val cached = cachedImePackage
        if (cached.isNotEmpty() && now - cachedImePackageAt < 1000L) {
            return cached
        }
        var pkg = ""
        try {
            val id = Settings.Secure.getString(
                PluginHost.context.contentResolver,
                Settings.Secure.DEFAULT_INPUT_METHOD,
            )
            pkg = id?.substringBefore('/') ?: ""
        } catch (_: Exception) {
        }
        if (pkg.isEmpty()) {
            try {
                val imm = PluginHost.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
                val info = if (Build.VERSION.SDK_INT >= 34) imm?.currentInputMethodInfo else null
                pkg = (info?.id ?: "").substringBefore('/')
            } catch (_: Exception) {
            }
        }
        cachedImePackage = pkg
        cachedImePackageAt = now
        return pkg
    }

    private fun isWeChatInputMethod(): Boolean {
        val pkg = currentInputMethodPackage()
        return pkg.contains("wetype", ignoreCase = true) ||
            pkg.contains("wechat", ignoreCase = true) ||
            pkg.contains("wxinput", ignoreCase = true) ||
            pkg.contains("weixin", ignoreCase = true)
    }

    private fun isNativeHardwareKeyIme(): Boolean {
        if (isWeChatInputMethod()) {
            return true
        }
        val pkg = currentInputMethodPackage()
        return pkg.contains("iflytek", ignoreCase = true) ||
            pkg.contains("flyime", ignoreCase = true)
    }

    private fun handleWeChatShiftKey(event: KeyEvent): Boolean {
        if (!isHardwareShift(event) || !isWeChatInputMethod()) {
            return false
        }
        when (event.action) {
            KeyEvent.ACTION_DOWN -> {
                if (event.repeatCount == 0) {
                    wechatShiftKeyCode = event.keyCode
                    wechatShiftSolo = true
                }
                return false
            }
            KeyEvent.ACTION_UP -> {
                if (wechatShiftKeyCode == event.keyCode) {
                    val solo = wechatShiftSolo
                    wechatShiftKeyCode = 0
                    wechatShiftSolo = false
                    return !solo
                }
                return true
            }
        }
        return true
    }

    private fun markWeChatShiftCombo(event: KeyEvent) {
        if (wechatShiftKeyCode != 0 &&
            event.action == KeyEvent.ACTION_DOWN &&
            !isHardwareShift(event)
        ) {
            wechatShiftSolo = false
        }
    }

    private fun handleHardwareEnterShortcut(event: KeyEvent): Boolean {
        if (!isHardwareEnter(event)) {
            return false
        }
        val action = event.action
        if (action == KeyEvent.ACTION_UP) {
            if (swallowedEnterUpTime == event.eventTime) {
                return true
            }
            if (swallowedEnterDownTime != Long.MIN_VALUE &&
                abs(event.eventTime - swallowedEnterDownTime) <= 2000
            ) {
                swallowedEnterUpTime = event.eventTime
                swallowedEnterDownTime = Long.MIN_VALUE
                return true
            }
            return false
        }
        if (action != KeyEvent.ACTION_DOWN) {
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
        val payload = JSONObject().put("ctrl", ctrl).put("shift", shift).put("alt", alt)
        try {
            PluginHost.emit("dsnative", "hardwareEnter", payload)
        } catch (_: Exception) {
        }
        return true
    }

    /* ---------- legacy WebView storage migration ---------- */

    private fun legacyBundleDir(): File = File(PluginHost.context.filesDir, "legacy_migration")

    private fun legacyWebState(reply: PluginReply) {
        var state = legacyState
        var cleaned = false
        try {
            val prefs = PluginHost.context.getSharedPreferences("ds_native_migration", Context.MODE_PRIVATE)
            cleaned = prefs.getBoolean("web_v1_cleaned", false)
            if (!legacyStarted && prefs.getBoolean("web_v1_done", false)) {
                state = "done"
            }
        } catch (_: Exception) {
        }
        reply.success(
            JSONObject()
                .put("state", state)
                .put("error", legacyError)
                .put("dir", legacyBundleDir().absolutePath)
                .put("cleaned", cleaned)
                .put("progress", legacyProgress),
        )
    }

    private fun legacyWebCleanup(reply: PluginReply) {
        closeLegacyWriters()
        try {
            PluginHost.context.getSharedPreferences("ds_native_migration", Context.MODE_PRIVATE)
                .edit()
                .putBoolean("web_v1_done", true)
                .putBoolean("web_v1_cleaned", true)
                .apply()
        } catch (_: Exception) {
        }
        try {
            legacyBundleDir().deleteRecursively()
        } catch (_: Exception) {
        }
        reply.success(null)
    }

    private fun legacyAppendLine(name: String, line: String) {
        try {
            val writer = legacyWriters[name] ?: run {
                val f = File(legacyBundleDir(), name)
                f.parentFile?.mkdirs()
                BufferedWriter(OutputStreamWriter(FileOutputStream(f, false), Charsets.UTF_8)).also {
                    legacyWriters[name] = it
                }
            }
            writer.write(line)
            writer.newLine()
        } catch (_: Exception) {
        }
    }

    private fun closeLegacyWriters() {
        synchronized(legacyLock) {
            for (writer in legacyWriters.values) {
                try {
                    writer.flush()
                    writer.close()
                } catch (_: Exception) {
                }
            }
            legacyWriters.clear()
        }
    }

    private fun flushLegacyWriters() {
        synchronized(legacyLock) {
            for (writer in legacyWriters.values) {
                try {
                    writer.flush()
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun legacyCancelTimeout() {
        val t = legacyTimeout
        legacyTimeout = null
        if (t != null) {
            try {
                main.removeCallbacks(t)
            } catch (_: Exception) {
            }
        }
    }

    private inner class LegacyReader(private val gen: Int) {
        private fun stale(): Boolean = gen != legacyGen || !legacyStarted

        @JavascriptInterface
        fun onLocal(key: String, value: String) {
            if (stale()) return
            synchronized(legacyLock) {
                legacyLocalCount += 1
                legacyAppendLine("local.jsonl", JSONObject().put("k", key).put("v", value).toString())
            }
        }

        @JavascriptInterface
        fun onProgress(value: Int) {
            if (stale()) return
            legacyProgress = value.coerceIn(0, 100)
        }

        @JavascriptInterface
        fun onRecordsStart(store: String) {
            if (stale()) return
            synchronized(legacyLock) {
                legacyStoreCounts[store] = 0
            }
        }

        @JavascriptInterface
        fun onRecord(store: String, json: String) {
            if (store != "sessions" && store != "sessionSummaries") {
            if (stale()) return
                return
            }
            synchronized(legacyLock) {
                legacyStoreCounts[store] = (legacyStoreCounts[store] ?: 0) + 1
                legacyAppendLine("$store.jsonl", json)
            }
        }

        @JavascriptInterface
        fun onRecordsEnd(store: String) {
            if (stale()) return
            flushLegacyWriters()
        }

        @JavascriptInterface
        fun onFileStart(id: String, compressedAt: String, mime: String) {
            synchronized(legacyLock) {
            if (stale()) return
                try {
                    legacyFileStream?.close()
                } catch (_: Exception) {
                }
                val index = legacyFileIndex
                legacyFileIndex += 1
                val filesDir = File(legacyBundleDir(), "files").apply { mkdirs() }
                val target = File(filesDir, "$index.bin")
                legacyFileStream = try {
                    FileOutputStream(target)
                } catch (_: Exception) {
                    null
                }
                val meta = JSONObject().put("id", id).put("file", "$index.bin").put("mime", mime)
                if (compressedAt.isNotEmpty()) {
                    meta.put("compressedAt", compressedAt.toLongOrNull() ?: 0L)
                }
                legacyFileMeta = meta
            }
        }

        @JavascriptInterface
        fun onFileChunk(id: String, chunk: String) {
            synchronized(legacyLock) {
            if (stale()) return
                try {
                    val bytes = Base64.decode(chunk, Base64.DEFAULT)
                    legacyFileStream?.write(bytes)
                } catch (_: Exception) {
                }
            }
        }

        @JavascriptInterface
        fun onFileEnd(id: String) {
            if (stale()) return
            synchronized(legacyLock) {
                val stream = legacyFileStream
                legacyFileStream = null
                var size = 0L
                try {
                    stream?.flush()
                    stream?.close()
                    val meta = legacyFileMeta
                    val fileName = meta?.optString("file") ?: ""
                    if (fileName.isNotEmpty()) {
                        val f = File(File(legacyBundleDir(), "files"), fileName)
                        size = if (f.isFile) f.length() else 0L
                        if (f.isFile && size > 0) {
                            meta?.put("size", size)
                            legacyAppendLine("filesMeta.jsonl", meta.toString())
                        } else {
                            f.delete()
                        }
                    }
                } catch (_: Exception) {
                }
                legacyFileMeta = null
            }
        }

        @JavascriptInterface
        fun onDone(error: String) {
            if (gen != legacyGen || !legacyStarted) return
            main.post { legacyCancelTimeout() }
            synchronized(legacyLock) {
                if (gen != legacyGen) return
                try {
                    legacyFileStream?.close()
                } catch (_: Exception) {
                }
                legacyFileStream = null
                closeLegacyWriters()
                legacyError = error
                legacyState = if (error.isEmpty()) "done" else "error"
                if (error.isNotEmpty()) {
                    legacyStarted = false
                    legacyRetryAt = SystemClock.uptimeMillis() + 60_000L
                }
                val stores = JSONObject()
                for ((k, v) in legacyStoreCounts) {
                    stores.put(k, v)
                }
                legacyProgress = 100
                if (error.isEmpty()) {
                    val manifest = JSONObject()
                        .put("error", error)
                        .put("localCount", legacyLocalCount)
                        .put("stores", stores)
                        .put("files", legacyAppendFileCount())
                        .put("hasData", legacyLocalCount > 0 || legacyStoreCounts.values.any { it > 0 } || legacyAppendFileCount() > 0)
                    try {
                        File(legacyBundleDir(), "manifest.json").writeText(manifest.toString(), Charsets.UTF_8)
                    } catch (_: Exception) {
                    }
                    try {
                        PluginHost.context.getSharedPreferences("ds_native_migration", Context.MODE_PRIVATE)
                            .edit().putBoolean("web_v1_done", true).apply()
                    } catch (_: Exception) {
                    }
                } else {
                    try {
                        File(legacyBundleDir(), "manifest.json").delete()
                    } catch (_: Exception) {
                    }
                }
            }
            main.post {
                if (gen != legacyGen) return@post
                val web = legacyWebView
                legacyWebView = null
                if (web != null) {
                    try {
                        (web.parent as? ViewGroup)?.removeView(web)
                        web.destroy()
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    private fun legacyAppendFileCount(): Int {
        // filesMeta.jsonl 的行数即有效文件数
        val f = File(legacyBundleDir(), "filesMeta.jsonl")
        if (!f.isFile) return 0
        return try {
            f.readLines().count { it.isNotBlank() }
        } catch (_: Exception) {
            0
        }
    }

    private fun startLegacyWebMigration(activity: Activity) {
        if (legacyStarted) return
        if (SystemClock.uptimeMillis() < legacyRetryAt) return
        if (activity.isFinishing || activity.isDestroyed) return
        val done = try {
            PluginHost.context.getSharedPreferences("ds_native_migration", Context.MODE_PRIVATE)
                .getBoolean("web_v1_done", false)
        } catch (_: Exception) {
            false
        }
        if (done) {
            legacyState = "done"
            return
        }
        val gen = ++legacyGen
        legacyStarted = true
        legacyState = "running"
        legacyError = ""
        legacyProgress = 0
        legacyLocalCount = 0
        legacyFileIndex = 0
        legacyStoreCounts.clear()
        closeLegacyWriters()
        val dir = legacyBundleDir()
        io.execute {
            try {
                dir.deleteRecursively()
                dir.mkdirs()
                File(dir, "files").mkdirs()
            } catch (_: Exception) {
            }
            main.post {
            if (gen != legacyGen || activity.isFinishing || activity.isDestroyed) {
                return@post
            }
            try {
                val root = activity.findViewById<ViewGroup>(android.R.id.content)
                if (root == null) {
                    legacyState = "error"
                    legacyError = "no content view"
                    legacyStarted = false
                    legacyRetryAt = SystemClock.uptimeMillis() + 60_000L
                    return@post
                }
                val web = WebView(activity)
                web.settings.javaScriptEnabled = true
                web.settings.domStorageEnabled = true
                web.settings.databaseEnabled = true
                web.setBackgroundColor(0)
                web.alpha = 0f
                web.translationX = -20000f
                web.isFocusable = false
                web.isClickable = false
                web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                web.addJavascriptInterface(LegacyReader(gen), "DsLegacyReader")
                val html = legacyMigrationHtml()
                web.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: android.webkit.WebResourceRequest,
                    ): WebResourceResponse? {
                        val url = request.url?.toString() ?: ""
                        if (url.startsWith("https://appassets.androidplatform.net/__ds_migrate__.html")) {
                            return WebResourceResponse(
                                "text/html",
                                "utf-8",
                                200,
                                "OK",
                                mapOf("Cache-Control" to "no-store"),
                                html.toByteArray(Charsets.UTF_8).inputStream(),
                            )
                        }
                        if (url.startsWith("https://appassets.androidplatform.net/")) {
                            return WebResourceResponse(
                                "text/plain",
                                "utf-8",
                                404,
                                "Not Found",
                                emptyMap(),
                                ByteArrayInputStream(ByteArray(0)),
                            )
                        }
                        return null
                    }
                }
                root.addView(
                    web,
                    android.widget.FrameLayout.LayoutParams(1, 1),
                )
                legacyWebView = web
                val timeout = Runnable {
                    synchronized(legacyLock) {
                        if (gen != legacyGen || legacyState != "running") return@Runnable
                        legacyGen += 1
                        legacyStarted = false
                        legacyState = "error"
                        legacyError = "timeout"
                        legacyRetryAt = SystemClock.uptimeMillis() + 60_000L
                        try {
                            legacyFileStream?.close()
                        } catch (_: Exception) {
                        }
                        legacyFileStream = null
                        closeLegacyWriters()
                        try {
                            File(legacyBundleDir(), "manifest.json").delete()
                        } catch (_: Exception) {
                        }
                    }
                    legacyCancelTimeout()
                    val current = legacyWebView
                    legacyWebView = null
                    if (current != null) {
                        try {
                            (current.parent as? ViewGroup)?.removeView(current)
                            current.destroy()
                        } catch (_: Exception) {
                        }
                    }
                }
                legacyTimeout = timeout
                web.postDelayed(timeout, 125_000L)
                web.loadUrl("https://appassets.androidplatform.net/__ds_migrate__.html")
            } catch (e: Exception) {
                legacyState = "error"
                legacyError = e.message ?: "start failed"
                legacyStarted = false
                legacyRetryAt = SystemClock.uptimeMillis() + 60_000L
            }
            }
        }
    }

    private fun legacyMigrationHtml(): String = """<!doctype html><html><head><meta charset="utf-8"></head><body><script>
(function(){
  var api = window.DsLegacyReader;
  var finished = false;
  var totalUnits = 1;
  var doneUnits = 0;
  var lastPct = -1;
  var localCount = 0;
  function done(err){
    if (finished) return;
    finished = true;
    try { api.onDone(err || ''); } catch (e) {}
  }
  function reportProgress(){
    var ratio = Math.max(0, Math.min(1, doneUnits / Math.max(1, totalUnits)));
    var pct = 2 + Math.floor(ratio * 94);
    if (pct > 97) pct = 97;
    if (pct !== lastPct) {
      lastPct = pct;
      try { if (api.onProgress) api.onProgress(pct); } catch (e) {}
    }
  }
  setTimeout(function(){ done('${tr("读取旧版本数据超时", "Timed out reading legacy data")}'); }, 120000);
  function openOldDb(cb){
    var settled = false;
    function finish(db){
      if (settled) return;
      settled = true;
      cb(db);
    }
    var req;
    try { req = indexedDB.open('chat-demo'); } catch (e) { finish(null); return; }
    var aborted = false;
    req.onupgradeneeded = function(ev){
      if (ev.oldVersion === 0) {
        aborted = true;
        try { req.transaction.abort(); } catch (e) {}
        setTimeout(function(){ finish(null); }, 0);
      }
    };
    req.onblocked = function(){ finish(null); };
    req.onerror = function(){ finish(null); };
    req.onsuccess = function(){
      if (aborted) { try { req.result.close(); } catch (e) {} finish(null); return; }
      finish(req.result);
    };
  }
  function countStore(db, store){
    return new Promise(function(resolve){
      try {
        var tx = db.transaction(store, 'readonly');
        var req = tx.objectStore(store).count();
        req.onsuccess = function(){ resolve(Number(req.result) || 0); };
        req.onerror = function(){ resolve(0); };
      } catch (e) { resolve(0); }
    });
  }
  function readStore(db, store, weight){
    return new Promise(function(resolve){
      var tx;
      try { tx = db.transaction(store, 'readonly'); } catch (e) { resolve(); return; }
      var os = tx.objectStore(store);
      var req = os.openCursor();
      try { api.onRecordsStart(store); } catch (e) {}
      req.onsuccess = function(ev){
        var cur = ev.target.result;
        if (!cur) {
          try { api.onRecordsEnd(store); } catch (e) {}
          resolve();
          return;
        }
        var rec = cur.value;
        if (store === 'sessions' || store === 'sessionSummaries') {
          try { api.onRecord(store, JSON.stringify(rec)); } catch (e) {}
        }
        doneUnits += weight;
        reportProgress();
        try { cur.continue(); } catch (e) {}
      };
      tx.onerror = function(){
        try { api.onRecordsEnd(store); } catch (e) {}
        resolve();
      };
    });
  }
  function readFilesStore(db, weight){
    return new Promise(function(resolve){
      try { api.onRecordsStart('files'); } catch (e) {}
      var finished = false;
      function finish(){
        if (finished) return;
        finished = true;
        try { api.onRecordsEnd('files'); } catch (e) {}
        resolve();
      }
      function collectKeys(cb){
        var keys = [];
        try {
          var tx = db.transaction('files', 'readonly');
          var os = tx.objectStore('files');
          if (os.getAllKeys) {
            var req = os.getAllKeys();
            req.onsuccess = function(){ cb(req.result || []); };
            req.onerror = function(){ cb(keys); };
            return;
          }
          var curReq = os.openKeyCursor();
          curReq.onsuccess = function(ev){
            var cur = ev.target.result;
            if (!cur) { cb(keys); return; }
            keys.push(cur.key);
            try { cur.continue(); } catch (e) { cb(keys); }
          };
          curReq.onerror = function(){ cb(keys); };
        } catch (e) { cb(keys); }
      }
      collectKeys(function(keys){
        if (!keys || keys.length === 0) { finish(); return; }
        var index = 0;
        function processNext(){
          if (index >= keys.length) { finish(); return; }
          var key = keys[index];
          index += 1;
          var tx;
          try { tx = db.transaction('files', 'readonly'); } catch (e) {
            doneUnits += weight;
            reportProgress();
            setTimeout(processNext, 0);
            return;
          }
          var req = tx.objectStore('files').get(key);
          req.onsuccess = function(ev){
            var rec = ev.target.result;
            if (!rec || !rec.blob || !(rec.blob instanceof Blob)) {
              doneUnits += weight;
              reportProgress();
              setTimeout(processNext, 0);
              return;
            }
            var id = String(rec.id);
            var mime = rec.blob.type || '';
            var comp = rec.compressedAt != null ? String(rec.compressedAt) : '';
            try { api.onFileStart(id, comp, mime); } catch (e) {}
            var reader = new FileReader();
            reader.onload = function(){
              try {
                var dataUrl = String(reader.result || '');
                var comma = dataUrl.indexOf(',');
                var b64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
                var CH = 512 * 1024;
                var steps = Math.max(1, Math.ceil(b64.length / CH));
                for (var off = 0; off < b64.length; off += CH) {
                  try { api.onFileChunk(id, b64.slice(off, off + CH)); } catch (e) {}
                  doneUnits += weight / steps;
                  reportProgress();
                }
                if (b64.length === 0) {
                  doneUnits += weight;
                  reportProgress();
                }
                try { api.onFileEnd(id); } catch (e) {}
              } catch (e) {
                doneUnits += weight;
                reportProgress();
                try { api.onFileEnd(id); } catch (e2) {}
              }
              setTimeout(processNext, 0);
            };
            reader.onerror = function(){
              doneUnits += weight;
              reportProgress();
              try { api.onFileEnd(id); } catch (e) {}
              setTimeout(processNext, 0);
            };
            reader.readAsDataURL(rec.blob);
          };
          req.onerror = function(){
            doneUnits += weight;
            reportProgress();
            setTimeout(processNext, 0);
          };
        }
        processNext();
      });
    });
  }
  reportProgress();
  try {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf('chat-demo:') === 0) {
        try {
          api.onLocal(k, localStorage.getItem(k) || '');
          localCount += 1;
        } catch (e) {}
      }
    }
  } catch (e) {}
  openOldDb(function(db){
    if (!db) { done(''); return; }
    try {
      var names = Array.prototype.slice.call(db.objectStoreNames || []);
      var wanted = ['sessions', 'sessionSummaries', 'files'].filter(function(s){ return names.indexOf(s) >= 0; });
      var counts = {};
      var cp = Promise.resolve();
      wanted.forEach(function(store){
        cp = cp.then(function(){ return countStore(db, store).then(function(n){ counts[store] = n; }); });
      });
      cp.then(function(){
        var total = localCount;
        wanted.forEach(function(store){
          total += (counts[store] || 0) * (store === 'files' ? 4 : 1);
        });
        totalUnits = Math.max(1, total);
        doneUnits = localCount;
        reportProgress();
        var p = Promise.resolve();
        wanted.forEach(function(store){
          var weight = store === 'files' ? 4 : 1;
          p = p.then(function(){
            return store === 'files' ? readFilesStore(db, weight) : readStore(db, store, weight);
          });
        });
        return p;
      }).then(function(){
        try { db.close(); } catch (e) {}
        done('');
      }, function(e){
        try { db.close(); } catch (e) {}
        done(String(e && e.message || e));
      });
    } catch (e) {
      try { db.close(); } catch (e2) {}
      done(String(e && e.message || e));
    }
  });
})();
</script></body></html>"""

    /* ---------- media / files ---------- */

    private fun isSystemDark(reply: PluginReply) {
        val mode = PluginHost.context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        reply.success(JSONObject().put("dark", mode == Configuration.UI_MODE_NIGHT_YES))
    }

    private fun needsLegacyWritePermission(ctx: Context): Boolean =
        Build.VERSION.SDK_INT <= 28 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
            PackageManager.PERMISSION_GRANTED

    private fun requestLegacyWritePermission(onGranted: () -> Unit, onDenied: () -> Unit) {
        main.post {
            try {
                PluginHost.requestPermissions(
                    arrayOf(
                        Manifest.permission.WRITE_EXTERNAL_STORAGE,
                        Manifest.permission.READ_EXTERNAL_STORAGE,
                    ),
                ) { granted ->
                    if (granted) onGranted() else onDenied()
                }
            } catch (_: Exception) {
                onDenied()
            }
        }
    }

    private fun photoPermissionStatus(): String {
        val ctx = PluginHost.context
        if (Build.VERSION.SDK_INT >= 33) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_IMAGES) ==
                PackageManager.PERMISSION_GRANTED
            ) {
                return "granted"
            }
            if (Build.VERSION.SDK_INT >= 34 &&
                ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) ==
                PackageManager.PERMISSION_GRANTED
            ) {
                return "granted"
            }
            return "denied"
        }
        return if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.READ_EXTERNAL_STORAGE) ==
            PackageManager.PERMISSION_GRANTED
        ) "granted" else "denied"
    }

    private fun requestPhotoPermission(reply: PluginReply) {
        if (photoPermissionStatus() == "granted") {
            reply.success(JSONObject().put("status", "granted"))
            return
        }
        val ctx = PluginHost.context
        val perms: Array<String> = when {
            Build.VERSION.SDK_INT >= 34 -> arrayOf(
                Manifest.permission.READ_MEDIA_IMAGES,
                Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED,
            )
            Build.VERSION.SDK_INT >= 33 -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
            else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        main.post {
            try {
                PluginHost.requestPermissions(perms) {
                    reply.success(JSONObject().put("status", photoPermissionStatus()))
                }
            } catch (e: Exception) {
                reply.failure(PluginFailure("Failed", e.message ?: tr("无法申请相册权限", "Failed to request photo permission")))
            }
        }
    }

    private fun writeDownloadFile(file: File, name: String, mime: String) {
        val ctx = PluginHost.context
        if (Build.VERSION.SDK_INT >= 29) {
            val resolver = ctx.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, name)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/deeplink")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("insert failed")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    file.inputStream().use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("open output failed")
                val done = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                resolver.update(uri, done, null, null)
            } catch (e: Exception) {
                try { resolver.delete(uri, null, null) } catch (_: Exception) {}
                throw e
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                "deeplink",
            ).apply { mkdirs() }
            val target = File(dir, name)
            try {
                file.copyTo(target, overwrite = true)
                MediaScannerConnection.scanFile(ctx, arrayOf(target.absolutePath), arrayOf(mime), null)
            } catch (e: Exception) {
                try { target.delete() } catch (_: Exception) {}
                throw e
            }
        }
    }

    private fun saveDownload(args: JSONObject, reply: PluginReply) {
        val file = File(args.optString("path"))
        if (!file.isFile) {
            reply.failure(PluginFailure("Failed", "file missing"))
            return
        }
        val name = args.optString("name").ifBlank { "download.txt" }
        val mime = args.optString("mime").ifBlank { "application/octet-stream" }
        val ctx = PluginHost.context
        if (needsLegacyWritePermission(ctx)) {
            requestLegacyWritePermission(
                onGranted = {
                    io.execute {
                        try {
                            writeDownloadFile(file, name, mime)
                            toastShare(tr("已保存到 下载/deeplink", "Saved to Downloads/deeplink"))
                            reply.success(null)
                        } catch (e: Exception) {
                            reply.failure(PluginFailure("Failed", e.message ?: tr("保存失败", "Save failed")))
                        }
                    }
                },
                onDenied = {
                    reply.failure(PluginFailure("Permission", tr("需要存储权限才能保存文件", "Storage permission is required to save the file")))
                },
            )
            return
        }
        try {
            writeDownloadFile(file, name, mime)
            toastShare(tr("已保存到 下载/deeplink", "Saved to Downloads/deeplink"))
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("保存失败", "Save failed")))
        }
    }

    private fun shareImage(args: JSONObject, reply: PluginReply) {
        try {
            val ctx = PluginHost.context
            val file = File(args.optString("path"))
            if (!file.isFile) throw IllegalStateException("image missing")
            val mime = args.optString("mime").ifBlank { "image/png" }
            val title = args.optString("title").ifBlank { tr("分享图片", "Share image") }
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".mygo.files", file)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = mime
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_SUBJECT, title)
                clipData = ClipData.newRawUri("image", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val chooser = Intent.createChooser(send, title).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            ctx.startActivity(chooser)
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("分享失败", "Share failed")))
        }
    }

    private fun shareText(args: JSONObject, reply: PluginReply) {
        try {
            val ctx = PluginHost.context
            val text = args.optString("text")
            val title = args.optString("title")
            val target = args.optString("target")
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, text)
                putExtra(Intent.EXTRA_SUBJECT, title)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (target == "wechat") {
                try {
                    ctx.startActivity(Intent(send).setPackage("com.tencent.mm"))
                } catch (_: Exception) {
                    ctx.startActivity(Intent.createChooser(send, title.ifBlank { tr("分享", "Share") }).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            } else {
                ctx.startActivity(Intent.createChooser(send, title.ifBlank { tr("分享", "Share") }).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("分享失败", "Share failed")))
        }
    }

    private fun keepAliveReason(mode: String): String = when (mode) {
        "upload" -> tr("正在后台上传附件", "Uploading attachments in the background")
        "download" -> tr("正在后台下载附件", "Downloading attachments in the background")
        else -> tr("正在后台生成回复", "Generating reply in the background")
    }

    private fun startKeepAliveService(text: String) {
        val ctx = PluginHost.context
        val intent = Intent(ctx, DsKeepAliveService::class.java).putExtra(DsKeepAliveService.REASON, text)
        try {
            ctx.startForegroundService(intent)
        } catch (e: Exception) {
            android.util.Log.w("DeepLink", "start keepalive service failed", e)
        }
    }

    private fun stopKeepAliveService() {
        try {
            val ctx = PluginHost.context
            ctx.stopService(Intent(ctx, DsKeepAliveService::class.java))
        } catch (_: Exception) {
        }
    }

    private fun wakeBegin(args: JSONObject, reply: PluginReply) {
        try {
            synchronized(wakeLockMu) {
                wakeLockCount += 1
                if (wakeLockCount == 1) {
                    var lock = wakeLock
                    if (lock == null) {
                        val power = PluginHost.context.getSystemService(Context.POWER_SERVICE) as? PowerManager
                        lock = power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dschat:stream")?.apply {
                            setReferenceCounted(false)
                        }
                        wakeLock = lock
                    }
                    if (lock != null && !lock.isHeld) {
                        lock.acquire(2 * 60 * 60 * 1000L)
                    }
                    startKeepAliveService(keepAliveReason(args.optString("reason")))
                }
            }
            reply.success(null)
        } catch (e: Exception) {
            synchronized(wakeLockMu) {
                if (wakeLockCount > 0) wakeLockCount -= 1
            }
            reply.failure(PluginFailure("Failed", e.message ?: "wake lock failed"))
        }
    }

    private fun releaseWakeLockState() {
        try {
            synchronized(wakeLockMu) {
                wakeLockCount = 0
                wakeLock?.takeIf { it.isHeld }?.release()
                wakeLock = null
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLockAll() {
        releaseWakeLockState()
        stopKeepAliveService()
    }

    private fun wakeEnd(reply: PluginReply) {
        try {
            synchronized(wakeLockMu) {
                if (wakeLockCount > 0) wakeLockCount -= 1
                if (wakeLockCount == 0) {
                    wakeLock?.takeIf { it.isHeld }?.release()
                    wakeLock = null
                    stopKeepAliveService()
                }
            }
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: "wake lock failed"))
        }
    }

    /* ---------- offscreen share image render (ported from legacy MainActivity) ---------- */

    private fun toastShare(text: String, long: Boolean = false) {
        main.post {
            try {
                Toast.makeText(PluginHost.context, text, if (long) Toast.LENGTH_LONG else Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
            }
        }
    }

    private fun emitShareImageDone(ok: Boolean) {
        main.post {
            try {
                val windows = HostImpl.windows.values.filterIsInstance<WebWindow>()
                val web = windows.firstOrNull { it.view.isShown }?.web ?: windows.firstOrNull()?.web
                web?.evaluateJavascript("window.__dsShareImageDone && window.__dsShareImageDone($ok)", null)
            } catch (_: Exception) {
            }
        }
    }

    /** 只销毁离屏渲染 WebView，保留本次渲染 token 供编码/落盘流程校验 */
    private fun cleanupShareRenderView() {
        val view = shareRenderWebView
        shareRenderWebView = null
        shareRenderTimeout?.let { runnable ->
            try {
                view?.removeCallbacks(runnable)
            } catch (_: Exception) {
            }
        }
        shareRenderTimeout = null
        shareRenderPayload = ""
        if (view != null) {
            try {
                (view.parent as? ViewGroup)?.removeView(view)
            } catch (_: Exception) {
            }
            try {
                view.destroy()
            } catch (_: Exception) {
            }
        }
    }

    private fun cleanupShareRender() {
        shareRenderToken += 1
        cleanupShareRenderView()
    }

    private fun renderShareImage(args: JSONObject, reply: PluginReply) {
        val requestId = args.optString("requestId")
        if (args.has("payloadPath")) {
            val path = args.optString("payloadPath")
            io.execute {
                val payload = try {
                    File(path).readText(Charsets.UTF_8)
                } catch (e: Exception) {
                    reply.failure(PluginFailure("Failed", e.message ?: "read payload failed"))
                    return@execute
                }
                main.post {
                    try {
                        startShareRender(payload, requestId)
                        reply.success(true)
                    } catch (e: Exception) {
                        reply.failure(PluginFailure("Failed", e.message ?: "start share render failed"))
                    }
                }
            }
            return
        }
        val payload = args.optString("payload")
        try {
            startShareRender(payload, requestId)
            reply.success(true)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: "start share render failed"))
        }
    }

    private fun startShareRender(payload: String, requestId: String) {
        val activity = hookedActivity ?: PluginHost.activity ?: throw IllegalStateException("no activity")
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post {
                try {
                    startShareRender(payload, requestId)
                } catch (e: Exception) {
                    emitShareImageDone(false)
                }
            }
            return
        }
        cleanupShareRender()
        clearSharePreviewDir()
        shareRenderPayload = payload
        val token = ++shareRenderToken
        val hostWindow = HostImpl.windows.entries.firstOrNull { it.value is WebWindow && it.value.view.isShown }
            ?: HostImpl.windows.entries.firstOrNull { it.value is WebWindow }
            ?: throw IllegalStateException("no app window")
        val hostWindowId = hostWindow.key
        val wv = WebView(activity)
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
        wv.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                val uri = request.url ?: return null
                val host = uri.host ?: return null
                if (uri.scheme == "https" && host.endsWith(".localhost")) {
                    return try {
                        Schemes.request(hostWindowId, request)
                    } catch (_: Exception) {
                        null
                    }
                }
                return null
            }
        }
        wv.addJavascriptInterface(object {
            @JavascriptInterface
            fun getPayload(): String = shareRenderPayload

            @JavascriptInterface
            fun ready(height: Int) {
                main.post {
                    if (shareRenderToken == token && shareRenderWebView === wv) {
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

            @JavascriptInterface
            fun fail() {
                main.post {
                    if (shareRenderToken == token && shareRenderWebView === wv) {
                        cleanupShareRender()
                        emitShareImageDone(false)
                    }
                }
            }
        }, "AndroidShare")
        val dm = activity.resources.displayMetrics
        val widthPx = Math.round(360f * dm.density)
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val params = android.widget.FrameLayout.LayoutParams(widthPx, 100)
        content.addView(wv, params)
        wv.translationX = 20000f
        shareRenderWebView = wv
        wv.loadUrl("https://mygo.localhost/?shareRender=1&t=" + System.currentTimeMillis())
        val timeout = Runnable {
            if (shareRenderToken == token && shareRenderWebView === wv) {
                cleanupShareRender()
                emitShareImageDone(false)
            }
        }
        shareRenderTimeout = timeout
        wv.postDelayed(timeout, 45000)
    }

    private fun captureShareRender(wv: WebView, heightCss: Int, token: Int, force: Boolean = false) {
        if (shareRenderToken != token || shareRenderWebView !== wv) {
            return
        }
        val activity = hookedActivity ?: PluginHost.activity
        if (activity == null || activity.isFinishing || activity.isDestroyed) {
            cleanupShareRender()
            emitShareImageDone(false)
            return
        }
        val dm = activity.resources.displayMetrics
        val widthPx = Math.round(360f * dm.density)
        val requestedHeightPx = Math.max(
            200,
            Math.ceil((Math.max(1, heightCss) * dm.density).toDouble()).toInt()
        )
        if (requestedHeightPx > shareMaxHeightPx && !force) {
            try {
                AlertDialog.Builder(activity)
                    .setTitle(tr("对话过长", "Conversation too long"))
                    .setMessage(tr("当前对话过长，导出将截断对话内容，是否继续？", "This conversation is too long. The exported image will be truncated. Continue?"))
                    .setPositiveButton(tr("继续导出", "Continue")) { _, _ ->
                        captureShareRender(wv, heightCss, token, true)
                    }
                    .setNegativeButton(tr("取消", "Cancel")) { _, _ ->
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
            View.MeasureSpec.makeMeasureSpec(widthPx, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(heightPx, View.MeasureSpec.EXACTLY)
        )
        wv.layout(0, 0, widthPx, heightPx)
        wv.postDelayed({
            if (shareRenderToken != token || shareRenderWebView !== wv) {
                return@postDelayed
            }
            var bitmap: Bitmap? = null
            try {
                bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(bitmap)
                canvas.drawColor(Color.WHITE)
                wv.draw(canvas)
            } catch (t: Throwable) {
                try {
                    bitmap?.recycle()
                } catch (_: Throwable) {
                }
                cleanupShareRender()
                emitShareImageDone(false)
                return@postDelayed
            }
            // 画完立即销毁离屏 WebView，避免编码大图期间还常驻一个渲染进程
            cleanupShareRenderView()
            val readyBitmap = bitmap ?: return@postDelayed
            io.execute {
                if (shareRenderToken != token) {
                    try {
                        readyBitmap.recycle()
                    } catch (_: Throwable) {
                    }
                    return@execute
                }
                try {
                    val fileName = "deepseek-share-${System.currentTimeMillis()}.png"
                    val file = File(sharePreviewDir(), fileName)
                    var wrote = false
                    try {
                        FileOutputStream(file).use { out ->
                            wrote = readyBitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                        }
                    } catch (_: Throwable) {
                        wrote = false
                    }
                    try {
                        readyBitmap.recycle()
                    } catch (_: Throwable) {
                    }
                    if (shareRenderToken != token) {
                        return@execute
                    }
                    if (!wrote || file.length() == 0L) {
                        runCatching { file.delete() }
                        main.post {
                            if (shareRenderToken == token) {
                                cleanupShareRender()
                                emitShareImageDone(false)
                            }
                        }
                        return@execute
                    }
                    // 直接压缩到预览文件并流式复制到相册，省掉整张 PNG 字节数组的多份内存拷贝
                    val previewUrl = "https://bridge.localhost/share-preview/" + fileName
                    val ok = saveImageToAlbumFile(file, fileName)
                    main.post {
                        if (shareRenderToken != token) {
                            return@post
                        }
                        cleanupShareRender()
                        emitShareImageDone(ok)
                        emitSharePreview(previewUrl, fileName, widthPx, heightPx)
                    }
                } catch (t: Throwable) {
                    try {
                        readyBitmap.recycle()
                    } catch (_: Throwable) {
                    }
                    main.post {
                        if (shareRenderToken != token) {
                            return@post
                        }
                        cleanupShareRender()
                        emitShareImageDone(false)
                    }
                }
            }
        }, 280)
    }

    private fun saveImageToAlbumFile(imageFile: File, name: String): Boolean {
        val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifEmpty { "image.png" }
        val ctx = PluginHost.context
        val storagePermissions = arrayOf(
            Manifest.permission.WRITE_EXTERNAL_STORAGE,
            Manifest.permission.READ_EXTERNAL_STORAGE,
        )
        if (Build.VERSION.SDK_INT <= 28 &&
            storagePermissions.any {
                ContextCompat.checkSelfPermission(ctx, it) != PackageManager.PERMISSION_GRANTED
            }
        ) {
            pendingAlbumPath = imageFile.absolutePath
            pendingAlbumName = safe
            main.post {
                try {
                    PluginHost.requestPermissions(storagePermissions) { granted ->
                        main.post {
                            val pendingPath = pendingAlbumPath
                            val pendingName = pendingAlbumName
                            pendingAlbumPath = ""
                            pendingAlbumName = ""
                            if (granted && pendingPath.isNotEmpty()) {
                                io.execute {
                                    if (!writeImageFileToAlbum(File(pendingPath), pendingName)) {
                                        toastShare(tr("保存图片失败", "Failed to save image"))
                                    }
                                }
                            } else if (!granted) {
                                toastShare(tr("需要存储权限才能保存到相册", "Storage permission is required to save to the gallery"))
                            }
                        }
                    }
                } catch (_: Exception) {
                    toastShare(tr("需要存储权限才能保存到相册", "Storage permission is required to save to the gallery"))
                }
            }
            // 权限请求已发起，后续会异步保存；这里按成功处理，避免前端再走画布兜底重复保存/重复请求权限
            return true
        }
        return writeImageFileToAlbum(imageFile, safe)
    }

    private fun writeImageFileToAlbum(imageFile: File, safe: String): Boolean {
        val ctx = PluginHost.context
        return try {
            if (Build.VERSION.SDK_INT >= 29) {
                val resolver = ctx.contentResolver
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, safe)
                    put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                    put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/DeepSeek")
                    put(MediaStore.Images.Media.IS_PENDING, 1)
                }
                val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                    ?: throw IllegalStateException("insert failed")
                try {
                    resolver.openOutputStream(uri)?.use { out ->
                        imageFile.inputStream().use { input -> input.copyTo(out) }
                    } ?: throw IllegalStateException("open output failed")
                    val done = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
                    resolver.update(uri, done, null, null)
                } catch (e: Exception) {
                    try { resolver.delete(uri, null, null) } catch (_: Exception) {}
                    throw e
                }
            } else {
                @Suppress("DEPRECATION")
                val dir = File(
                    Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                    "DeepSeek",
                ).apply { mkdirs() }
                val file = File(dir, safe)
                try {
                    file.outputStream().use { out ->
                        imageFile.inputStream().use { input -> input.copyTo(out) }
                    }
                    MediaScannerConnection.scanFile(ctx, arrayOf(file.absolutePath), arrayOf("image/png"), null)
                } catch (e: Exception) {
                    try { file.delete() } catch (_: Exception) {}
                    throw e
                }
            }
            toastShare(tr("已保存到系统相册", "Saved to gallery"))
            true
        } catch (e: Exception) {
            toastShare(tr("保存图片失败：", "Failed to save image: ") + (e.message ?: tr("未知错误", "Unknown error")), true)
            false
        }
    }

    /* ---------- native picker / camera ---------- */

    private fun nativeSharedDir(): File =
        File(PluginHost.context.filesDir, "shared_files").apply { if (!exists()) mkdirs() }

    private fun applyCameraSystemBars(activity: Activity) {
        try {
            val window = activity.window ?: return
            val decor = window.decorView
            WindowCompat.getInsetsController(window, decor).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
            if (Build.VERSION.SDK_INT >= 30) {
                val native = decor.windowInsetsController
                if (native != null) {
                    native.systemBarsBehavior = android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    native.hide(android.view.WindowInsets.Type.systemBars())
                } else {
                    WindowCompat.getInsetsController(window, decor).apply {
                        systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                        hide(WindowInsetsCompat.Type.systemBars())
                    }
                }
            } else {
                @Suppress("DEPRECATION")
                decor.systemUiVisibility = (
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                        View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                        View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_FULLSCREEN or
                        View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                        View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    )
            }
            // 部分定制 ROM 会忽略 InsetsController.hide，补上传统全屏标志隐藏状态栏
            if (window.attributes.flags and WindowManager.LayoutParams.FLAG_FULLSCREEN == 0) {
                window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            }
        } catch (_: Throwable) {
        }
    }

    private fun restoreCameraChildVisibility() {
        try {
            val root = HostImpl.root
            for ((v, vis) in cameraSavedChildVis) {
                if (v.parent === root && v !== cameraStackView) {
                    v.visibility = vis
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun ensureCameraBlackBackdrop(cameraView: View) {
        try {
            // 相机窗口整棵视图链压黑：Go 原生 UI 首帧未出/透明时也不会露出白色宿主背景
            cameraView.setBackgroundColor(android.graphics.Color.BLACK)
            val stack = cameraView as? ViewGroup
            if (stack != null) {
                for (i in 0 until stack.childCount) {
                    val page = stack.getChildAt(i)
                    page.setBackgroundColor(android.graphics.Color.BLACK)
                    val pageGroup = page as? ViewGroup
                    if (pageGroup != null) {
                        for (j in 0 until pageGroup.childCount) {
                            pageGroup.getChildAt(j).setBackgroundColor(android.graphics.Color.BLACK)
                        }
                    }
                }
                var existing = cameraBackdrop
                if (existing == null || existing.parent !== stack) {
                    existing?.let { (it.parent as? ViewGroup)?.removeView(it) }
                    val bd = View(cameraView.context).apply {
                        setBackgroundColor(android.graphics.Color.BLACK)
                        isClickable = false
                        isFocusable = false
                        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    }
                    stack.addView(
                        bd,
                        0,
                        android.widget.FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                        )
                    )
                    cameraBackdrop = bd
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun prepareCameraStackParked(view: View) {
        cameraStackView = view
        ensureCameraBlackBackdrop(view)
        val root = HostImpl.root
        val h = if (view.height > 0) view.height.toFloat() else root.height.toFloat()
        view.animate().cancel()
        view.translationY = h
    }

    private fun startCameraSlideIn() {
        if (!cameraModeActive || cameraSlideInStarted) {
            return
        }
        val root = HostImpl.root
        val view = cameraStackView ?: return
        cameraSlideInStarted = true
        cameraParkRunnable?.let { main.removeCallbacks(it) }
        cameraParkRunnable = null
        ensureCameraBlackBackdrop(view)
        // 滑入时先让底层 App 可见，像设置页一样盖上来
        restoreCameraChildVisibility()
        root.post { restoreCameraChildVisibility() }
        val h = if (view.height > 0) view.height.toFloat() else root.height.toFloat()
        view.animate().cancel()
        view.translationY = h
        view.animate()
            .translationY(0f)
            .setDuration(260L)
            .setInterpolator(android.view.animation.DecelerateInterpolator())
            .start()
        PluginHost.activity?.let { applyCameraSystemBars(it) }
        root.postDelayed({ if (cameraModeActive) PluginHost.activity?.let { applyCameraSystemBars(it) } }, 80L)
    }

    private fun removeCameraOpenWatcher() {
        cameraOpenWatcher?.let { w ->
            try {
                val vto = HostImpl.root.viewTreeObserver
                if (vto.isAlive) vto.removeOnPreDrawListener(w)
            } catch (_: Throwable) {
            }
        }
        cameraOpenWatcher = null
    }

    private fun installCameraOpenWatcher() {
        removeCameraOpenWatcher()
        try {
            val root = HostImpl.root
            val watcher = ViewTreeObserver.OnPreDrawListener {
                if (cameraModeActive) {
                    try {
                        val r = HostImpl.root
                        if (cameraStackView == null && r.childCount > cameraSavedChildCount) {
                            val top = r.getChildAt(r.childCount - 1)
                            if (top != null) {
                                cameraStackView = top
                                top.setBackgroundColor(android.graphics.Color.BLACK)
                                val h = if (top.height > 0) top.height.toFloat() else r.height.toFloat()
                                top.animate().cancel()
                                top.translationY = h
                            }
                        }
                        // MyGo 显示新窗口时会把底层 App 置为 INVISIBLE，绘制前立即恢复，避免出现全屏黑帧
                        restoreCameraChildVisibility()
                    } catch (_: Throwable) {
                    }
                }
                true
            }
            root.viewTreeObserver.addOnPreDrawListener(watcher)
            cameraOpenWatcher = watcher
        } catch (_: Throwable) {
        }
    }

    private fun startCameraParkWatcher() {
        cameraParkRunnable?.let { main.removeCallbacks(it) }
        val park = object : Runnable {
            private var attempts = 0
            override fun run() {
                if (!cameraModeActive) {
                    return
                }
                if (cameraStackView != null) {
                    restoreCameraChildVisibility()
                    return
                }
                val root = HostImpl.root
                restoreCameraChildVisibility()
                if (root.childCount > cameraSavedChildCount) {
                    val top = root.getChildAt(root.childCount - 1)
                    if (top != null) {
                        prepareCameraStackParked(top)
                        restoreCameraChildVisibility()
                        if (cameraSlideRequested) {
                            startCameraSlideIn()
                        }
                        return
                    }
                }
                if (attempts < 1000) {
                    attempts++
                    main.postDelayed(this, 8L)
                }
            }
        }
        cameraParkRunnable = park
        main.post(park)
    }

    private fun cameraSlide(show: Boolean, attempt: Int = 0) {
        try {
            val root = HostImpl.root
            if (show) {
                cameraSlideRequested = true
                if (!cameraModeActive || cameraSlideInStarted) {
                    return
                }
                if (cameraStackView == null && root.childCount > cameraSavedChildCount) {
                    val top = root.getChildAt(root.childCount - 1)
                    if (top != null) {
                        prepareCameraStackParked(top)
                    }
                }
                if (cameraStackView != null) {
                    startCameraSlideIn()
                    return
                }
                // 冷启动/首次更新后窗口创建较慢，持续等待而不是放弃
                if (attempt < 600) {
                    root.postDelayed({ cameraSlide(true, attempt + 1) }, 16L)
                }
            } else {
                cameraSlideRequested = false
                cameraSlideInStarted = false
                cameraParkRunnable?.let { main.removeCallbacks(it) }
                cameraParkRunnable = null
                // 退出时恢复底层 App 可见，让相机滑落露出 App
                restoreCameraChildVisibility()
                val view = cameraStackView ?: root.getChildAt(root.childCount - 1)
                if (view != null) {
                    cameraStackView = view
                    val h = if (view.height > 0) view.height.toFloat() else root.height.toFloat()
                    view.animate().cancel()
                    view.animate()
                        .translationY(h)
                        .setDuration(220L)
                        .setInterpolator(android.view.animation.AccelerateInterpolator())
                        .start()
                }
            }
        } catch (_: Throwable) {
        }
    }

    private fun cameraBars(active: Boolean) {
        cameraModeActive = active
        if (!active) {
            restoreCameraBarsNow()
            return
        }
        val activity = PluginHost.activity ?: return
        val window = activity.window ?: return
        try {
            val decor = window.decorView
            val root = HostImpl.root
            if (!cameraBarsActive) {
                cameraSavedStatusBarColor = window.statusBarColor
                cameraSavedNavBarColor = window.navigationBarColor
                cameraSavedSystemUiVisibility = decor.systemUiVisibility
                cameraSavedRootBg = root.background
                cameraSavedDecorBg = decor.background
                cameraSavedWindowFlags = window.attributes.flags
                cameraSavedChildVis.clear()
                for (i in 0 until root.childCount) {
                    val child = root.getChildAt(i)
                    cameraSavedChildVis[child] = child.visibility
                }
                cameraBarsActive = true
            }
            WindowCompat.setDecorFitsSystemWindows(window, false)
            if (Build.VERSION.SDK_INT >= 30) {
                window.setDecorFitsSystemWindows(false)
            }
            window.statusBarColor = android.graphics.Color.BLACK
            window.navigationBarColor = android.graphics.Color.BLACK
            decor.setBackgroundColor(android.graphics.Color.BLACK)
            root.setBackgroundColor(android.graphics.Color.BLACK)
            cameraStackView = null
            cameraSlideRequested = false
            cameraSlideInStarted = false
            cameraSavedChildCount = root.childCount
            // 相机窗口一挂到 root 就先把整窗压黑并停到屏幕外，等 Go 滑入指令再动画，避免白卡片/闪屏
            installCameraOpenWatcher()
            startCameraParkWatcher()
            applyCameraSystemBars(activity)
            if (cameraBarsKeeper == null) {
                val keeper = object : Runnable {
                    override fun run() {
                        if (!cameraModeActive) {
                            return
                        }
                        PluginHost.activity?.let { applyCameraSystemBars(it) }
                        main.postDelayed(this, 200L)
                    }
                }
                cameraBarsKeeper = keeper
                main.postDelayed(keeper, 80L)
            }
        } catch (_: Throwable) {
        }
    }

    private fun restoreCameraBarsNow() {
        cameraBarsKeeper?.let { main.removeCallbacks(it) }
        cameraBarsKeeper = null
        removeCameraOpenWatcher()
        val activity = PluginHost.activity ?: return
        val window = activity.window ?: return
        try {
            val decor = window.decorView
            val root = HostImpl.root
            cameraParkRunnable?.let { main.removeCallbacks(it) }
            cameraParkRunnable = null
            cameraSlideRequested = false
            cameraSlideInStarted = false
            cameraBackdrop?.let { bd -> (bd.parent as? ViewGroup)?.removeView(bd) }
            cameraBackdrop = null
            cameraStackView?.let { view ->
                view.animate().cancel()
                view.translationY = 0f
            }
            cameraStackView = null
            restoreCameraChildVisibility()
            cameraSavedChildVis.clear()
            root.background = cameraSavedRootBg
            decor.background = cameraSavedDecorBg
            window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            if (cameraSavedWindowFlags and WindowManager.LayoutParams.FLAG_FULLSCREEN != 0) {
                window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
            }
            window.statusBarColor = cameraSavedStatusBarColor
            window.navigationBarColor = cameraSavedNavBarColor
            WindowCompat.setDecorFitsSystemWindows(window, false)
            if (Build.VERSION.SDK_INT >= 30) {
                window.setDecorFitsSystemWindows(false)
                decor.windowInsetsController?.show(android.view.WindowInsets.Type.systemBars())
            } else {
                window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN)
                @Suppress("DEPRECATION")
                decor.systemUiVisibility = cameraSavedSystemUiVisibility
            }
            WindowCompat.getInsetsController(window, decor).apply {
                val darkMode = (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                    Configuration.UI_MODE_NIGHT_YES
                isAppearanceLightStatusBars = !darkMode
                isAppearanceLightNavigationBars = !darkMode
                show(WindowInsetsCompat.Type.systemBars())
            }
            cameraBarsActive = false
        } catch (_: Throwable) {
        }
    }

    private fun cameraLastFrameValid(): Boolean {
        return try {
            val f = File(PluginHost.context.filesDir, "camera_last_frame.jpg")
            if (!f.isFile || f.length() == 0L) {
                return false
            }
            val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            android.graphics.BitmapFactory.decodeFile(f.absolutePath, opts)
            val ok = opts.outWidth > 0 && opts.outHeight > 0
            if (!ok) {
                f.delete()
            }
            ok
        } catch (_: Throwable) {
            false
        }
    }

    private fun nativeCameraSupported(): Boolean {
        return try {
            val ctx = PluginHost.context
            val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? android.app.ActivityManager
            val glVersion = am?.deviceConfigurationInfo?.reqGlEsVersion ?: 0
            if (glVersion < 0x30000) {
                // MyGo 原生 UI 依赖 GLES3；旧设备退回系统相机，保证功能可用
                return false
            }
            val ok = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) &&
                (ctx.getSystemService(Context.CAMERA_SERVICE) as? android.hardware.camera2.CameraManager)
                    ?.cameraIdList?.isNotEmpty() == true
            ok
        } catch (t: Throwable) {
            false
        }
    }

    private fun nativeCameraViewFor(args: JSONObject): NativeCameraView? {
        val id = args.optLong("id")
        return synchronized(nativeCameraLock) { nativeCameraViews[id] }
    }

    private fun cancelPickerIfPicking() {
        val state = try {
            JSONObject(synchronized(pickerLock) { pickerStateJson }).optString("state")
        } catch (_: Exception) {
            ""
        }
        if (state == "picking") {
            setPickerState("cancelled")
        }
    }

    private fun cleanNativeSharedDir() {
        try {
            nativeSharedDir().listFiles()?.forEach { it.delete() }
        } catch (_: Exception) {
        }
    }

    private fun setPickerState(
        state: String,
        files: JSONArray = JSONArray(),
        error: String = "",
        skipped: Int = 0,
    ) {
        synchronized(pickerLock) {
            pickerStateJson = JSONObject()
                .put("state", state)
                .put("error", error)
                .put("files", files)
                .put("skipped", skipped)
                .toString()
        }
    }

    private fun pickerState(reply: PluginReply) {
        val raw = synchronized(pickerLock) { pickerStateJson }
        try {
            reply.success(JSONObject(raw))
        } catch (_: Exception) {
            reply.success(JSONObject().put("state", "idle").put("files", JSONArray()))
        }
    }

    private fun pickerReset() {
        setPickerState("idle")
        io.execute { cleanNativeSharedDir() }
    }

    private fun capturePhoto(args: JSONObject, reply: PluginReply) {
        val activity = PluginHost.activity
        if (activity == null) {
            setPickerState("error", error = "activity not ready")
            reply.failure(PluginFailure("NoActivity", "activity not ready"))
            return
        }
        setPickerState("picking")
        val launch = {
            try {
                io.execute { cleanNativeSharedDir() }
                val tmpDir = File(PluginHost.context.cacheDir, "photos").apply { mkdirs() }
                val tmp = File.createTempFile("capture_", ".jpg", tmpDir)
                val uri = FileProvider.getUriForFile(
                    PluginHost.context,
                    PluginHost.context.packageName + ".mygo.files",
                    tmp,
                )
                val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                    putExtra(MediaStore.EXTRA_OUTPUT, uri)
                    addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    clipData = ClipData.newRawUri("", uri)
                }
                PluginHost.startForResult(intent) { resultCode, _ ->
                    if (resultCode != Activity.RESULT_OK) {
                        setPickerState("cancelled")
                        try {
                            tmp.delete()
                        } catch (_: Exception) {
                        }
                        return@startForResult
                    }
                    io.execute {
                        try {
                            if (tmp.isFile && tmp.length() > 0) {
                                val ts = System.currentTimeMillis()
                                val stored = File(nativeSharedDir(), "camera-$ts.jpg")
                                tmp.copyTo(stored, overwrite = true)
                                val info = JSONObject()
                                    .put("name", "photo_$ts.jpg")
                                    .put("mime", "image/jpeg")
                                    .put("size", stored.length())
                                    .put("url", "https://bridge.localhost/native-shared/" + stored.name)
                                setPickerState("ready", JSONArray().put(info))
                            } else {
                                setPickerState("cancelled")
                            }
                        } catch (e: Exception) {
                            setPickerState("error", error = e.message ?: tr("拍照失败", "Failed to take photo"))
                        } finally {
                            try {
                                tmp.delete()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                setPickerState("error", error = e.message ?: tr("无法打开相机", "Cannot open camera"))
            }
        }
        val cameraPermission = Manifest.permission.CAMERA
        if (ContextCompat.checkSelfPermission(PluginHost.context, cameraPermission) != PackageManager.PERMISSION_GRANTED) {
            PluginHost.requestPermissions(arrayOf(cameraPermission)) { granted ->
                main.post {
                    if (granted) launch() else setPickerState("error", error = tr("需要相机权限", "Camera permission is required"))
                }
            }
        } else {
            main.post { launch() }
        }
        reply.success(true)
    }

    private fun pickFiles(args: JSONObject, reply: PluginReply, imagesOnly: Boolean = false) {
        val activity = PluginHost.activity
        if (activity == null) {
            setPickerState("error", error = "activity not ready")
            reply.failure(PluginFailure("NoActivity", "activity not ready"))
            return
        }
        val multiple = args.optBoolean("multiple", true)
        val accepts = args.optJSONArray("accepts") ?: runCatching {
            JSONArray(args.optString("accepts", "[]"))
        }.getOrDefault(JSONArray())
        val mimes = ArrayList<String>()
        val mm = MimeTypeMap.getSingleton()
        for (i in 0 until accepts.length()) {
            val ext = accepts.optString(i).trim().lowercase().trimStart('.')
            val mime = mm.getMimeTypeFromExtension(ext)
            if (mime != null && !mimes.contains(mime)) mimes.add(mime)
        }
        setPickerState("picking")
        val intent = if (imagesOnly) {
            // 走系统相册/图片选择界面，由原生复制到应用缓存，避免各厂商 WebView 文件回调差异
            Intent(Intent.ACTION_GET_CONTENT).apply {
                type = "image/*"
                addCategory(Intent.CATEGORY_OPENABLE)
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        } else {
            Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (mimes.size == 1 && !mimes[0].startsWith("application/")) mimes[0] else "*/*"
                if (mimes.isNotEmpty()) {
                    putExtra(Intent.EXTRA_MIME_TYPES, (mimes + "application/octet-stream").distinct().toTypedArray())
                }
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }
        main.post {
            try {
                PluginHost.startForResult(intent) { resultCode, data ->
                    if (resultCode != Activity.RESULT_OK || data == null) {
                        setPickerState("cancelled")
                        return@startForResult
                    }
                    val uris = ArrayList<Uri>()
                    data.clipData?.let { clip ->
                        for (i in 0 until clip.itemCount) {
                            clip.getItemAt(i)?.uri?.let { uris.add(it) }
                        }
                    }
                    if (uris.isEmpty()) data.data?.let { uris.add(it) }
                    if (uris.isEmpty()) {
                        setPickerState("cancelled")
                        return@startForResult
                    }
                    io.execute {
                        try {
                            cleanNativeSharedDir()
                            val files = JSONArray()
                            val resolver = PluginHost.context.contentResolver
                            var oversized = 0
                            uris.forEachIndexed { index, uri ->
                                var name = ""
                                var size = 0L
                                try {
                                    resolver.query(
                                        uri,
                                        arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                                        null,
                                        null,
                                        null,
                                    )?.use { cursor ->
                                        if (cursor.moveToFirst()) {
                                            val ni = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                                            if (ni >= 0) name = cursor.getString(ni) ?: ""
                                            val si = cursor.getColumnIndex(OpenableColumns.SIZE)
                                            if (si >= 0 && !cursor.isNull(si)) size = cursor.getLong(si)
                                        }
                                    }
                                } catch (_: Exception) {
                                }
                                if (name.isBlank()) name = uri.lastPathSegment ?: "file_$index"
                                val rawExt = name.substringAfterLast('.', "").lowercase()
                                val ext = if (rawExt.isNotEmpty() && rawExt.length <= 10) ".$rawExt" else ""
                                val stored = File(nativeSharedDir(), "pick-$index$ext")
                                val input = try {
                                    resolver.openInputStream(uri)
                                } catch (_: Exception) {
                                    null
                                }
                                if (input == null) return@forEachIndexed
                                val maxPickBytes = 64L * 1024 * 1024
                                if (size > maxPickBytes) {
                                    oversized += 1
                                    return@forEachIndexed
                                }
                                var tooLarge = false
                                input.use { src ->
                                    stored.outputStream().use { out ->
                                        val buf = ByteArray(64 * 1024)
                                        var total = 0L
                                        while (true) {
                                            val n = src.read(buf)
                                            if (n < 0) break
                                            total += n
                                            if (total > maxPickBytes) {
                                                tooLarge = true
                                                break
                                            }
                                            out.write(buf, 0, n)
                                        }
                                    }
                                }
                                if (tooLarge) {
                                    stored.delete()
                                    oversized += 1
                                    return@forEachIndexed
                                }
                                if (size <= 0) size = stored.length()
                                val mime = resolver.getType(uri)
                                    ?: mm.getMimeTypeFromExtension(rawExt)
                                    ?: "application/octet-stream"
                                files.put(
                                    JSONObject()
                                        .put("name", name)
                                        .put("size", size)
                                        .put("mime", mime)
                                        .put("url", "https://bridge.localhost/native-shared/" + stored.name),
                                )
                            }
                            if (files.length() == 0) {
                                val error = if (oversized > 0) {
                                    tr("单个文件不能超过 64MB", "Each file must be 64 MB or smaller")
                                } else {
                                    tr("读取文件失败", "Failed to read file")
                                }
                                setPickerState("error", error = error)
                            } else {
                                setPickerState("ready", files, skipped = oversized)
                            }
                        } catch (e: Exception) {
                            setPickerState("error", error = e.message ?: tr("读取文件失败", "Failed to read file"))
                        }
                    }
                }
            } catch (e: Exception) {
                setPickerState("error", error = e.message ?: tr("无法打开文件选择器", "Cannot open file picker"))
            }
        }
        reply.success(true)
    }

    /* ---------- share preview ---------- */

    private fun sharePreviewDir(): File =
        File(PluginHost.context.filesDir, "share-preview").apply { if (!exists()) mkdirs() }

    private fun clearSharePreviewDir() {
        try {
            sharePreviewDir().listFiles()?.forEach { if (it.isFile) it.delete() }
        } catch (_: Exception) {
        }
    }

    private fun emitSharePreview(url: String, name: String, width: Int, height: Int) {
        if (url.isEmpty()) return
        main.post {
            try {
                val payload = JSONObject()
                    .put("ok", true)
                    .put("url", url)
                    .put("name", name)
                    .put("width", width)
                    .put("height", height)
                val windows = HostImpl.windows.values.filterIsInstance<WebWindow>()
                val web = windows.firstOrNull { it.view.isShown }?.web ?: windows.firstOrNull()?.web
                web?.evaluateJavascript(
                    "window.__dsShareImagePreview && window.__dsShareImagePreview(" +
                        JSONObject.quote(payload.toString()) + ")",
                    null,
                )
            } catch (_: Exception) {
            }
        }
    }

    private fun setWebViewDebug(args: JSONObject, reply: PluginReply) {
        val enabled = args.optBoolean("enabled", false)
        try {
            WebView.setWebContentsDebuggingEnabled(enabled)
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: "debug toggle failed"))
        }
    }

    private fun writeImageFileToAlbum(file: File, name: String, mime: String) {
        val ctx = PluginHost.context
        if (Build.VERSION.SDK_INT >= 29) {
            val resolver = ctx.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, name)
                put(MediaStore.Images.Media.MIME_TYPE, mime)
                put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/DeepSeek")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("insert failed")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    file.inputStream().use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("open output failed")
                val done = ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }
                resolver.update(uri, done, null, null)
            } catch (e: Exception) {
                try { resolver.delete(uri, null, null) } catch (_: Exception) {}
                throw e
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                "DeepSeek",
            ).apply { mkdirs() }
            val target = File(dir, name)
            try {
                file.copyTo(target, overwrite = true)
                MediaScannerConnection.scanFile(ctx, arrayOf(target.absolutePath), arrayOf(mime), null)
            } catch (e: Exception) {
                try { target.delete() } catch (_: Exception) {}
                throw e
            }
        }
    }

    private fun saveImageToAlbum(args: JSONObject, reply: PluginReply) {
        val file = File(args.optString("path"))
        if (!file.isFile) {
            reply.failure(PluginFailure("Failed", "image missing"))
            return
        }
        val name = args.optString("name").ifBlank { "image.png" }
        val mime = args.optString("mime").ifBlank { "image/png" }
        val ctx = PluginHost.context
        if (needsLegacyWritePermission(ctx)) {
            requestLegacyWritePermission(
                onGranted = {
                    io.execute {
                        try {
                            writeImageFileToAlbum(file, name, mime)
                            reply.success(null)
                        } catch (e: Exception) {
                            reply.failure(PluginFailure("Failed", e.message ?: tr("保存失败", "Save failed")))
                        }
                    }
                },
                onDenied = {
                    reply.failure(PluginFailure("Permission", tr("需要存储权限才能保存到相册", "Storage permission is required to save to the gallery")))
                },
            )
            return
        }
        try {
            writeImageFileToAlbum(file, name, mime)
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("保存失败", "Save failed")))
        }
    }

    private fun listPhotos(args: JSONObject, reply: PluginReply) {
        val limit = args.optInt("limit", 12).coerceIn(1, 60)
        val result = JSONArray()
        try {
            val resolver = PluginHost.context.contentResolver
            val collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            val projection = arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.MIME_TYPE,
                MediaStore.Images.Media.SIZE,
            )
            resolver.query(
                collection,
                projection,
                null,
                null,
                "${MediaStore.Images.Media.DATE_ADDED} DESC",
            )?.use { cursor ->
                val idIdx = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
                val nameIdx = cursor.getColumnIndex(MediaStore.Images.Media.DISPLAY_NAME)
                val mimeIdx = cursor.getColumnIndex(MediaStore.Images.Media.MIME_TYPE)
                val sizeIdx = cursor.getColumnIndex(MediaStore.Images.Media.SIZE)
                while (cursor.moveToNext() && result.length() < limit) {
                    val id = cursor.getLong(idIdx)
                    val url = ContentUris.withAppendedId(collection, id).toString()
                    result.put(
                        JSONObject()
                            .put("id", url)
                            .put("name", if (nameIdx >= 0) cursor.getString(nameIdx) ?: "" else "")
                            .put("mime", if (mimeIdx >= 0) cursor.getString(mimeIdx) ?: "" else "")
                            .put("size", if (sizeIdx >= 0) cursor.getLong(sizeIdx) else 0L),
                    )
                }
            }
            reply.success(JSONObject().put("photos", result))
        } catch (e: Exception) {
            reply.success(JSONObject().put("photos", JSONArray()))
        }
    }

    private fun mediaPhotoUri(raw: String): Uri {
        val uri = Uri.parse(raw)
        val scheme = uri.scheme?.lowercase() ?: ""
        val authority = uri.authority?.lowercase() ?: ""
        if (scheme != "content" || authority != "media") {
            throw IllegalArgumentException("invalid media uri")
        }
        return uri
    }

    private fun readMediaBytes(uri: Uri, maxBytes: Int): ByteArray {
        val resolver = PluginHost.context.contentResolver
        val input = resolver.openInputStream(uri) ?: throw IllegalStateException("open failed")
        input.use { stream ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(64 * 1024)
            var total = 0
            while (true) {
                val n = stream.read(buf)
                if (n < 0) break
                if (n == 0) continue
                total += n
                if (total > maxBytes) throw IllegalStateException("image too large")
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }
    }

    private fun photoPreview(args: JSONObject, reply: PluginReply) {
        val id = args.optString("id")
        val size = args.optInt("size", 512).coerceIn(64, 2048)
        try {
            val uri = mediaPhotoUri(id)
            val resolver = PluginHost.context.contentResolver
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            var sample = 1
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
            while (maxDim / (sample * 2) >= size) sample *= 2
            val opts = BitmapFactory.Options().apply { inSampleSize = sample }
            var bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
                ?: throw IllegalStateException("decode failed")
            try {
                val orientation = resolver.openInputStream(uri)?.use {
                    ExifInterface(it).getAttributeInt(
                        ExifInterface.TAG_ORIENTATION,
                        ExifInterface.ORIENTATION_NORMAL,
                    )
                } ?: ExifInterface.ORIENTATION_NORMAL
                val matrix = Matrix()
                when (orientation) {
                    ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
                    ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
                    ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
                    ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
                    ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
                    ExifInterface.ORIENTATION_TRANSPOSE -> {
                        matrix.postRotate(90f)
                        matrix.postScale(-1f, 1f)
                    }
                    ExifInterface.ORIENTATION_TRANSVERSE -> {
                        matrix.postRotate(270f)
                        matrix.postScale(-1f, 1f)
                    }
                }
                if (!matrix.isIdentity) {
                    val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
                    if (rotated !== bitmap) {
                        bitmap.recycle()
                        bitmap = rotated
                    }
                }
            } catch (_: Exception) {
            }
            val out = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, 82, out)
            bitmap.recycle()
            val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
            reply.success(JSONObject().put("dataUri", "data:image/jpeg;base64,$b64"))
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("读取预览失败", "Failed to read preview")))
        }
    }

    private fun photoData(args: JSONObject, reply: PluginReply) {
        val id = args.optString("id")
        try {
            val uri = mediaPhotoUri(id)
            val resolver = PluginHost.context.contentResolver
            val bytes = readMediaBytes(uri, 32 * 1024 * 1024)
            val mime = resolver.getType(uri) ?: "image/jpeg"
            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            reply.success(JSONObject().put("dataUri", "data:$mime;base64,$b64"))
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("读取图片失败", "Failed to read image")))
        }
    }

    private fun photoFile(args: JSONObject, reply: PluginReply) {
        val id = args.optString("id")
        try {
            val uri = mediaPhotoUri(id)
            val resolver = PluginHost.context.contentResolver
            val mime = resolver.getType(uri) ?: "image/jpeg"
            var displayName = ""
            var declaredSize = 0L
            try {
                resolver.query(
                    uri,
                    arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                    null,
                    null,
                    null,
                )?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val ni = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (ni >= 0) displayName = cursor.getString(ni) ?: ""
                        val si = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (si >= 0 && !cursor.isNull(si)) declaredSize = cursor.getLong(si)
                    }
                }
            } catch (_: Exception) {
            }
            if (displayName.isBlank()) displayName = uri.lastPathSegment ?: "photo.jpg"
            val rawExt = displayName.substringAfterLast('.', "").lowercase()
            val ext = if (rawExt.isNotEmpty() && rawExt.length <= 8) {
                ".$rawExt"
            } else {
                when (mime) {
                    "image/png" -> ".png"
                    "image/webp" -> ".webp"
                    else -> ".jpg"
                }
            }
            val dir = nativeSharedDir()
            val now = System.currentTimeMillis()
            val photos = dir.listFiles()?.filter { it.name.startsWith("photo-") }?.sortedBy { it.lastModified() } ?: emptyList()
            photos.forEach { if (now - it.lastModified() > 10 * 60 * 1000) it.delete() }
            val alive = dir.listFiles()?.filter { it.name.startsWith("photo-") }?.sortedBy { it.lastModified() } ?: emptyList()
            if (alive.size > 24) alive.take(alive.size - 24).forEach { it.delete() }
            val stored = File(dir, "photo-" + now + "-" + (id.hashCode() and 0x7fffffff) + ext)
            val input = resolver.openInputStream(uri) ?: throw IllegalStateException("open failed")
            var total = 0L
            val maxBytes = 64L * 1024 * 1024
            try {
                input.use { src ->
                    stored.outputStream().use { out ->
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = src.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > maxBytes) throw IllegalStateException("image too large")
                            out.write(buf, 0, n)
                        }
                    }
                }
            } catch (e: Exception) {
                stored.delete()
                throw e
            }
            if (declaredSize <= 0) declaredSize = total
            reply.success(
                JSONObject()
                    .put("url", "https://bridge.localhost/native-shared/" + stored.name)
                    .put("name", displayName)
                    .put("mime", mime)
                    .put("size", declaredSize)
            )
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("读取图片失败", "Failed to read image")))
        }
    }

    private fun openFile(args: JSONObject, reply: PluginReply) {
        try {
            val ctx = PluginHost.context
            val file = File(args.optString("path"))
            if (!file.isFile) throw IllegalStateException("file missing")
            val mime = args.optString("mime").ifBlank { "application/octet-stream" }
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".mygo.files", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mime)
                clipData = ClipData.newRawUri("file", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            ctx.startActivity(intent)
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("打开失败", "Failed to open")))
        }
    }

    private fun installApk(args: JSONObject, reply: PluginReply) {
        try {
            val ctx = PluginHost.context
            val file = File(args.optString("path"))
            if (!file.isFile || file.length() <= 0L) throw IllegalStateException("apk missing")
            if (!canRequestPackageInstalls(ctx)) {
                reply.failure(PluginFailure("Permission", tr("需要允许安装未知应用", "Permission to install unknown apps is required")))
                return
            }
            val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".mygo.files", file)
            val intent = Intent(Intent.ACTION_INSTALL_PACKAGE).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                clipData = ClipData.newRawUri("apk", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val activity = PluginHost.activity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("安装失败", "Installation failed")))
        }
    }

    private fun canRequestPackageInstalls(ctx: Context): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.packageManager.canRequestPackageInstalls()
            } else {
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun canInstallApk(reply: PluginReply) {
        val allowed = canRequestPackageInstalls(PluginHost.context)
        reply.success(JSONObject().put("allowed", allowed))
    }

    private fun openInstallSettings(reply: PluginReply) {
        try {
            val ctx = PluginHost.context
            val activity = PluginHost.activity
            val uri = Uri.parse("package:${ctx.packageName}")
            try {
                val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, uri)
                if (activity != null) {
                    activity.startActivity(intent)
                } else {
                    ctx.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            } catch (_: Exception) {
                val fallback = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, uri)
                if (activity != null) {
                    activity.startActivity(fallback)
                } else {
                    ctx.startActivity(fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
            reply.success(null)
        } catch (e: Exception) {
            reply.failure(PluginFailure("Failed", e.message ?: tr("无法打开设置", "Cannot open settings")))
        }
    }

}
