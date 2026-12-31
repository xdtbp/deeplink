package dev.mygo

import android.Manifest
import android.animation.ValueAnimator
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.YuvImage
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.params.MeteringRectangle
import android.hardware.camera2.params.StreamConfigurationMap
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Size
import android.view.GestureDetector
import android.view.HapticFeedbackConstants
import android.view.Gravity
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal interface NativeCameraHost {
    fun sharedDir(): File
    fun setReady(info: JSONObject)
    fun setError(message: String)
    fun cancelIfPicking()
    fun onDetached(viewId: Long)
    fun tr(zh: String, en: String): String
}

/**
 * Camera2 原生预览与拍照视图（FrameLayout 包裹 TextureView，便于镜头切换时做帧快照过渡）。
 * 预览按流比例完整显示；拍照使用 YUV_420_888 + 本地 JPEG 编码，避开部分 HAL 的 JPEG 直出问题。
 */
internal class NativeCameraView(
    context: Context,
    private val viewId: Long,
    private val host: NativeCameraHost,
) : FrameLayout(context), ScaleGestureDetector.OnScaleGestureListener {

    private data class Lens(
        val id: String,
        val chars: CameraCharacteristics,
        val facing: Int,
        val focal: Float,
        val zoomRange: ClosedFloatingPointRange<Float>?,
        val maxDigital: Float,
        val logical: Boolean,
        val hasFlash: Boolean,
        val sensorOrientation: Int,
        val pixelArea: Long,
    )

    private data class BackLenses(
        val main: Lens,
        val wideZoom: Lens?,
        val wide: Lens?,
    )

    private data class Plan(
        val lens: Lens,
        val zoomFactor: Float,
    )

    private data class Caps(
        val minZoom: Float,
        val maxZoom: Float,
        val hasFlash: Boolean,
    )

    private class FocusRingView(context: Context) : View(context) {
        private val density = resources.displayMetrics.density
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = Color.WHITE
            strokeWidth = 2.5f * density
        }
        private var cx = 0f
        private var cy = 0f
        private var active = false
        private val animator = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 850L
            addUpdateListener { invalidate() }
            addListener(object : android.animation.AnimatorListenerAdapter() {
                override fun onAnimationEnd(animation: android.animation.Animator) {
                    active = false
                    visibility = GONE
                }
            })
        }

        fun showAt(x: Float, y: Float) {
            // cancel() 会同步触发 onAnimationEnd 把 active/visibility 清掉，必须先取消再重新置位
            animator.cancel()
            cx = x
            cy = y
            active = true
            visibility = VISIBLE
            bringToFront()
            animator.start()
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            if (!active) {
                return
            }
            val t = animator.animatedFraction
            val alpha = if (t < 0.55f) 1f else (1f - (t - 0.55f) / 0.45f).coerceIn(0f, 1f)
            val shrink = 1f - (t / 0.18f).coerceIn(0f, 1f)
            val radius = (26f + 12f * shrink) * density
            paint.alpha = (alpha * 255f).toInt()
            canvas.drawCircle(cx, cy, radius, paint)
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val camThread = HandlerThread("ds-native-camera").apply { start() }
    private val camHandler = Handler(camThread.looper)
    private val scaleDetector = ScaleGestureDetector(context, this)
    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = true
            override fun onSingleTapUp(e: MotionEvent): Boolean {
                if (!scaleDetector.isInProgress && !released) {
                    handleTap(e.x, e.y)
                }
                return true
            }
        }
    )

    private val texture = TextureView(context)
    private val placeholder = ImageView(context)
    private val snapshot = ImageView(context)
    private val focusRing = FocusRingView(context)
    private val lastFrameLock = Any()

    @Volatile
    private var released = false
    @Volatile
    private var suppressCancelFlag = false
    @Volatile
    private var started = false
    @Volatile
    private var awaitingFirstFrame = false

    private var permissionReady = false
    private var cameraStartedOnce = false
    private var surfaceTextureRef: SurfaceTexture? = null
    private var cameraManager: CameraManager? = null
    private var front = false
    private var flashOn = false
    private var targetZoom = 1f
    private var backLenses: BackLenses? = null
    private var frontLens: Lens? = null

    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var previewSurface: Surface? = null
    private var previewBuilder: CaptureRequest.Builder? = null
    private var previewSize: Size? = null
    private var activePlan: Plan? = null
    private var opening = false
    private var openToken = 0L
    private var capturing = false
    @Volatile
    private var previewAnnounced = false
    private var captureTimeout: Runnable? = null
    private var openTimeout: Runnable? = null
    private var placeholderHidePending = false
    private var completed = false
    private var sessionEpoch = 0
    private var snapshotShown = false

    private var zoomAnimating = false
    private var zoomAnimFrom = 1f
    private var zoomAnimTo = 1f
    private var zoomAnimStart = 0L
    private var previewRectPx: RectF? = null
    private val zoomAnimRunnable = object : Runnable {
        override fun run() {
            tickZoomAnimationLocked()
        }
    }

    init {
        setBackgroundColor(Color.BLACK)
        clipChildren = true
        texture.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        addView(texture)
        placeholder.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        placeholder.scaleType = ImageView.ScaleType.CENTER_CROP
        placeholder.visibility = GONE
        addView(placeholder)
        snapshot.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        snapshot.scaleType = ImageView.ScaleType.FIT_CENTER
        snapshot.visibility = GONE
        addView(snapshot)
        focusRing.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
        focusRing.visibility = GONE
        addView(focusRing)
        texture.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
                camHandler.post {
                    if (released) {
                        return@post
                    }
                    surfaceTextureRef = surface
                    maybeStartCameraLocked()
                }
            }

            override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}

            override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean {
                camHandler.post {
                    if (surfaceTextureRef === surface) {
                        surfaceTextureRef = null
                        closeCurrentLocked()
                    }
                }
                return true
            }

            override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {
                announcePreviewReady()
                if (placeholder.visibility == VISIBLE) {
                    // 等 TextureView 真正画出一帧实时画面后再撤掉占位图，避免首帧闪一下黑/白
                    schedulePlaceholderHide()
                }
                if (awaitingFirstFrame && !released) {
                    awaitingFirstFrame = false
                    snapshot.animate().cancel()
                    snapshot.animate()
                        .alpha(0f)
                        .setDuration(240L)
                        .withEndAction {
                            snapshot.visibility = GONE
                            snapshot.setImageDrawable(null)
                        }
                        .start()
                }
            }
        }
        scaleDetector.isQuickScaleEnabled = false
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (started) {
            return
        }
        started = true
        main.post {
            loadLastFramePlaceholder()
            requestPermissionAndStart()
        }
    }

    override fun onDetachedFromWindow() {
        saveLastFrameNow()
        super.onDetachedFromWindow()
        released = true
        awaitingFirstFrame = false
        camHandler.post {
            cancelZoomAnimationLocked()
            closeCurrentLocked()
            runCatching { camThread.quitSafely() }
            main.post {
                snapshot.setImageDrawable(null)
                placeholder.setImageDrawable(null)
                if (!suppressCancelFlag) {
                    host.cancelIfPicking()
                }
                host.onDetached(viewId)
            }
        }
    }

    override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
        if (released) {
            return true
        }
        if (ev.actionMasked == MotionEvent.ACTION_DOWN) {
            val rect = currentPreviewRect()
            if (!rect.contains(ev.x, ev.y)) {
                return false
            }
        }
        scaleDetector.onTouchEvent(ev)
        gestureDetector.onTouchEvent(ev)
        return true
    }

    override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
        camHandler.post { cancelZoomAnimationLocked() }
        return true
    }

    override fun onScale(detector: ScaleGestureDetector): Boolean {
        val factor = detector.scaleFactor
        if (factor.isFinite() && factor > 0f && !released) {
            camHandler.post { handlePinchFactorLocked(factor) }
        }
        return true
    }

    override fun onScaleEnd(detector: ScaleGestureDetector) {}

    private fun handleTap(x: Float, y: Float) {
        val rect = currentPreviewRect()
        if (rect.width() <= 0f || rect.height() <= 0f) {
            return
        }
        val nx = ((x - rect.left) / rect.width()).coerceIn(0f, 1f)
        val ny = ((y - rect.top) / rect.height()).coerceIn(0f, 1f)
        runCatching { performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK) }
        focusRing.showAt(x, y)
        camHandler.post { focusAtLocked(nx, ny) }
    }

    private fun currentPreviewRect(): RectF {
        val vw = width.toFloat()
        val vh = height.toFloat()
        if (vw <= 0f || vh <= 0f) {
            return RectF()
        }
        val rect = previewRectPx?.let { RectF(it) } ?: RectF(0f, 0f, vw, vw / 0.75f).also {
            it.offset(0f, (vh - it.height()) / 2f)
        }
        rect.left = rect.left.coerceIn(0f, vw)
        rect.top = rect.top.coerceIn(0f, vh)
        rect.right = rect.right.coerceIn(0f, vw)
        rect.bottom = rect.bottom.coerceIn(0f, vh)
        if (rect.width() < 1f || rect.height() < 1f) {
            return RectF(0f, 0f, vw, vh)
        }
        return rect
    }

    private fun requestPermissionAndStart() {
        if (released) {
            return
        }
        val perm = Manifest.permission.CAMERA
        if (ContextCompat.checkSelfPermission(context, perm) == PackageManager.PERMISSION_GRANTED) {
            permissionReady = true
            camHandler.post { maybeStartCameraLocked() }
            return
        }
        if (PluginHost.activity == null) {
            host.setError(host.tr("需要相机权限", "Camera permission is required"))
            emitError("permission", "activity not ready")
            return
        }
        PluginHost.requestPermissions(arrayOf(perm)) { granted ->
            main.post {
                if (released) {
                    return@post
                }
                if (granted) {
                    permissionReady = true
                    camHandler.post { maybeStartCameraLocked() }
                } else {
                    host.setError(host.tr("需要相机权限", "Camera permission is required"))
                    emitError("permission", "permission denied")
                }
            }
        }
    }

    /* ---------- 插件调用入口（主线程） ---------- */

    private fun lastFrameFile(): File = File(context.filesDir, "camera_last_frame.jpg")

    private fun announcePreviewReady() {
        if (previewAnnounced || released) {
            return
        }
        previewAnnounced = true
        main.post {
            if (!released) {
                emit("previewReady", JSONObject())
            }
        }
    }

    private fun loadLastFramePlaceholder() {
        val file = lastFrameFile()
        if (!file.isFile || file.length() == 0L) {
            return
        }
        val targetW = 720
        val bmp = decodeSampledBitmap(file, targetW) ?: return
        try {
            val targetH = max(1, bmp.height * targetW / bmp.width)
            val blurred = gaussianBlurBitmap(bmp, targetW, targetH)
            placeholder.animate().cancel()
            placeholder.colorFilter = android.graphics.PorterDuffColorFilter(
                Color.argb(64, 0, 0, 0),
                android.graphics.PorterDuff.Mode.SRC_OVER
            )
            placeholder.setImageBitmap(blurred)
            placeholder.alpha = 1f
            placeholder.visibility = VISIBLE
            announcePreviewReady()
        } catch (_: Throwable) {
        } finally {
            runCatching { bmp.recycle() }
        }
    }

    /** 先按目标宽度降采样解码，避免为了 720px 占位图解码整张千万像素照片。 */
    private fun decodeSampledBitmap(file: File, targetW: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
            return null
        }
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= targetW && sample < 64) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        return runCatching { BitmapFactory.decodeFile(file.absolutePath, opts) }.getOrNull()
    }

    /** 三遍盒式模糊近似高斯模糊，幅度平滑而非马赛克块。 */
    private fun gaussianBlurBitmap(src: Bitmap, outW: Int, outH: Int): Bitmap {
        val workW = 160
        val workH = max(1, (src.height * workW / src.width).coerceAtLeast(1))
        val small = Bitmap.createScaledBitmap(src, workW, workH, true)
        val pixels = IntArray(workW * workH)
        small.getPixels(pixels, 0, workW, 0, 0, workW, workH)
        small.recycle()
        val radius = 10
        val temp = IntArray(pixels.size)
        repeat(3) {
            boxBlurHorizontal(pixels, temp, workW, workH, radius)
            boxBlurVertical(temp, pixels, workW, workH, radius)
        }
        val blurredSmall = Bitmap.createBitmap(pixels, workW, workH, Bitmap.Config.ARGB_8888)
        val out = Bitmap.createScaledBitmap(blurredSmall, outW, outH, true)
        blurredSmall.recycle()
        return out
    }

    private fun boxBlurHorizontal(src: IntArray, dst: IntArray, w: Int, h: Int, r: Int) {
        val div = r * 2 + 1
        for (y in 0 until h) {
            val row = y * w
            var a = 0; var rr = 0; var g = 0; var b = 0
            for (i in -r..r) {
                val c = src[row + i.coerceIn(0, w - 1)]
                a += (c ushr 24) and 0xff; rr += (c ushr 16) and 0xff; g += (c ushr 8) and 0xff; b += c and 0xff
            }
            for (x in 0 until w) {
                dst[row + x] = ((a / div) shl 24) or ((rr / div) shl 16) or ((g / div) shl 8) or (b / div)
                val out = src[row + (x - r).coerceIn(0, w - 1)]
                val inn = src[row + (x + r + 1).coerceIn(0, w - 1)]
                a += ((inn ushr 24) and 0xff) - ((out ushr 24) and 0xff)
                rr += ((inn ushr 16) and 0xff) - ((out ushr 16) and 0xff)
                g += ((inn ushr 8) and 0xff) - ((out ushr 8) and 0xff)
                b += (inn and 0xff) - (out and 0xff)
            }
        }
    }

    private fun boxBlurVertical(src: IntArray, dst: IntArray, w: Int, h: Int, r: Int) {
        val div = r * 2 + 1
        for (x in 0 until w) {
            var a = 0; var rr = 0; var g = 0; var b = 0
            for (i in -r..r) {
                val c = src[i.coerceIn(0, h - 1) * w + x]
                a += (c ushr 24) and 0xff; rr += (c ushr 16) and 0xff; g += (c ushr 8) and 0xff; b += c and 0xff
            }
            for (y in 0 until h) {
                dst[y * w + x] = ((a / div) shl 24) or ((rr / div) shl 16) or ((g / div) shl 8) or (b / div)
                val out = src[(y - r).coerceIn(0, h - 1) * w + x]
                val inn = src[(y + r + 1).coerceIn(0, h - 1) * w + x]
                a += ((inn ushr 24) and 0xff) - ((out ushr 24) and 0xff)
                rr += ((inn ushr 16) and 0xff) - ((out ushr 16) and 0xff)
                g += ((inn ushr 8) and 0xff) - ((out ushr 8) and 0xff)
                b += (inn and 0xff) - (out and 0xff)
            }
        }
    }

    fun saveLastFrameNow() {
        val bmp = try {
            texture.bitmap
        } catch (_: Throwable) {
            null
        } ?: return
        val appContext = context.applicationContext
        Thread {
            synchronized(lastFrameLock) {
                try {
                    val targetW = 720
                    val targetH = max(1, bmp.height * targetW / bmp.width)
                    val scaled = Bitmap.createScaledBitmap(bmp, targetW, targetH, true)
                    val dest = File(appContext.filesDir, "camera_last_frame.jpg")
                    val tmp = File(appContext.filesDir, "camera_last_frame.tmp")
                    FileOutputStream(tmp).use { out ->
                        scaled.compress(Bitmap.CompressFormat.JPEG, 85, out)
                    }
                    runCatching { scaled.recycle() }
                    if (tmp.isFile && tmp.length() > 0) {
                        if (dest.exists()) {
                            dest.delete()
                        }
                        tmp.renameTo(dest)
                    }
                } catch (_: Throwable) {
                } finally {
                    runCatching { bmp.recycle() }
                }
            }
        }.start()
    }

    fun setPreviewRect(x: Float, y: Float, w: Float, h: Float) {
        if (!x.isFinite() || !y.isFinite() || !w.isFinite() || !h.isFinite() || w <= 0f || h <= 0f) {
            return
        }
        val density = resources.displayMetrics.density
        previewRectPx = RectF(x * density, y * density, (x + w) * density, (y + h) * density)
        requestLayout()
    }

    fun setZoomTarget(z: Float, animate: Boolean) {
        if (!z.isFinite()) {
            return
        }
        camHandler.post {
            if (released) {
                return@post
            }
            val caps = capabilitiesLocked(front)
            val clamped = if (caps != null) z.coerceIn(caps.minZoom, caps.maxZoom) else z.coerceAtLeast(0.6f)
            if (animate) {
                startZoomAnimationLocked(clamped)
            } else {
                cancelZoomAnimationLocked()
                applyZoomTargetLocked(clamped)
            }
        }
    }

    fun setFlash(on: Boolean) {
        camHandler.post {
            if (released) {
                return@post
            }
            flashOn = on
            applyFlashLocked()
        }
    }

    private fun applyFlashToBuilder(builder: CaptureRequest.Builder, lens: Lens) {
        val on = flashOn && lens.hasFlash
        builder.set(CaptureRequest.FLASH_MODE, if (on) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF)
    }

    private fun applyFlashLocked() {
        if (opening) {
            return
        }
        val sess = session ?: return
        val builder = previewBuilder ?: return
        val lens = activePlan?.lens ?: return
        applyFlashToBuilder(builder, lens)
        runCatching { sess.setRepeatingRequest(builder.build(), null, camHandler) }
    }

    fun setFront(wantFront: Boolean) {
        camHandler.post {
            if (released || front == wantFront) {
                return@post
            }
            front = wantFront
            cancelZoomAnimationLocked()
            targetZoom = 1f
            val desired = planLocked(front, 1f) ?: return@post
            if (session != null || opening) {
                openPlanLocked(desired, transition = true)
            } else {
                activePlan = desired
            }
        }
    }

    fun capture() {
        camHandler.post {
            if (released) {
                return@post
            }
            val dev = device
            val sess = session
            val imgReader = reader
            val plan = activePlan
            if (dev == null || sess == null || imgReader == null || plan == null || opening) {
                emitError("capture", host.tr("相机尚未就绪", "Camera is not ready"))
                return@post
            }
            if (capturing || completed) {
                return@post
            }
            capturing = true
            try {
                val lens = plan.lens
                val req = dev.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE)
                req.addTarget(imgReader.surface)
                req.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                applyFocusAndAwb(req, lens)
                val useFlash = flashOn && lens.hasFlash
                // 闪光灯开启时预览常亮手电筒，拍照请求保持 TORCH，确保照片实际被 LED 照亮
                req.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                req.set(
                    CaptureRequest.FLASH_MODE,
                    if (useFlash) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
                )
                applyZoomToRequest(req, lens, plan.zoomFactor)
                val epoch = sessionEpoch
                sess.capture(req.build(), object : CameraCaptureSession.CaptureCallback() {
                    override fun onCaptureFailed(
                        s: CameraCaptureSession,
                        request: CaptureRequest,
                        failure: android.hardware.camera2.CaptureFailure
                    ) {
                        if (epoch == sessionEpoch && capturing) {
                            capturing = false
                            cancelCaptureTimeout()
                            emitError("capture", host.tr("拍照失败", "Failed to take photo"))
                        }
                    }
                }, camHandler)
                scheduleCaptureTimeout()
            } catch (t: Throwable) {
                capturing = false
                emitError("capture", t.message ?: host.tr("拍照失败", "Failed to take photo"))
            }
        }
    }

    fun suppressCancel() {
        suppressCancelFlag = true
    }

    /* ---------- 相机核心（camHandler 线程） ---------- */

    private fun maybeStartCameraLocked() {
        if (released || cameraStartedOnce || !permissionReady || surfaceTextureRef == null) {
            return
        }
        cameraStartedOnce = true
        val mgr = context.getSystemService(Context.CAMERA_SERVICE) as? CameraManager
        if (mgr == null) {
            emitError("unsupported", "no camera service")
            return
        }
        cameraManager = mgr
        try {
            enumerateLocked(mgr)
            var desired = planLocked(front, targetZoom)
            if (desired == null && !front && frontLens != null) {
                // 只有前置摄像头的设备直接使用前摄启动
                front = true
                desired = planLocked(true, targetZoom)
            }
            if (desired == null) {
                emitError("unsupported", "no camera")
                return
            }
            openPlanLocked(desired, transition = false)
        } catch (t: Throwable) {
            emitError("open", t.message ?: host.tr("无法打开相机", "Cannot open camera"))
        }
    }

    private fun canSwitchLocked(): Boolean {
        return if (front) backLenses != null else frontLens != null
    }

    private fun enumerateLocked(mgr: CameraManager) {
        val lenses = mutableListOf<Lens>()
        for (id in mgr.cameraIdList) {
            try {
                val chars = mgr.getCameraCharacteristics(id)
                val facing = chars.get(CameraCharacteristics.LENS_FACING) ?: continue
                val focal = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.minOrNull() ?: 0f
                val zoomRange: ClosedFloatingPointRange<Float>? = if (Build.VERSION.SDK_INT >= 30) {
                    val r = chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
                    if (r != null && r.lower > 0f && r.upper >= r.lower) r.lower..r.upper else null
                } else null
                val maxDigital = (chars.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM) ?: 1f)
                    .coerceAtLeast(1f)
                val capabilitySet = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)?.toSet() ?: emptySet()
                val logical = capabilitySet.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA)
                val hasFlash = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
                val sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                val pixelArea = chars.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE)?.let {
                    it.width.toLong() * it.height.toLong()
                } ?: 0L
                lenses += Lens(
                    id = id,
                    chars = chars,
                    facing = facing,
                    focal = focal,
                    zoomRange = zoomRange,
                    maxDigital = maxDigital,
                    logical = logical,
                    hasFlash = hasFlash,
                    sensorOrientation = sensorOrientation,
                    pixelArea = pixelArea,
                )
            } catch (_: Throwable) {
            }
        }
        val backs = lenses.filter { it.facing == CameraCharacteristics.LENS_FACING_BACK }
        val fronts = lenses.filter { it.facing == CameraCharacteristics.LENS_FACING_FRONT }
        frontLens = fronts.maxByOrNull { it.pixelArea } ?: fronts.firstOrNull()
        val defaultBack = backs.firstOrNull { it.id == "0" }
            ?: backs.maxByOrNull { it.pixelArea }
            ?: backs.firstOrNull()
        if (defaultBack == null) {
            backLenses = null
            return
        }
        // 仅把逻辑多摄作为 0.6x~主摄一体的 zoomRatio 方案；独立超广角不能拿来当主摄用
        val wideZoom = backs
            .filter {
                it.logical && it.zoomRange != null &&
                    it.zoomRange.start <= 0.75f && it.zoomRange.endInclusive >= 1f
            }
            .sortedByDescending { it.id == defaultBack.id }
            .firstOrNull()
        val wideCandidate = backs
            .filter {
                it.id != defaultBack.id && it.id != wideZoom?.id && it.focal > 0f &&
                    defaultBack.focal > 0f && it.focal < defaultBack.focal * 0.85f
            }
            .minByOrNull { it.focal }
        backLenses = BackLenses(main = defaultBack, wideZoom = wideZoom, wide = wideCandidate)
    }

    private fun maxZoomOf(lens: Lens): Float {
        val r = lens.zoomRange
        val z = if (r != null && r.endInclusive > 0f) r.endInclusive else lens.maxDigital
        return z.coerceAtLeast(1f)
    }

    private fun capabilitiesLocked(wantFront: Boolean): Caps? {
        if (wantFront) {
            val lens = frontLens ?: return null
            return Caps(1f, min(maxZoomOf(lens), 10f), lens.hasFlash)
        }
        val b = backLenses ?: return null
        val hasWide = b.wideZoom != null || b.wide != null
        val minZoom = if (hasWide) 0.6f else 1f
        val maxMain = maxZoomOf(b.main)
        val maxWideZoom = b.wideZoom?.let { maxZoomOf(it) } ?: 0f
        val maxZoom = min(max(maxMain, maxWideZoom), 10f).coerceAtLeast(1f)
        val activeFlash = b.main.hasFlash || b.wide?.hasFlash == true || b.wideZoom?.hasFlash == true
        return Caps(minZoom, maxZoom, activeFlash)
    }

    private fun planLocked(wantFront: Boolean, target: Float): Plan? {
        if (wantFront) {
            val lens = frontLens ?: return null
            val maxZ = maxZoomOf(lens)
            return Plan(lens, target.coerceIn(1f, maxZ))
        }
        val b = backLenses ?: return null
        val wz = b.wideZoom
        if (wz != null) {
            val r = wz.zoomRange ?: return Plan(wz, target.coerceIn(1f, wz.maxDigital))
            val z = target.coerceIn(r.start, min(r.endInclusive, 10f))
            return Plan(wz, z)
        }
        val wide = b.wide
        if (wide != null && target < 0.999f) {
            val maxZ = maxZoomOf(wide).coerceAtLeast(1f)
            val z = (target / 0.6f).coerceIn(1f, maxZ)
            return Plan(wide, z)
        }
        val maxZ = maxZoomOf(b.main)
        return Plan(b.main, target.coerceIn(1f, maxZ))
    }

    private fun beginLensTransitionLocked(): Boolean {
        var shown = false
        val latch = CountDownLatch(1)
        main.post {
            try {
                val bmp = runCatching { texture.bitmap }.getOrNull()
                if (bmp != null) {
                    snapshot.animate().cancel()
                    snapshot.setImageBitmap(bmp)
                    snapshot.alpha = 1f
                    snapshot.visibility = VISIBLE
                    shown = true
                }
            } finally {
                latch.countDown()
            }
        }
        runCatching { latch.await(260, TimeUnit.MILLISECONDS) }
        return shown
    }

    private fun openPlanLocked(plan: Plan, transition: Boolean) {
        val changingLens = transition && (device != null || session != null) && activePlan?.lens?.id != plan.lens.id
        if (changingLens) {
            snapshotShown = beginLensTransitionLocked() || snapshotShown
        }
        closeCurrentLocked()
        activePlan = plan
        val st = surfaceTextureRef
        val mgr = cameraManager
        if (st == null || mgr == null || released) {
            return
        }
        opening = true
        val token = openToken
        val lens = plan.lens
        val epoch = ++sessionEpoch
        try {
            val map = lens.chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                ?: throw IllegalStateException("no stream configuration")
            val jpgSize = chooseJpegSize(map)
            val pvSize = choosePreviewSize(map, aspectOf(jpgSize))
            previewSize = pvSize
            main.post { requestLayout() }
            val imgReader = ImageReader.newInstance(jpgSize.width, jpgSize.height, ImageFormat.YUV_420_888, 2)
            imgReader.setOnImageAvailableListener({ r -> onImageAvailableLocked(r, epoch) }, camHandler)
            reader = imgReader
            st.setDefaultBufferSize(pvSize.width, pvSize.height)
            val surf = Surface(st)
            previewSurface = surf
            mgr.openCamera(lens.id, object : CameraDevice.StateCallback() {
                override fun onOpened(cam: CameraDevice) {
                    if (released || token != openToken || epoch != sessionEpoch) {
                        runCatching { cam.close() }
                        return
                    }
                    device = cam
                    try {
                        val builder = cam.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                        builder.addTarget(surf)
                        builder.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
                        applyFocusAndAwb(builder, lens)
                        builder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                        applyFlashToBuilder(builder, lens)
                        applyZoomToRequest(builder, lens, plan.zoomFactor)
                        previewBuilder = builder
                        val surfaces = listOf(surf, imgReader.surface)
                        @Suppress("DEPRECATION")
                        cam.createCaptureSession(surfaces, object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s: CameraCaptureSession) {
                                if (released || token != openToken || epoch != sessionEpoch) {
                                    runCatching { s.close() }
                                    return
                                }
                                session = s
                                opening = false
                                cancelOpenTimeoutLocked()
                                val desired = planLocked(front, targetZoom)
                                if (desired != null && desired.lens.id != lens.id) {
                                    openPlanLocked(desired, transition = true)
                                    return
                                }
                                if (desired != null) {
                                    activePlan = desired
                                }
                                try {
                                    applyPreviewZoomLocked()
                                } catch (t: Throwable) {
                                    emitError("preview", t.message ?: "preview failed")
                                    return
                                }
                                main.post { requestLayout() }
                                if (snapshotShown) {
                                    snapshotShown = false
                                    awaitingFirstFrame = true
                                }
                                emitCapabilities()
                            }

                            override fun onConfigureFailed(s: CameraCaptureSession) {
                                if (token == openToken && epoch == sessionEpoch) {
                                    handleOpenFailureLocked(lens, "session")
                                }
                            }
                        }, camHandler)
                    } catch (t: Throwable) {
                        runCatching { cam.close() }
                        if (device === cam) {
                            device = null
                        }
                        handleOpenFailureLocked(lens, t.message ?: "open")
                    }
                }

                override fun onDisconnected(cam: CameraDevice) {
                    runCatching { cam.close() }
                    if (device === cam) {
                        device = null
                        session = null
                        opening = false
                    }
                    if (token == openToken && epoch == sessionEpoch) {
                        handleOpenFailureLocked(lens, "camera disconnected")
                    }
                }

                override fun onError(cam: CameraDevice, error: Int) {
                    runCatching { cam.close() }
                    if (device === cam) {
                        device = null
                        session = null
                    }
                    if (token == openToken && epoch == sessionEpoch) {
                        handleOpenFailureLocked(lens, "camera error $error")
                    }
                }
            }, camHandler)
            scheduleOpenTimeoutLocked(lens, token, epoch)
        } catch (t: Throwable) {
            handleOpenFailureLocked(lens, t.message ?: "open")
        }
    }

    private fun scheduleOpenTimeoutLocked(lens: Lens, token: Long, epoch: Int) {
        cancelOpenTimeoutLocked()
        val r = Runnable {
            if (released || !opening || token != openToken || epoch != sessionEpoch) {
                return@Runnable
            }
            // 冷启动偶发 HAL 打开卡死：超时后走原有失败回退流程，避免相机界面一直不可用
            handleOpenFailureLocked(lens, host.tr("打开相机超时", "Camera open timed out"))
        }
        openTimeout = r
        camHandler.postDelayed(r, 5000L)
    }

    private fun cancelOpenTimeoutLocked() {
        openTimeout?.let { camHandler.removeCallbacks(it) }
        openTimeout = null
    }

    private fun handleOpenFailureLocked(lens: Lens, message: String) {
        opening = false
        cancelOpenTimeoutLocked()
        val b = backLenses
        if (!front && b != null && lens.id != b.main.id && (b.wide?.id == lens.id || b.wideZoom?.id == lens.id)) {
            // 广角不可直接打开时退回主摄，避免整条原生链路失败
            backLenses = b.copy(
                wideZoom = if (b.wideZoom?.id == lens.id) null else b.wideZoom,
                wide = if (b.wide?.id == lens.id) null else b.wide,
            )
            val caps = capabilitiesLocked(false)
            if (caps != null) {
                targetZoom = targetZoom.coerceIn(caps.minZoom, caps.maxZoom)
            } else {
                targetZoom = max(targetZoom, 1f)
            }
            val fallback = planLocked(false, targetZoom)
            if (fallback != null) {
                openPlanLocked(fallback, transition = true)
                return
            }
        }
        emitError("open", message)
    }

    private fun closeCurrentLocked() {
        openToken += 1
        sessionEpoch += 1
        opening = false
        capturing = false
        cancelCaptureTimeout()
        cancelOpenTimeoutLocked()
        runCatching { session?.close() }
        session = null
        runCatching { device?.close() }
        device = null
        runCatching { reader?.close() }
        reader = null
        runCatching { previewSurface?.release() }
        previewSurface = null
        previewBuilder = null
    }

    private fun applyFocusAndAwb(builder: CaptureRequest.Builder, lens: Lens) {
        val afModes = lens.chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
        if (afModes != null && afModes.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)) {
            builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
        } else {
            builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF)
        }
        val awbModes = lens.chars.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES)
        if (awbModes != null && awbModes.contains(CaptureRequest.CONTROL_AWB_MODE_AUTO)) {
            builder.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_AUTO)
        }
    }

    private fun focusAtLocked(nx: Float, ny: Float) {
        val dev = device ?: return
        val sess = session ?: return
        val plan = activePlan ?: return
        val previewTarget = previewSurface ?: return
        val builder = previewBuilder ?: return
        if (opening) {
            return
        }
        val lens = plan.lens
        val afModes = lens.chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: return
        val canAuto = afModes.contains(CaptureRequest.CONTROL_AF_MODE_AUTO)
        val canContinuous = afModes.contains(CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
        if (!canAuto && !canContinuous) {
            return
        }
        val active = lens.chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE) ?: return
        val w = active.width().toFloat()
        val h = active.height().toFloat()
        val sx: Float
        val sy: Float
        when (lens.sensorOrientation) {
            90 -> {
                sx = ny * w
                sy = (1f - nx) * h
            }
            180 -> {
                sx = (1f - nx) * w
                sy = (1f - ny) * h
            }
            270 -> {
                sx = (1f - ny) * w
                sy = nx * h
            }
            else -> {
                sx = nx * w
                sy = ny * h
            }
        }
        val half = min(w, h) * 0.08f
        val left = (sx - half).coerceIn(active.left.toFloat(), max(active.left.toFloat(), active.right - half * 2f))
        val top = (sy - half).coerceIn(active.top.toFloat(), max(active.top.toFloat(), active.bottom - half * 2f))
        val right = min(active.right.toFloat(), left + half * 2f)
        val bottom = min(active.bottom.toFloat(), top + half * 2f)
        if (right <= left || bottom <= top) {
            return
        }
        val region = MeteringRectangle(
            left.toInt(), top.toInt(), (right - left).toInt(), (bottom - top).toInt(),
            MeteringRectangle.METERING_WEIGHT_MAX - 1
        )
        val regions = arrayOf(region)
        try {
            // 对焦区域同时作为测光区域，点击哪里就按哪里调整曝光
            builder.set(CaptureRequest.CONTROL_AF_REGIONS, regions)
            builder.set(CaptureRequest.CONTROL_AE_REGIONS, regions)
            val aeModes = lens.chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_MODES)
            if (aeModes == null || aeModes.isEmpty() || aeModes.contains(CaptureRequest.CONTROL_AE_MODE_ON)) {
                builder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            }
            if (canContinuous) {
                // 连续对焦只更新对焦/测光区域，不切换 AF 模式，避免对焦瞬间画面闪烁
                builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                runCatching { sess.setRepeatingRequest(builder.build(), null, camHandler) }
                return
            }
            // 仅支持单次 AF 的设备：触发一次对焦后恢复
            val trigger = dev.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
            trigger.addTarget(previewTarget)
            trigger.set(CaptureRequest.CONTROL_MODE, CaptureRequest.CONTROL_MODE_AUTO)
            trigger.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
            trigger.set(CaptureRequest.CONTROL_AF_REGIONS, regions)
            trigger.set(CaptureRequest.CONTROL_AE_REGIONS, regions)
            trigger.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START)
            trigger.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            val awbModes = lens.chars.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES)
            if (awbModes != null && awbModes.contains(CaptureRequest.CONTROL_AWB_MODE_AUTO)) {
                trigger.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_AUTO)
            }
            applyZoomToRequest(trigger, lens, plan.zoomFactor)
            sess.capture(trigger.build(), null, camHandler)
            camHandler.postDelayed({
                if (released || session !== sess) {
                    return@postDelayed
                }
                val b = previewBuilder ?: return@postDelayed
                b.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                runCatching { sess.setRepeatingRequest(b.build(), null, camHandler) }
            }, 550L)
        } catch (_: Throwable) {
        }
    }

    private fun applyZoomToRequest(builder: CaptureRequest.Builder, lens: Lens, zoomFactor: Float) {
        val r = lens.zoomRange
        if (Build.VERSION.SDK_INT >= 30 && r != null) {
            val z = zoomFactor.coerceIn(r.start, r.endInclusive)
            builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, z)
            return
        }
        val maxDigital = lens.maxDigital.coerceAtLeast(1f)
        val z = zoomFactor.coerceIn(1f, maxDigital)
        val active = lens.chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE) ?: return
        // 1x 也要显式写回完整区域，否则从 2x 缩回 1x 时旧裁切区域会残留
        if (z <= 1.001f) {
            builder.set(CaptureRequest.SCALER_CROP_REGION, active)
            return
        }
        val cropW = (active.width() / z).roundToInt().coerceAtLeast(1)
        val cropH = (active.height() / z).roundToInt().coerceAtLeast(1)
        val cx = active.exactCenterX().roundToInt()
        val cy = active.exactCenterY().roundToInt()
        val left = (cx - cropW / 2).coerceIn(active.left, (active.right - cropW).coerceAtLeast(active.left))
        val top = (cy - cropH / 2).coerceIn(active.top, (active.bottom - cropH).coerceAtLeast(active.top))
        builder.set(CaptureRequest.SCALER_CROP_REGION, Rect(left, top, left + cropW, top + cropH))
    }

    private fun applyPreviewZoomLocked() {
        val sess = session ?: return
        val builder = previewBuilder ?: return
        val plan = activePlan ?: return
        applyZoomToRequest(builder, plan.lens, plan.zoomFactor)
        sess.setRepeatingRequest(builder.build(), null, camHandler)
    }

    private fun handlePinchFactorLocked(factor: Float) {
        if (released) {
            return
        }
        cancelZoomAnimationLocked()
        val caps = capabilitiesLocked(front) ?: return
        val next = (targetZoom * factor).coerceIn(caps.minZoom, caps.maxZoom)
        applyZoomTargetLocked(next, gesture = true)
    }

    private fun applyZoomTargetLocked(z: Float, gesture: Boolean = false) {
        val caps = capabilitiesLocked(front)
        val clamped = if (caps != null) z.coerceIn(caps.minZoom, caps.maxZoom) else z
        targetZoom = clamped
        emitZoom(gesture)
        if (session == null || opening) {
            return
        }
        val desired = planLocked(front, clamped) ?: return
        val active = activePlan
        if (active == null || desired.lens.id != active.lens.id) {
            openPlanLocked(desired, transition = true)
        } else {
            activePlan = desired
            runCatching { applyPreviewZoomLocked() }
        }
    }

    private fun startZoomAnimationLocked(end: Float) {
        cancelZoomAnimationLocked()
        zoomAnimFrom = targetZoom
        zoomAnimTo = end
        zoomAnimStart = SystemClock.uptimeMillis()
        zoomAnimating = true
        camHandler.post(zoomAnimRunnable)
    }

    private fun tickZoomAnimationLocked() {
        if (!zoomAnimating || released) {
            return
        }
        val now = SystemClock.uptimeMillis()
        val t = ((now - zoomAnimStart).toFloat() / 300f).coerceIn(0f, 1f)
        val eased = 1f - (1f - t) * (1f - t) * (1f - t)
        val z = zoomAnimFrom + (zoomAnimTo - zoomAnimFrom) * eased
        applyZoomTargetLocked(z)
        if (t >= 1f) {
            zoomAnimating = false
            applyZoomTargetLocked(zoomAnimTo)
        } else {
            camHandler.postDelayed(zoomAnimRunnable, 16L)
        }
    }

    private fun cancelZoomAnimationLocked() {
        if (zoomAnimating) {
            zoomAnimating = false
            camHandler.removeCallbacks(zoomAnimRunnable)
        }
    }

    private fun emitZoom(gesture: Boolean = false) {
        val caps = capabilitiesLocked(front)
        emit(
            "zoom",
            JSONObject()
                .put("zoom", targetZoom.toDouble())
                .put("hasFlash", caps?.hasFlash ?: false)
                .put("gesture", gesture)
        )
    }

    private fun scheduleCaptureTimeout() {
        cancelCaptureTimeout()
        val timeout = Runnable {
            if (capturing) {
                capturing = false
                emitError("capture", host.tr("拍照超时", "Capture timed out"))
            }
        }
        captureTimeout = timeout
        camHandler.postDelayed(timeout, 6000)
    }

    private fun cancelCaptureTimeout() {
        captureTimeout?.let { camHandler.removeCallbacks(it) }
        captureTimeout = null
    }

    private fun onImageAvailableLocked(r: ImageReader, epoch: Int) {
        val image = try {
            r.acquireLatestImage()
        } catch (_: Throwable) {
            null
        } ?: return
        try {
            if (epoch != sessionEpoch) {
                return
            }
            val w = image.width
            val h = image.height
            val nv21 = yuv420ToNv21(image, w, h)
            val yuv = YuvImage(nv21, ImageFormat.NV21, w, h, null)
            val ts = System.currentTimeMillis()
            val file = File(host.sharedDir(), "camera-$ts.jpg")
            // 直接流式写入文件，避免再复制出整张 JPEG 的 ByteArrayOutputStream 和数组
            val compressed = try {
                FileOutputStream(file).use { yuv.compressToJpeg(Rect(0, 0, w, h), 92, it) }
            } catch (_: Throwable) {
                false
            }
            if (!compressed || file.length() == 0L) {
                runCatching { file.delete() }
                capturing = false
                cancelCaptureTimeout()
                emitError("save", host.tr("拍照失败", "Failed to take photo"))
                return
            }
            val orientation = activePlan?.lens?.let { jpegOrientation(it) } ?: 0
            if (orientation != 0) {
                runCatching {
                    val exif = android.media.ExifInterface(file.absolutePath)
                    val value = when (orientation) {
                        90 -> android.media.ExifInterface.ORIENTATION_ROTATE_90
                        180 -> android.media.ExifInterface.ORIENTATION_ROTATE_180
                        270 -> android.media.ExifInterface.ORIENTATION_ROTATE_270
                        else -> android.media.ExifInterface.ORIENTATION_NORMAL
                    }
                    exif.setAttribute(android.media.ExifInterface.TAG_ORIENTATION, value.toString())
                    exif.saveAttributes()
                }
            }
            capturing = false
            cancelCaptureTimeout()
            val info = JSONObject()
                .put("name", "photo_$ts.jpg")
                .put("mime", "image/jpeg")
                .put("size", file.length())
                .put("url", "https://bridge.localhost/native-shared/" + file.name)
            main.post {
                if (released || completed) {
                    return@post
                }
                completed = true
                host.setReady(info)
                emit("captured", JSONObject().put("name", "photo_$ts.jpg").put("size", file.length()))
            }
        } catch (t: Throwable) {
            capturing = false
            cancelCaptureTimeout()
            emitError("save", t.message ?: host.tr("保存照片失败", "Failed to save photo"))
        } finally {
            runCatching { image.close() }
        }
    }

    private fun yuv420ToNv21(image: android.media.Image, width: Int, height: Int): ByteArray {
        val yPlane = image.planes[0]
        val uPlane = image.planes[1]
        val vPlane = image.planes[2]
        val yBuf = yPlane.buffer
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer
        val out = ByteArray(width * height * 3 / 2)
        var pos = 0
        val yRowStride = yPlane.rowStride
        val yPixelStride = yPlane.pixelStride
        if (yPixelStride == 1 && yRowStride == width) {
            yBuf.get(out, 0, width * height)
            pos = width * height
        } else {
            for (row in 0 until height) {
                val base = row * yRowStride
                for (col in 0 until width) {
                    out[pos++] = yBuf.get(base + col * yPixelStride)
                }
            }
        }
        val uvWidth = width / 2
        val uvHeight = height / 2
        val uRowStride = uPlane.rowStride
        val uPixelStride = uPlane.pixelStride
        val vRowStride = vPlane.rowStride
        val vPixelStride = vPlane.pixelStride
        for (row in 0 until uvHeight) {
            val uBase = row * uRowStride
            val vBase = row * vRowStride
            for (col in 0 until uvWidth) {
                out[pos++] = vBuf.get(vBase + col * vPixelStride)
                out[pos++] = uBuf.get(uBase + col * uPixelStride)
            }
        }
        return out
    }

    private fun aspectOf(size: Size): Float =
        min(size.width, size.height).toFloat() / max(size.width, size.height).coerceAtLeast(1).toFloat()

    private fun choosePreviewSize(map: StreamConfigurationMap, targetAspect: Float): Size {
        val sizes = try {
            map.getOutputSizes(SurfaceTexture::class.java)?.toList()
        } catch (_: Throwable) {
            null
        } ?: emptyList()
        if (sizes.isEmpty()) {
            return Size(1280, 720)
        }
        val candidates = sizes.filter {
            val long = max(it.width, it.height)
            val short = min(it.width, it.height)
            long <= 2048 && short >= 480
        }
        val pool = if (candidates.isNotEmpty()) candidates else sizes.toList()
        // 优先与拍照输出同比例（通常 4:3），避免多流会话因比例不同被裁切
        return pool.minByOrNull { sz ->
            val long = max(sz.width, sz.height).toFloat()
            val short = min(sz.width, sz.height).toFloat()
            val ratio = short / long
            val ratioDiff = abs(ratio - targetAspect)
            ratioDiff * 1000f + abs(long - 1440f) * 0.02f
        } ?: Size(1280, 720)
    }

    private fun chooseJpegSize(map: StreamConfigurationMap): Size {
        val sizes = try {
            map.getOutputSizes(ImageFormat.YUV_420_888)?.toList()
                ?: map.getOutputSizes(ImageFormat.JPEG)?.toList()
        } catch (_: Throwable) {
            null
        } ?: emptyList()
        if (sizes.isEmpty()) {
            return Size(2048, 1536)
        }
        val targetPixels = 3_150_000.0
        val usable = sizes.filter { it.width >= 1024 && it.height >= 720 }.ifEmpty { sizes.toList() }
        val fourThree = usable.filter { sz ->
            val long = max(sz.width, sz.height).toFloat()
            val short = min(sz.width, sz.height).toFloat()
            short > 0f && abs(long / short - 4f / 3f) < 0.03f
        }
        val pool = fourThree.ifEmpty { usable }
        return pool.minByOrNull { sz ->
            val pixels = sz.width.toDouble() * sz.height.toDouble()
            val long = max(sz.width, sz.height).toDouble()
            abs(pixels - targetPixels) / targetPixels * 2.0 + abs(long - 2048.0) / 2048.0 * 0.3
        } ?: Size(2048, 1536)
    }

    private fun jpegOrientation(lens: Lens): Int {
        val rotation = try {
            @Suppress("DEPRECATION")
            (context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.defaultDisplay?.rotation
                ?: Surface.ROTATION_0
        } catch (_: Throwable) {
            Surface.ROTATION_0
        }
        val degrees = when (rotation) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
        val sensor = lens.sensorOrientation
        return if (lens.facing == CameraCharacteristics.LENS_FACING_FRONT) {
            (sensor - degrees + 360) % 360
        } else {
            (sensor + degrees) % 360
        }
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        val rect = currentPreviewRect()
        if (rect.width() <= 0f || rect.height() <= 0f) {
            return
        }
        val rw = rect.width()
        val rh = rect.height()
        val pv = previewSize
        val tx: Int
        val ty: Int
        val tw: Int
        val th: Int
        if (pv == null) {
            tx = rect.left.roundToInt()
            ty = rect.top.roundToInt()
            tw = rw.roundToInt().coerceAtLeast(1)
            th = rh.roundToInt().coerceAtLeast(1)
        } else {
            // 预览始终填满预览框；比例不一致时从中心裁切，不拉伸也不顶动布局
            val aspect = previewDisplayAspect()
            var fitW = rw
            var fitH = rw / aspect
            if (fitH < rh) {
                fitH = rh
                fitW = rh * aspect
            }
            tw = fitW.roundToInt().coerceAtLeast(1)
            th = fitH.roundToInt().coerceAtLeast(1)
            tx = (rect.left + (rw - tw) / 2f).roundToInt()
            ty = (rect.top + (rh - th) / 2f).roundToInt()
        }
        texture.measure(
            MeasureSpec.makeMeasureSpec(tw, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(th, MeasureSpec.EXACTLY)
        )
        texture.layout(tx, ty, tx + tw, ty + th)
        snapshot.measure(
            MeasureSpec.makeMeasureSpec(tw, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(th, MeasureSpec.EXACTLY)
        )
        snapshot.layout(tx, ty, tx + tw, ty + th)
        placeholder.measure(
            MeasureSpec.makeMeasureSpec(tw, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(th, MeasureSpec.EXACTLY)
        )
        placeholder.layout(tx, ty, tx + tw, ty + th)
        configureTransform()
    }

    private fun currentDisplayRotation(): Int {
        return try {
            @Suppress("DEPRECATION")
            (context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager)?.defaultDisplay?.rotation
                ?: Surface.ROTATION_0
        } catch (_: Throwable) {
            Surface.ROTATION_0
        }
    }

    /** 预览内容在当前屏幕方向下的宽高比；不依赖首帧矩阵回调，避免首帧再改布局导致闪烁。 */
    private fun previewDisplayAspect(): Float {
        val pv = previewSize ?: return 0.75f
        val short = min(pv.width, pv.height).toFloat()
        val long = max(pv.width, pv.height).toFloat()
        if (short <= 0f || long <= 0f) {
            return 0.75f
        }
        val rot = currentDisplayRotation()
        val landscape = rot == Surface.ROTATION_90 || rot == Surface.ROTATION_270
        return if (landscape) long / short else short / long
    }

    private fun schedulePlaceholderHide() {
        if (placeholderHidePending || released) {
            return
        }
        placeholderHidePending = true
        android.view.Choreographer.getInstance().postFrameCallback {
            placeholderHidePending = false
            if (!released && placeholder.visibility == VISIBLE) {
                placeholder.animate().cancel()
                placeholder.visibility = GONE
                placeholder.setImageDrawable(null)
            }
        }
    }

    /** 横屏时按 Camera2 标准做法把预览内容等比旋转铺满，buffer 宽高需按旋转后交换避免拉伸。 */
    private fun configureTransform() {
        val pv = previewSize ?: return
        val vw = texture.width
        val vh = texture.height
        if (vw <= 0 || vh <= 0) {
            return
        }
        val rotation = currentDisplayRotation()
        val matrix = Matrix()
        if (rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270) {
            val viewRect = RectF(0f, 0f, vw.toFloat(), vh.toFloat())
            val bufferRect = RectF(0f, 0f, pv.height.toFloat(), pv.width.toFloat())
            val cx = viewRect.centerX()
            val cy = viewRect.centerY()
            bufferRect.offset(cx - bufferRect.centerX(), cy - bufferRect.centerY())
            matrix.setRectToRect(viewRect, bufferRect, Matrix.ScaleToFit.FILL)
            val scale = max(vh / pv.height.toFloat(), vw / pv.width.toFloat())
            matrix.postScale(scale, scale, cx, cy)
            matrix.postRotate(90f * (rotation - 2), cx, cy)
        }
        texture.setTransform(matrix)
    }

    private fun emitCapabilities() {
        val caps = capabilitiesLocked(front) ?: return
        main.post {
            if (released) {
                return@post
            }
            emit(
                "ready",
                JSONObject()
                    .put("front", front)
                    .put("hasFlash", caps.hasFlash)
                    .put("canSwitch", canSwitchLocked())
                    .put("minZoom", caps.minZoom.toDouble())
                    .put("maxZoom", caps.maxZoom.toDouble())
                    .put("flash", flashOn)
                    .put("zoom", targetZoom.toDouble())
            )
        }
    }

    private fun emitError(code: String, message: String) {
        main.post {
            if (released) {
                return@post
            }
            emit(
                "error",
                JSONObject()
                    .put("code", code)
                    .put("message", message)
                    .put("permission", code == "permission")
            )
        }
    }

    private fun emit(event: String, extra: JSONObject) {
        try {
            PluginHost.emit(
                "dsnative",
                "nativeCamera",
                JSONObject(extra.toString()).put("id", viewId).put("event", event)
            )
        } catch (_: Throwable) {
        }
    }
}
