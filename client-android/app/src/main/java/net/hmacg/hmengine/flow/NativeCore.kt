package net.hmacg.hmengine.flow

import android.net.VpnService
import org.json.JSONObject

class NativeCore(private val service: VpnService) {
    companion object { init { System.loadLibrary("hmflow") } }
    fun protectSocket(fd: Int): Boolean = service.protect(fd)
    external fun start(config: String, home: String, selected: String, fd: Int, token: Long): String
    external fun stop(token: Long = 0)
    external fun cancel(token: Long)
    external fun latency(diagnostics: Boolean): String
    external fun fetch(name: String): String
    external fun reload(config: String): String
    fun value(response: String): Any? {
        val o = JSONObject(response)
        if (!o.getBoolean("ok") && o.has("code")) {
            throw ConnectionException(ConnectionFailure.fromCode(o.getString("code")))
        }
        check(o.getBoolean("ok")) { o.optString("error", "核心操作失败") }
        return o.opt("value")
    }
}
