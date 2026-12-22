package com.github.xdtbp.deeplink_mygo.modules.localasr

import java.io.File

internal object AndroidAsrNative {
    init {
        System.loadLibrary("deeplink-asr")
    }

    @JvmStatic
    external fun nativeCreate(
        modelId: String,
        tokens: String,
        model1: String,
        model2: String,
        model3: String,
    ): Long

    @JvmStatic
    external fun nativeTranscribe(handle: Long, samples: FloatArray, sampleRate: Int): String

    @JvmStatic
    external fun nativeDestroy(handle: Long)
}

fun makeEngine(): Engine = AndroidEngine()

private class AndroidEngine : Engine {
    private var handle = 0L
    private var loadedKey = ""

    @Synchronized
    override fun transcribe(modelId: String, modelDir: String, wav: ByteArray): String {
        val dir = File(modelDir)
        if (!dir.isDirectory) throw IllegalStateException("本地模型尚未下载完成")
        val key = "$modelId@${dir.absolutePath}"
        if (handle == 0L || loadedKey != key) {
            releaseLocked()
            val tokens = File(dir, "tokens.txt").absolutePath
            val next = when (modelId) {
                "paraformer-zh-small" -> {
                    val model = File(dir, if (File(dir, "model.int8.onnx").isFile) "model.int8.onnx" else "model_quant.onnx")
                    AndroidAsrNative.nativeCreate(modelId, tokens, model.absolutePath, "", "")
                }
                "sensevoice-int8" -> {
                    val model = File(dir, "model.int8.onnx")
                    AndroidAsrNative.nativeCreate(modelId, tokens, model.absolutePath, "", "")
                }
                "zipformer-small" -> {
                    val encoder = File(dir, "encoder.int8.onnx").absolutePath
                    val decoder = File(dir, "decoder.onnx").absolutePath
                    val joiner = File(dir, "joiner.int8.onnx").absolutePath
                    AndroidAsrNative.nativeCreate(modelId, tokens, encoder, decoder, joiner)
                }
                else -> throw IllegalStateException("未知本地模型")
            }
            if (next == 0L) throw IllegalStateException("本地模型加载失败")
            handle = next
            loadedKey = key
        }
        val samples = decodeWav(wav)
        return AndroidAsrNative.nativeTranscribe(handle, samples, 16000).trim()
    }

    @Synchronized
    override fun reset() {
        releaseLocked()
    }

    private fun releaseLocked() {
        if (handle != 0L) {
            try {
                AndroidAsrNative.nativeDestroy(handle)
            } catch (_: Throwable) {
            }
        }
        handle = 0L
        loadedKey = ""
    }

    private fun decodeWav(bytes: ByteArray): FloatArray {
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
        if (dataSize <= 0) throw IllegalStateException("音频数据为空")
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
