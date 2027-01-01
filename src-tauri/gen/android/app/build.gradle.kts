import java.util.Properties
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

val storeIdentity = providers.environmentVariable("IMPELLER_ANDROID_STORE").orNull == "1"

android {
    compileSdk = 37
    namespace = "com.impellerai.localfirst"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        // Keep the Kotlin/JNI namespace stable across distribution channels.
        applicationId = if (storeIdentity) "com.tinkerpump.impellerpages" else "com.impellerai.localfirst"
        minSdk = 24
        targetSdk = 37
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    buildTypes {
        getByName("debug") {
            applicationIdSuffix = ".debug"
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {
                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            optimization {
               enable = true
            }
            proguardFiles(
                *fileTree(".") {
                  include("**/*.pro")
                  exclude("build/**")
                }.files.toTypedArray()
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    buildFeatures {
        buildConfig = true
    }
}

kotlin {
    compilerOptions {
        jvmTarget = JvmTarget.JVM_1_8
    }
}

rust {
    rootDirRel = "../../../"
}

repositories {
    exclusiveContent {
        forRepository {
            maven { url = uri("https://raw.githubusercontent.com/rustls/rustls-platform-verifier/maven-archive/android-release-support/maven/") }
        }
        filter { includeModule("org.rustls", "rustls-platform-verifier") }
    }
}

dependencies {
    // Match rustls-platform-verifier-android in Cargo.lock.
    implementation("com.microsoft.onnxruntime:onnxruntime-android:1.22.0")
    implementation("com.google.android.gms:play-services-auth:22.0.0")
    implementation("org.rustls:rustls-platform-verifier:0.2.0")
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = file("tauri.build.gradle.kts"))

// Resolve the same runtime graph as the universal release APK, without compiling it.
tasks.register("impellerLicenseModules") {
    doLast {
        val modules = configurations.getByName("universalReleaseRuntimeClasspath")
            .incoming.resolutionResult.allComponents.mapNotNull { (it.id as? org.gradle.api.artifacts.component.ModuleComponentIdentifier)?.displayName }
            .distinct().sorted()
        val output = layout.buildDirectory.file("impeller-license-modules.txt").get().asFile
        output.parentFile.mkdirs()
        output.writeText(modules.joinToString("\n"))
    }
}
