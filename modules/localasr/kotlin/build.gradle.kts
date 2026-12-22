plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.github.xdtbp.deeplink_mygo.modules.localasr"
    defaultConfig {
        consumerProguardFiles("consumer-rules.pro")
    }
}

dependencies {
    implementation(files("libs/lib-sherpa-onnx.aar"))
}
