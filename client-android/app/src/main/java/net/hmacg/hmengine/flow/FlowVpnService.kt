package net.hmacg.hmengine.flow

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.VpnService
import android.os.ParcelFileDescriptor
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.File
import org.json.JSONObject

class FlowVpnService : VpnService() {
    companion object {
        internal const val EXTRA_START_FROM_TILE = "net.hmacg.hmengine.flow.FROM_QUICK_SETTINGS"
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val operations = Session.operations
    private val repo get() = (application as FlowApp).repository
    private lateinit var native: NativeCore
    private var tun: ParcelFileDescriptor? = null
    private val epoch = java.util.concurrent.atomic.AtomicInteger()
    private var active: AppConfig? = null
    @Volatile private var nativeToken = 0L
    private var networkJob: Job? = null
    private var rulesJob: Job? = null
    private lateinit var connectivity: ConnectivityManager
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkChanged()
        override fun onLost(network: Network) = networkChanged()
    }
    override fun onCreate() {
        super.onCreate(); Session.owner = this; native = NativeCore(this)
        getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel("vpn", "VPN 连接", NotificationManager.IMPORTANCE_LOW))
        connectivity = getSystemService(ConnectivityManager::class.java)
        connectivity.registerNetworkCallback(NetworkRequest.Builder().addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(), networkCallback)
    }
    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val stop = PendingIntent.getService(this, 1, Intent(this, FlowVpnService::class.java).setAction("disconnect"), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return Notification.Builder(this, "vpn").setSmallIcon(R.drawable.ic_vpn).setContentTitle("HMengine-Flow")
            .setContentText(text).setContentIntent(open).setOngoing(true)
            .addAction(Notification.Action.Builder(null, "断开", stop).build()).build()
    }
    private fun networkChanged() {
        if (Session.state.value.phase != "on") return
        networkJob?.cancel()
        networkJob = scope.launch { delay(1500); if (Session.state.value.phase == "on") command("reconnect") }
    }
    private fun updateNotification(text: String) {
        // 通知被拒绝时仍由 startForeground 提交前台服务通知，不调用普通通知更新。
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        getSystemService(NotificationManager::class.java).notify(1, notification(text))
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action ?: return START_NOT_STICKY
        if (action == "connect" && Session.state.value.phase != "off") return START_NOT_STICKY
        if (action in listOf("connect", "apply", "reconnect")) {
            try {
                startForeground(1, notification("正在连接…"), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } catch (_: SecurityException) {
                reportConnectionFailure(ConnectionFailure.VPN)
                stopSelf()
                return START_NOT_STICKY
            } catch (_: IllegalStateException) {
                reportConnectionFailure(ConnectionFailure.VPN)
                stopSelf()
                return START_NOT_STICKY
            }
        }
        if (action == "connect") {
            Session.state.value = ConnectionState("connecting", repo.config.value.selected, busy = true)
        }
        command(action, startLogSession = intent.getBooleanExtra(EXTRA_START_FROM_TILE, false))
        return START_NOT_STICKY
    }
    internal fun disconnectFromTile() {
        if (Session.owner === this && Session.state.value.phase in listOf("on", "connecting")) command("disconnect")
    }

    private fun command(action: String, startLogSession: Boolean = false) {
        if (action == "remember") {
            scope.launch { operations.withLock {
                val c = repo.config.value; val old = active
                if (old != null && Session.state.value.phase == "on" && old.appMode == c.appMode && old.packages == c.packages &&
                    CoreConfig.make(old, repo.directory.path) == CoreConfig.make(c, repo.directory.path)) {
                    active = c
                    updateNotification(c.lines.first { it.id == c.selected }.name)
                }
            } }; return
        }
        if (action == "latency") { latency(); return }
        if (action == "rules") { scope.launch { operations.withLock { updateRules() } }; return }
        val ticket = epoch.incrementAndGet()
        val cancelledToken = nativeToken
        if (Session.state.value.phase == "on") scope.launch { native.cancel(cancelledToken) }
        if (action == "disconnect") {
            Session.state.value = Session.state.value.copy(phase = "stopping", busy = true)
            scope.launch { native.cancel(cancelledToken) }
        }
        scope.launch {
            operations.withLock {
                if (ticket != epoch.get()) return@withLock
                if (action == "disconnect") {
                    shutdown()
                    Diagnostics.info(repo.config.value.logLevel, "VPN 已断开")
                    stopSelf()
                    return@withLock
                }
                if (startLogSession) {
                    Diagnostics.log.openSession()
                    Diagnostics.log.beginConnection()
                }
                val previous = active
                Diagnostics.info(repo.config.value.logLevel, when (action) {
                    "apply" -> "正在应用新的 VPN 配置"
                    "reconnect" -> "网络已变化，正在重新连接"
                    else -> "正在连接 VPN"
                })
                try {
                    val c = repo.config.value
                    // Validate the app selection and core configuration before replacing a live VPN.
                    val config = connectionStep(ConnectionFailure.CONFIG) { CoreConfig.make(c, repo.directory.path) }
                    val builder = connectionStep(ConnectionFailure.APPLICATIONS) { configuredBuilder(c) }
                    connect(c, ticket, builder, config)
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (e: Exception) {
                    val failure = (e as? ConnectionException)?.failure ?: ConnectionFailure.OTHER
                    shutdown()
                    if (ticket != epoch.get()) return@withLock
                    reportConnectionFailure(failure)
                    if (previous != null && action == "apply") {
                        try {
                            repo.save(previous)
                            connect(previous, ticket, configuredBuilder(previous), CoreConfig.make(previous, repo.directory.path))
                            notice("新配置连接失败，已恢复原配置")
                            return@withLock
                        } catch (cancelled: CancellationException) {
                            throw cancelled
                        } catch (restore: Exception) {
                            val reason = (restore as? ConnectionException)?.failure ?: ConnectionFailure.OTHER
                            Diagnostics.error("恢复原配置失败 [${reason.code}] ${reason.description}")
                            shutdown()
                            notice("连接失败 · ${failure.description}")
                        }
                    }
                    stopSelf()
                }
            }
        }
    }
    private fun installed(packages: Set<String>) = packages.filter {
        it != packageName && runCatching { packageManager.getApplicationInfo(it, 0); true }.getOrDefault(false)
    }
    private fun configuredBuilder(c: AppConfig): Builder {
        c.checked()
        val b = Builder().setSession("HMengine-Flow").setMtu(1500).setBlocking(false)
            .addAddress("172.19.0.1", 30).addAddress("fdfe:dcba:9876::1", 126)
            .addRoute("0.0.0.0", 0).addRoute("::", 0).addDnsServer("172.19.0.2")
        val packages = ApplicationRouting.selected(c.appMode, c.packages, installed(c.packages).toSet(), packageName)
        when (c.appMode) {
            "include" -> packages.forEach { b.addAllowedApplication(it) }
            "exclude" -> packages.forEach { b.addDisallowedApplication(it) }
        }
        return b
    }
    private fun connect(c: AppConfig, ticket: Int, builder: Builder, config: String) {
        shutdown(false)
        Session.state.value = ConnectionState("connecting", c.selected, busy = true)
        connectionStep(ConnectionFailure.RULES) { repo.initializeRules() }
        val fd = connectionStep(ConnectionFailure.VPN) {
            builder.establish() ?: throw ConnectionException(ConnectionFailure.VPN)
        }
        tun = fd
        nativeToken = Session.tokens.incrementAndGet()
        connectionStep(ConnectionFailure.OTHER) {
            native.value(native.start(config, repo.directory.path, c.selected, fd.fd, nativeToken))
        }
        if (ticket != epoch.get()) { shutdown(); return }
        val saved = c.copy(lastConnected = c.selected)
        connectionStep(ConnectionFailure.STORAGE) { repo.save(saved) }
        active = saved
        Session.state.value = ConnectionState("on", c.selected)
        Diagnostics.info(c.logLevel, "VPN 已连接，AnyTLS 认证心跳通过")
        updateNotification(c.lines.first { it.id == c.selected }.name)
        rulesJob?.cancel()
        rulesJob = scope.launch {
            while (isActive) {
                delay(60_000)
                val current = repo.config.value
                if (current.autoUpdate && System.currentTimeMillis() - current.updatedAt >= current.updateHours * 3_600_000L) operations.withLock { updateRules() }
            }
        }
    }
    private fun shutdown(clearState: Boolean = true) {
        rulesJob?.cancel(); rulesJob = null
        native.stop(); tun?.close(); tun = null; active = null
        if (clearState) Session.state.value = ConnectionState()
    }
    private fun latency() {
        val state = Session.state.value; val ticket = epoch.get()
        if (state.phase != "on" || state.busy) return
        Session.state.value = state.copy(busy = true)
        scope.launch {
            var delay: Int? = null; var error = ""
            try {
                val level = repo.config.value.logLevel
                val result = native.value(native.latency(level == "info")) as JSONObject
                delay = result.getInt("delay")
                if (ticket == epoch.get()) {
                    result.optJSONObject("timing")?.let { Diagnostics.latency(level, delay, it) }
                }
            }
            catch (_: Exception) {
                error = "测速失败，请检查服务端测速功能及线路状态"
                if (ticket == epoch.get()) Diagnostics.warn(repo.config.value.logLevel, error)
            }
            if (ticket == epoch.get() && Session.state.value.phase == "on") Session.state.value = Session.state.value.copy(busy = false, latency = delay, message = error)
        }
    }
    private suspend fun updateRules() {
        if (Session.state.value.phase != "on") { notice("请先连接线路再更新规则"); return }
        if (Session.state.value.busy) { notice("请等待当前操作完成"); return }
        val ticket = epoch.get(); val before = repo.config.value
        Session.state.value = Session.state.value.copy(busy = true)
        val files = RuleFiles(repo.directory)
        val next = mutableMapOf<String, ByteArray>()
        try {
            for (name in listOf("cn-domain", "cn-ip")) {
                val text = native.value(native.fetch(name)) as String; repo.checkRules(name, text)
                next[name] = text.toByteArray()
            }
            if (Session.state.value.phase != "on" || ticket != epoch.get() || repo.config.value != before) return
            try {
                files.begin(next)
                native.value(native.reload(CoreConfig.make(before, repo.directory.path)))
                val saved = before.copy(updatedAt = System.currentTimeMillis()); repo.save(saved); active = saved
                files.commit()
            } catch (e: Exception) {
                files.recover()
                if (repo.config.value.updatedAt != before.updatedAt) repo.save(before)
                runCatching { native.value(native.reload(CoreConfig.make(before, repo.directory.path))) }; throw e
            }
            notice("规则已更新")
        } catch (_: Exception) {
            Diagnostics.warn(before.logLevel, "规则更新失败，保留原规则")
            notice("规则更新失败，保留原规则")
        }
        finally { if (ticket == epoch.get() && Session.state.value.phase == "on") Session.state.value = Session.state.value.copy(busy = false) }
    }
    private fun notice(message: String) { if (Session.owner === this) Session.state.value = Session.state.value.copy(message = message) }
    private fun reportConnectionFailure(reason: ConnectionFailure) {
        Diagnostics.error("连接失败 [${reason.code}] ${reason.description}")
        notice("连接失败 · ${reason.description}")
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        Diagnostics.log.closeSession()
        super.onTaskRemoved(rootIntent)
    }

    override fun onRevoke() {
        Diagnostics.warn(repo.config.value.logLevel, "系统 VPN 授权已撤销")
        command("disconnect")
        super.onRevoke()
    }
    override fun onDestroy() {
        epoch.incrementAndGet(); scope.cancel()
        // A blocked native start still needs this fd; close after its serialized cleanup.
        val original = tun; tun = null
        val cancelledToken = nativeToken
        runCatching { connectivity.unregisterNetworkCallback(networkCallback) }
        CoroutineScope(Dispatchers.IO).launch { native.cancel(cancelledToken); operations.withLock {
            if (cancelledToken > 0) native.stop(cancelledToken)
            if (Session.owner === this@FlowVpnService) Session.owner = null
            original?.close()
        } }
        if (Session.owner === this) Session.state.value = ConnectionState(message = Session.state.value.message)
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy()
    }
}
