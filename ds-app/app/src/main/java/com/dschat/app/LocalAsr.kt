package com.dschat.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineParaformerModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.zip.ZipInputStream

/**
 * 可选的本地 ASR：基于 sherpa-onnx，模型按需从 ModelScope（国内源）下载到应用私有目录。
 * 内存里只保留当前模型，切换模型、空闲超时或清理时主动 release。
 */
class LocalAsr(
    private val context: Context,
    private val emitStatus: (JSONObject) -> Unit,
) {
    data class ModelSpec(
        val id: String,
        val repo: String,
        val kind: String,
        val files: List<Pair<String, String>> = emptyList(),
        val zip: String? = null,
        val encoder: String? = null,
        val decoder: String? = null,
        val joiner: String? = null,
    )

    private val specs = linkedMapOf(
        "paraformer-zh-small" to ModelSpec(
            id = "paraformer-zh-small",
            repo = "pengzhendong/sherpa-onnx-paraformer-zh-small",
            kind = "paraformer",
            files = listOf(
                "model.int8.onnx" to "model.int8.onnx",
                "tokens.txt" to "tokens.txt",
            ),
        ),
        "zipformer-small" to ModelSpec(
            id = "zipformer-small",
            repo = "pkufool/zipformer-small",
            kind = "transducer",
            files = listOf(
                "encoder.int8.onnx" to "encoder.int8.onnx",
                "decoder.onnx" to "decoder.onnx",
                "joiner.int8.onnx" to "joiner.int8.onnx",
                "data/tokens.txt" to "tokens.txt",
            ),
            encoder = "encoder.int8.onnx",
            decoder = "decoder.onnx",
            joiner = "joiner.int8.onnx",
        ),
        "sensevoice-int8" to ModelSpec(
            id = "sensevoice-int8",
            repo = "sofarsogood001/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8",
            kind = "sensevoice",
            zip = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.zip",
        ),
    )

    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val downloading = ConcurrentHashMap.newKeySet<String>()
    private val progress = ConcurrentHashMap<String, Int>()
    private val errors = ConcurrentHashMap<String, String>()
    @Volatile
    private var downloadEpoch = 0
    @Volatile
    private var activeConn: HttpURLConnection? = null
    private var recognizer: OfflineRecognizer? = null
    private var loadedId: String = ""
    private val idleReleaseMs = 60_000L
    private val idleRelease = Runnable {
        worker.execute {
            if (recognizer != null) {
                val id = loadedId
                releaseInternal()
                android.util.Log.i("LocalAsr", "released idle model=$id")
            }
        }
    }

    private fun asrDir(): File = File(context.filesDir, "asr")

    fun rootDir(): File = asrDir().apply { mkdirs() }

    fun modelDir(id: String): File = File(rootDir(), id)

    private fun sizeOf(file: File): Long {
        if (!file.exists()) return 0L
        if (file.isFile) return file.length()
        var sum = 0L
        file.listFiles()?.forEach { child -> sum += sizeOf(child) }
        return sum
    }

    fun totalBytes(): Long = sizeOf(asrDir())

    fun status(modelId: String): JSONObject {
        val spec = specs[modelId] ?: return JSONObject().put("ok", false).put("error", "未知模型")
        val dir = modelDir(modelId)
        val ready = isReady(spec, dir)
        val busy = downloading.contains(modelId) && !ready
        val json = JSONObject()
            .put("ok", true)
            .put("modelId", modelId)
            .put("ready", ready)
            .put("downloading", busy)
            .put("progress", if (ready) 100 else progress[modelId] ?: 0)
            .put("path", dir.absolutePath)
        val error = errors[modelId]
        if (!ready && !busy && !error.isNullOrBlank()) {
            json.put("error", error)
        }
        return json
    }

    private fun isReady(spec: ModelSpec, dir: File): Boolean {
        if (!dir.isDirectory) return false
        return when (spec.kind) {
            "paraformer" -> (File(dir, "model.int8.onnx").isFile || File(dir, "model_quant.onnx").isFile) &&
                File(dir, "tokens.txt").isFile
            "sensevoice" -> File(dir, "model.int8.onnx").isFile && File(dir, "tokens.txt").isFile
            "transducer" -> File(dir, spec.encoder ?: "").isFile &&
                File(dir, spec.decoder ?: "").isFile &&
                File(dir, spec.joiner ?: "").isFile &&
                File(dir, "tokens.txt").isFile
            else -> false
        }
    }

    fun ensureDownloaded(modelId: String) {
        val spec = specs[modelId] ?: return
        if (isReady(spec, modelDir(modelId))) {
            progress[modelId] = 100
            notify(modelId, "ready", 100)
            return
        }
        if (downloading.contains(modelId)) {
            notify(modelId, "downloading", progress[modelId] ?: 0)
            return
        }
        val epoch = downloadEpoch
        downloading.add(modelId)
        errors.remove(modelId)
        progress[modelId] = 0
        notify(modelId, "downloading", 0)
        worker.execute {
            try {
                download(spec, epoch)
                if (epoch == downloadEpoch) {
                    progress[modelId] = 100
                    errors.remove(modelId)
                    notify(modelId, "ready", 100)
                }
            } catch (e: Throwable) {
                if (epoch == downloadEpoch) {
                    val message = e.message ?: "下载失败"
                    errors[modelId] = message
                    progress[modelId] = 0
                    notify(modelId, "error", 0, message)
                }
            } finally {
                downloading.remove(modelId)
            }
        }
    }

    private fun notify(modelId: String, state: String, value: Int, error: String = "") {
        val json = JSONObject()
            .put("modelId", modelId)
            .put("state", state)
            .put("progress", value)
        if (error.isNotBlank()) json.put("error", error)
        emitStatus(json)
    }

    private fun download(spec: ModelSpec, epoch: Int) {
        val dir = modelDir(spec.id)
        dir.mkdirs()
        val tasks = ArrayList<Pair<String, File>>()
        var zipFile: File? = null
        if (spec.zip != null) {
            val target = File(dir, "_download.zip")
            zipFile = target
            tasks.add(spec.zip to target)
        } else {
            for ((remote, target) in spec.files) {
                val out = File(dir, target)
                out.parentFile?.mkdirs()
                if (out.isFile && out.length() > 0) continue
                tasks.add(remote to out)
            }
        }
        if (tasks.isNotEmpty()) {
            val totals = LongArray(tasks.size)
            var allBytes = 0L
            for (i in tasks.indices) {
                if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
                val size = probeSize(spec.repo, tasks[i].first)
                totals[i] = size
                allBytes += size
            }
            var doneBefore = 0L
            for (i in tasks.indices) {
                if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
                val (remote, target) = tasks[i]
                val expected = totals[i]
                fetch(spec.id, epoch, spec.repo, remote, target, allBytes, doneBefore, expected)
                doneBefore += if (expected > 0) expected else target.length()
                val pct = if (allBytes > 0) {
                    ((doneBefore * 100) / allBytes).toInt().coerceIn(0, 99)
                } else {
                    (((i + 1) * 100) / tasks.size).coerceIn(0, 99)
                }
                progress[spec.id] = pct
                notify(spec.id, "downloading", pct)
            }
        }
        if (zipFile != null) {
            if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
            unzipFlat(zipFile, dir)
            zipFile.delete()
        }
        val tokensFile = File(dir, "tokens.txt")
        if (tokensFile.isFile) {
            val raw = tokensFile.readBytes()
            if (raw.any { it == '\r'.code.toByte() }) {
                tokensFile.writeBytes(raw.filter { it != '\r'.code.toByte() }.toByteArray())
            }
        }
        if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
        progress[spec.id] = 100
    }

    private fun openConnection(repo: String, remotePath: String): HttpURLConnection {
        val encoded = remotePath.split('/').joinToString("/") {
            URLEncoder.encode(it, "UTF-8").replace("+", "%20")
        }
        val url = URL("https://www.modelscope.cn/models/$repo/resolve/master/$encoded")
        return (url.openConnection() as HttpURLConnection).apply {
            connectTimeout = 20_000
            readTimeout = 60_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "Mozilla/5.0 deeplink-app")
        }
    }

    /** 用 Range 探测文件大小，用于计算总下载进度；失败时返回 0，进度退化为按字节或按文件 */
    private fun probeSize(repo: String, remotePath: String): Long {
        val conn = openConnection(repo, remotePath)
        activeConn = conn
        try {
            conn.setRequestProperty("Range", "bytes=0-0")
            val code = conn.responseCode
            if (code in 200..299) {
                val range = conn.getHeaderField("Content-Range")
                val total = range?.substringAfterLast('/')?.trim()?.toLongOrNull()
                if (total != null && total > 0) return total
                val len = conn.contentLengthLong
                if (len > 0) return len
            }
            return 0L
        } catch (_: Exception) {
            return 0L
        } finally {
            if (activeConn === conn) activeConn = null
            try {
                conn.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    private fun fetch(
        modelId: String,
        epoch: Int,
        repo: String,
        remotePath: String,
        target: File,
        allBytes: Long,
        doneBefore: Long,
        expected: Long,
    ) {
        if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
        val conn = openConnection(repo, remotePath)
        activeConn = conn
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code")
            }
            val total = if (expected > 0) expected else conn.contentLengthLong
            conn.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(128 * 1024)
                    var done = 0L
                    var lastNotify = 0L
                    var lastPct = -1
                    while (true) {
                        if (epoch != downloadEpoch) throw IllegalStateException("下载已取消")
                        val read = input.read(buffer)
                        if (read <= 0) break
                        output.write(buffer, 0, read)
                        done += read
                        val now = System.currentTimeMillis()
                        if (now - lastNotify > 120) {
                            lastNotify = now
                            val pct = when {
                                allBytes > 0 -> (((doneBefore + done) * 100) / allBytes).toInt().coerceIn(0, 99)
                                total > 0 -> ((done * 100) / total).toInt().coerceIn(0, 99)
                                else -> -1
                            }
                            if (pct >= 0 && pct != lastPct && epoch == downloadEpoch) {
                                lastPct = pct
                                progress[modelId] = pct
                                notify(modelId, "downloading", pct)
                            }
                        }
                    }
                }
            }
        } finally {
            if (activeConn === conn) activeConn = null
            try {
                conn.disconnect()
            } catch (_: Throwable) {
            }
        }
    }

    private fun unzipFlat(zipFile: File, dir: File) {
        ZipInputStream(zipFile.inputStream().buffered()).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                if (entry.isDirectory) continue
                if (entry.name.contains("__MACOSX")) continue
                val name = entry.name.substringAfterLast('/')
                if (name == "model.int8.onnx" || name == "tokens.txt") {
                    val out = File(dir, name)
                    out.outputStream().use { output -> zip.copyTo(output) }
                }
            }
        }
    }

    fun clearDownloaded(): Long {
        downloadEpoch++
        try {
            activeConn?.disconnect()
        } catch (_: Throwable) {
        }
        activeConn = null
        main.removeCallbacks(idleRelease)
        val task = worker.submit<Long> {
            val dir = asrDir()
            val freed = sizeOf(dir)
            releaseInternal()
            try {
                dir.deleteRecursively()
            } catch (_: Throwable) {
            }
            dir.mkdirs()
            downloading.clear()
            progress.clear()
            errors.clear()
            freed
        }
        return try {
            task.get(10, TimeUnit.SECONDS)
        } catch (_: Throwable) {
            0L
        }
    }

    fun transcribe(wavBase64: String, modelId: String, requestId: String) {
        worker.execute {
            main.removeCallbacks(idleRelease)
            try {
                val spec = specs[modelId] ?: throw IllegalStateException("未知本地模型")
                val dir = modelDir(modelId)
                if (!isReady(spec, dir)) {
                    throw IllegalStateException("本地模型尚未下载完成，请先在接口设置中下载模型")
                }
                val samples = decodeWav(Base64.decode(wavBase64, Base64.DEFAULT))
                if (recognizer == null || loadedId != modelId) {
                    recognizer?.release()
                    recognizer = null
                    loadedId = ""
                    val t0 = System.currentTimeMillis()
                    val config = buildConfig(spec, dir)
                    recognizer = OfflineRecognizer(null, config)
                    loadedId = modelId
                    android.util.Log.i(
                        "LocalAsr",
                        "loaded model=$modelId ms=${System.currentTimeMillis() - t0}"
                    )
                }
                val t1 = System.currentTimeMillis()
                val stream = recognizer!!.createStream()
                stream.acceptWaveform(samples, 16000)
                recognizer!!.decode(stream)
                val result = recognizer!!.getResult(stream).text.trim()
                android.util.Log.i(
                    "LocalAsr",
                    "transcribe model=$modelId ms=${System.currentTimeMillis() - t1} chars=${result.length}"
                )
                main.post {
                    val payload = JSONObject()
                        .put("requestId", requestId)
                        .put("ok", true)
                        .put("text", result)
                    emitResult(payload)
                }
            } catch (e: Throwable) {
                main.post {
                    val payload = JSONObject()
                        .put("requestId", requestId)
                        .put("ok", false)
                        .put("error", e.message ?: "本地识别失败")
                    emitResult(payload)
                }
            } finally {
                main.removeCallbacks(idleRelease)
                main.postDelayed(idleRelease, idleReleaseMs)
            }
        }
    }

    private fun releaseInternal() {
        try {
            recognizer?.release()
        } catch (_: Throwable) {
        }
        recognizer = null
        loadedId = ""
    }

    private var resultSink: (JSONObject) -> Unit = {}
    fun setResultSink(sink: (JSONObject) -> Unit) {
        resultSink = sink
    }

    private fun emitResult(payload: JSONObject) = resultSink(payload)

    fun release() {
        main.removeCallbacks(idleRelease)
        worker.execute { releaseInternal() }
    }

    private fun buildConfig(spec: ModelSpec, dir: File): OfflineRecognizerConfig {
        val tokens = File(dir, "tokens.txt").absolutePath
        val base = OfflineModelConfig(
            tokens = tokens,
            numThreads = 2,
            provider = "cpu",
            debug = false,
        )
        return when (spec.kind) {
            "paraformer" -> {
                val model = File(dir, if (File(dir, "model.int8.onnx").isFile) "model.int8.onnx" else "model_quant.onnx")
                base.copy(paraformer = OfflineParaformerModelConfig(model = model.absolutePath))
            }
            "sensevoice" -> {
                val model = File(dir, "model.int8.onnx")
                base.copy(
                    senseVoice = OfflineSenseVoiceModelConfig(
                        model = model.absolutePath,
                        language = "",
                        useInverseTextNormalization = true,
                    )
                )
            }
            else -> {
                val transducer = OfflineTransducerModelConfig(
                    encoder = File(dir, spec.encoder ?: "encoder.int8.onnx").absolutePath,
                    decoder = File(dir, spec.decoder ?: "decoder.onnx").absolutePath,
                    joiner = File(dir, spec.joiner ?: "joiner.int8.onnx").absolutePath,
                )
                base.copy(transducer = transducer)
            }
        }.let { modelConfig ->
            OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
                modelConfig = modelConfig,
                decodingMethod = "greedy_search",
            )
        }
    }

    private fun decodeWav(bytes: ByteArray): FloatArray {
        // 跳过 RIFF 头，找 data 块
        var offset = 12
        var dataStart = 44
        var dataSize = bytes.size - 44
        while (offset + 8 <= bytes.size) {
            val id = String(bytes, offset, 4, Charsets.US_ASCII)
            val size = (bytes[offset + 4].toInt() and 0xff) or
                ((bytes[offset + 5].toInt() and 0xff) shl 8) or
                ((bytes[offset + 6].toInt() and 0xff) shl 16) or
                ((bytes[offset + 7].toInt() and 0xff) shl 24)
            if (id == "data") {
                dataStart = offset + 8
                dataSize = minOf(size, bytes.size - dataStart)
                break
            }
            offset += 8 + size + (size and 1)
        }
        val count = dataSize / 2
        val samples = FloatArray(count)
        for (i in 0 until count) {
            val lo = bytes[dataStart + i * 2].toInt() and 0xff
            val hi = bytes[dataStart + i * 2 + 1].toInt()
            val sample = (hi shl 8) or lo
            samples[i] = sample / 32768f
        }
        return samples
    }
}
