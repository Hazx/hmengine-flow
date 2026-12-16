package net.hmacg.hmengine.flow

import android.app.PendingIntent
import android.content.Intent
import android.net.VpnService
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class ConnectionTileService : TileService() {
    private var listening: Job? = null

    override fun onTileAdded() {
        render(Session.state.value)
    }

    override fun onStartListening() {
        listening?.cancel()
        listening = CoroutineScope(Dispatchers.Main.immediate).launch {
            Session.state.collect(::render)
        }
    }

    override fun onStopListening() {
        listening?.cancel()
        listening = null
    }

    override fun onDestroy() {
        listening?.cancel()
        super.onDestroy()
    }

    override fun onClick() {
        when (Session.state.value.phase) {
            "off" -> connect()
            "on", "connecting" -> (Session.owner as? FlowVpnService)?.disconnectFromTile()
        }
    }

    private fun render(connection: ConnectionState) {
        val tile = qsTile ?: return
        tile.state = when (connection.phase) {
            "on" -> Tile.STATE_ACTIVE
            "stopping" -> Tile.STATE_UNAVAILABLE
            else -> Tile.STATE_INACTIVE
        }
        tile.subtitle = when (connection.phase) {
            "on" -> "已连接"
            "connecting" -> "正在连接"
            "stopping" -> "正在断开"
            else -> "未连接"
        }
        tile.updateTile()
    }

    private fun connect() {
        val config = (application as FlowApp).repository.config.value
        if (config.lines.none { it.id == config.selected }) {
            openApp(connect = false)
            return
        }
        try {
            if (VpnService.prepare(this) != null) {
                openApp(connect = true)
                return
            }
            startForegroundService(Intent(this, FlowVpnService::class.java).setAction("connect")
                .putExtra(FlowVpnService.EXTRA_START_FROM_TILE, true))
        } catch (_: SecurityException) {
            openApp(connect = true)
        } catch (_: IllegalStateException) {
            openApp(connect = true)
        }
    }

    private fun openApp(connect: Boolean) {
        val open = Runnable {
            val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val pending = PendingIntent.getActivity(this, 2, intent, PendingIntent.FLAG_IMMUTABLE)
            if (connect) Session.tileConnectRequest.value = true
            startActivityAndCollapse(pending)
        }
        if (isLocked) unlockAndRun(open) else open.run()
    }
}
