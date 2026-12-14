import groovy.json.JsonSlurper
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}
val versions = JsonSlurper().parse(rootProject.file("build/versions.json")) as Map<*, *>
android {
    namespace = versions["applicationId"] as String
    compileSdk = (versions["compileSdk"] as Number).toInt()
    buildToolsVersion = versions["buildTools"] as String
    ndkVersion = versions["ndk"] as String
    defaultConfig {
        applicationId = versions["applicationId"] as String
        minSdk = (versions["minSdk"] as Number).toInt()
        targetSdk = (versions["targetSdk"] as Number).toInt()
        versionCode = (versions["versionCode"] as Number).toInt()
        versionName = versions["project"] as String
        ndk { abiFilters += "arm64-v8a" }
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    buildFeatures { compose = true; buildConfig = true }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
    packaging { jniLibs { useLegacyPackaging = false; keepDebugSymbols += "**/libhmflow.so" } }
    buildTypes {
        release { isMinifyEnabled = false }
    }
    testOptions { unitTests.isReturnDefaultValues = true }
    lint { abortOnError = true }
}
dependencies {
    implementation(platform("androidx.compose:compose-bom:${versions["composeBom"]}"))
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20250517")
}
