package net.hmacg.hmengine.flow

import java.time.LocalDateTime
import java.time.format.DateTimeFormatter
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

internal enum class ConnectionFailure(val code: String, val description: String) {
    CONFIG("config", "线路或核心配置检查失败"),
    CORE_CONFIG("core-config", "代理核心无法解析生成的配置"),
    CORE_STATE("core-state", "代理核心已在运行，无法启动新连接"),
    CORE_LINE("core-line", "代理核心找不到选中的线路"),
    HEALTH_UNAVAILABLE("health-unavailable", "当前核心适配器无法执行 AnyTLS 心跳"),
    APPLICATIONS("applications", "分应用名单或 VPN 配置无效"),
    RULES("rules", "初始化分流规则失败"),
    VPN("vpn", "无法启动系统 VPN，请检查 VPN 授权"),
    DNS("dns", "无法解析服务端或上游代理地址"),
    DIAL("dial", "无法连接服务端或上游代理，请检查网络和端口"),
    TLS("tls", "TLS 握手失败，请检查证书、服务端名称和设备时间"),
    HEARTBEAT("heartbeat", "AnyTLS 认证心跳失败，请检查服务密码及服务端兼容性"),
    TUN("tun", "核心无法接管系统 VPN 接口"),
    STORAGE("storage", "无法保存连接状态，请检查应用存储"),
    OTHER("other", "系统 VPN 或核心启动失败");

    companion object {
        fun fromCode(code: String): ConnectionFailure =
            entries.firstOrNull { it.code == code } ?: OTHER
    }
}

internal class ConnectionException(val failure: ConnectionFailure) : IllegalStateException(failure.description)

internal inline fun <T> connectionStep(failure: ConnectionFailure, block: () -> T): T = try {
    block()
} catch (e: kotlinx.coroutines.CancellationException) {
    throw e
} catch (e: ConnectionException) {
    throw e
} catch (_: Exception) {
    throw ConnectionException(failure)
}

internal class TemporaryLog(private val limit: Int = 20_000_000) {
    private data class Entry(val text: String, val bytes: Int)
    data class Page(val text: String, val hasOlder: Boolean)

    private val entries = ArrayDeque<Entry>()
    private var bytes = 0
    private var enabled = false
    private val changes = MutableStateFlow(0L)
    val revision = changes.asStateFlow()

    @Synchronized fun openSession() {
        enabled = true
    }

    @Synchronized fun closeSession() {
        enabled = false
        clear()
    }

    @Synchronized fun clear() {
        entries.clear()
        bytes = 0
        changes.value++
    }

    @Synchronized fun append(text: String) {
        if (!enabled) return
        val size = text.toByteArray(Charsets.UTF_8).size + 1
        if (size > limit) return
        while (bytes > limit - size) {
            bytes -= entries.removeFirst().bytes
        }
        entries.addLast(Entry(text, size))
        bytes += size
        changes.value++
    }

    @Synchronized fun page(pagesBack: Int, pageSize: Int = 128): Page {
        val end = (entries.size.toLong() - pagesBack.toLong() * pageSize).coerceAtLeast(0).toInt()
        val start = (end - pageSize).coerceAtLeast(0)
        return Page((start until end).joinToString("\n") { entries[it].text }, start > 0)
    }
}

internal object Diagnostics {
    private enum class Level { INFO, WARN, ERROR }
    val log = TemporaryLog()
    private val timestamp = DateTimeFormatter.ofPattern("uuuu-MM-dd HH:mm:ss")

    fun info(level: String, message: String) = record(level, Level.INFO, message)
    fun warn(level: String, message: String) = record(level, Level.WARN, message)
    fun error(message: String) = record("error", Level.ERROR, message)

    private fun record(configured: String, level: Level, message: String) {
        val minimum = when (configured) {
            "info" -> Level.INFO
            "error" -> Level.ERROR
            else -> Level.WARN
        }
        if (level < minimum) return
        log.append("${LocalDateTime.now().format(timestamp)} [${level.name.lowercase()}] $message")
    }
}
