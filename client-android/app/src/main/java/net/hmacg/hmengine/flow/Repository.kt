package net.hmacg.hmengine.flow

import android.app.Application
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

class FlowApp : Application() {
    lateinit var repository: Repository
    override fun onCreate() {
        super.onCreate()
        Diagnostics.initialize(File(noBackupFilesDir, "connection.log"))
        repository = Repository(this)
    }
}
data class ConnectionState(val phase: String = "off", val lineId: String = "", val latency: Int? = null,
    val busy: Boolean = false, val message: String = "")
object Session { val state = MutableStateFlow(ConnectionState()); val operations = kotlinx.coroutines.sync.Mutex(); val tokens = java.util.concurrent.atomic.AtomicLong(); @Volatile var owner: Any? = null }
class Repository(private val context: Context) {
    val directory = File(context.filesDir, "flow").apply { mkdirs() }
    private val file = AtomicFile(File(directory, "config.enc"))
    var loadError: String? = null; private set
    val config = MutableStateFlow(load())
    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey("hmflow-config", null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder("hmflow-config", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        }.generateKey()
    }
    private fun load(): AppConfig {
        if (!file.baseFile.exists() && !File(file.baseFile.path + ".bak").exists()) return AppConfig()
        return try {
            val data = file.readFully(); require(data.size >= 29 && data.size <= 4 * 1024 * 1024)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data.copyOfRange(1, 13))); require(data[0] == 1.toByte())
            val c = AppConfig.parse(JSONObject(String(cipher.doFinal(data.copyOfRange(13, data.size)), Charsets.UTF_8)))
            c.copy(selected = c.lines.firstOrNull { it.id == c.lastConnected }?.id ?: c.lines.firstOrNull()?.id.orEmpty())
        } catch (_: Exception) { loadError = "配置读取失败，原文件已保留；请检查应用存储与密钥"; AppConfig() }
    }
    @Synchronized fun save(c: AppConfig) {
        check(loadError == null) { "配置读取失败时不覆盖原配置" }; c.checked()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = byteArrayOf(1) + cipher.iv + cipher.doFinal(c.json().toString().toByteArray())
        require(encrypted.size <= 4 * 1024 * 1024) { "配置超过 4MB" }
        val out = file.startWrite()
        try { out.write(encrypted); file.finishWrite(out) } catch (e: Exception) { file.failWrite(out); throw e }
        config.value = c
    }
    fun initializeRules() {
        RuleFiles(directory).recover()
        val dir = File(directory, "rules").apply { mkdirs() }
        for (name in listOf("cn-domain", "cn-ip")) {
            val destination = File(dir, "$name.list")
            if (!destination.exists()) {
                val bytes = context.assets.open("rules/$name.list").use { it.readBytes() }; checkRules(name, bytes.toString(Charsets.UTF_8))
                AtomicFile(destination).let { atomic -> val out=atomic.startWrite();try {out.write(bytes);atomic.finishWrite(out)}catch(e:Exception){atomic.failWrite(out);throw e} }
            } else checkRules(name, destination.readText())
        }
    }
    fun checkRules(name: String, text: String) {
        require(text.toByteArray().size <= 16 * 1024 * 1024) { "规则文件超过 16MB" }
        val rows = text.lineSequence().map { it.trim() }.filter { it.isNotEmpty() && !it.startsWith('#') && !it.startsWith("//") }.toList()
        require(rows.isNotEmpty()) { "规则内容为空" }
        if (name == "cn-ip") rows.forEach(::ipRange)
        else require(rows.all { it.length <= 300 && it.matches(Regex("(?:\\+\\.|\\*\\.)?[a-zA-Z0-9_.*-]+\\.?")) }) { "域名规则格式错误" }
    }
}
