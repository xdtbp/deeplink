package com.github.xdtbp.deeplink_mygo.modules.localasr

import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineParaformerModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import dev.mygo.NativeUnsupportedException
import java.io.File

fun makeEngine(): Engine = AndroidEngine()

private class AndroidEngine : Engine {
    private var recognizer: OfflineRecognizer? = null
    private var loadedKey = ""

    @Synchronized
    override fun transcribe(modelId: String, modelDir: String, wav: ByteArray): String {
        val dir = File(modelDir)
        if (!dir.isDirectory) throw IllegalStateException("本地模型尚未下载完成")
        val key = "$modelId@${dir.absolutePath}"
        if (recognizer == null || loadedKey != key) {
            recognizer?.release()
            recognizer = null
            loadedKey = ""
            val config = buildConfig(modelId, dir)
            recognizer = OfflineRecognizer(null, config)
            loadedKey = key
        }
        val samples = decodeWav(wav)
        val rec = recognizer ?: throw IllegalStateException("本地模型加载失败")
        val stream = rec.createStream()
        try {
            stream.acceptWaveform(samples, 16000)
            rec.decode(stream)
            return rec.getResult(stream).text.trim()
        } finally {
            stream.release()
        }
    }

    @Synchronized
    override fun reset() {
        try {
            recognizer?.release()
        } catch (_: Throwable) {
        }
        recognizer = null
        loadedKey = ""
    }

    private fun buildConfig(modelId: String, dir: File): OfflineRecognizerConfig {
        val tokens = File(dir, "tokens.txt").absolutePath
        val base = OfflineModelConfig(
            tokens = tokens,
            numThreads = 2,
            provider = "cpu",
            debug = false,
        )
        val modelConfig = when (modelId) {
            "paraformer-zh-small" -> {
                val model = File(dir, if (File(dir, "model.int8.onnx").isFile) "model.int8.onnx" else "model_quant.onnx")
                base.copy(paraformer = OfflineParaformerModelConfig(model = model.absolutePath))
            }
            "sensevoice-int8" -> {
                val model = File(dir, "model.int8.onnx")
                base.copy(
                    senseVoice = OfflineSenseVoiceModelConfig(
                        model = model.absolutePath,
                        language = "",
                        useInverseTextNormalization = true,
                    )
                )
            }
            "zipformer-small" -> {
                val transducer = OfflineTransducerModelConfig(
                    encoder = File(dir, "encoder.int8.onnx").absolutePath,
                    decoder = File(dir, "decoder.onnx").absolutePath,
                    joiner = File(dir, "joiner.int8.onnx").absolutePath,
                )
                base.copy(transducer = transducer)
            }
            else -> throw IllegalStateException("未知本地模型")
        }
        return OfflineRecognizerConfig(
            featConfig = FeatureConfig(sampleRate = 16000, featureDim = 80),
            modelConfig = modelConfig,
            decodingMethod = "greedy_search",
        )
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
