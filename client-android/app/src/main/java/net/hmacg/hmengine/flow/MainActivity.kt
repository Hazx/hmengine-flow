package net.hmacg.hmengine.flow

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.VpnService
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.ui.graphics.asImageBitmap
import androidx.core.graphics.drawable.toBitmap
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.automirrored.filled.AltRoute
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal typealias SavePageFrame = @Composable (save: () -> Unit, content: @Composable () -> Unit) -> Unit

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Diagnostics.log.openSession()
        setContent { MaterialTheme(colorScheme = lightColorScheme(primary = Color(0xFF376AC4))) { FlowScreen() } }
    }
    override fun onDestroy() {
        if (isFinishing) Diagnostics.log.closeSession()
        super.onDestroy()
    }

    private fun send(action: String, foreground: Boolean = false) {
        val intent = Intent(this, FlowVpnService::class.java).setAction(action)
        if (foreground) startForegroundService(intent) else startService(intent)
    }
    @OptIn(ExperimentalMaterial3Api::class)
    @Composable private fun FlowScreen() {
        val repo = (application as FlowApp).repository
        val c by repo.config.collectAsStateWithLifecycle()
        val session by Session.state.collectAsStateWithLifecycle()
        val tileConnectRequest by Session.tileConnectRequest.collectAsStateWithLifecycle()
        var tab by remember { mutableIntStateOf(0) }
        var editing by remember { mutableStateOf<Line?>(null) }
        var editor by remember { mutableStateOf(false) }
        var saving by remember { mutableStateOf(false) }
        var showLogs by remember { mutableStateOf(false) }
        var requestingConnection by remember { mutableStateOf(false) }
        BackHandler(enabled = !editor && !showLogs) {
            finishAndRemoveTask()
        }
        if (showLogs) LogWindow { showLogs = false }
        val scope = rememberCoroutineScope(); val snackbar = remember { SnackbarHostState() }
        fun tell(text: String) { scope.launch { snackbar.showSnackbar(text) } }
        fun save(next: AppConfig, success: () -> Unit = {}) {
            if (saving || Session.state.value.busy || Session.state.value.phase in listOf("connecting", "stopping")) { tell("请等待当前操作完成"); return }
            saving = true
            scope.launch {
                try {
                    val previous = repo.config.value
                    withContext(Dispatchers.IO) { repo.save(next) }
                    success()
                    if (Session.state.value.phase == "on") {
                        val same = previous.appMode == next.appMode && previous.packages == next.packages &&
                            CoreConfig.make(previous, repo.directory.path) == CoreConfig.make(next, repo.directory.path)
                        send(if (same) "remember" else "apply", !same)
                    }
                    tell("设置已保存")
                } catch (e: Exception) { tell(e.message ?: "保存失败") }
                finally { saving = false }
            }
        }
        fun startVpn() {
            try {
                send("connect", true)
            } catch (_: SecurityException) {
                Diagnostics.error("系统拒绝启动 VPN 前台服务")
                tell("系统拒绝启动 VPN，请检查 VPN 授权")
            } catch (_: IllegalStateException) {
                Diagnostics.error("当前状态无法启动 VPN 前台服务")
                tell("无法启动 VPN，请在应用前台重试")
            } finally {
                requestingConnection = false
            }
        }
        val vpnPermission = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            if (it.resultCode == RESULT_OK) startVpn() else {
                requestingConnection = false
                Diagnostics.error("未获得系统 VPN 授权")
                tell("未获得 VPN 授权")
            }
        }
        val requestVpn = {
            val request = VpnService.prepare(this@MainActivity)
            if (request == null) startVpn() else vpnPermission.launch(request)
        }
        val notifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { requestVpn() }
        fun connect() {
            if (saving) { tell("请等待保存完成"); return }
            if (c.lines.none { it.id == c.selected }) { tell("请先添加并选择一条线路"); return }
            if (requestingConnection) return
            requestingConnection = true
            scope.launch {
                withContext(Dispatchers.IO) { Diagnostics.log.beginConnection() }
                if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
                } else {
                    requestVpn()
                }
            }
        }
        LaunchedEffect(tileConnectRequest) {
            if (tileConnectRequest && Session.tileConnectRequest.compareAndSet(true, false) &&
                Session.state.value.phase == "off") {
                tab = 0
                connect()
            }
        }
        LaunchedEffect(session.message) { if (session.message.isNotEmpty()) { val message = session.message; snackbar.showSnackbar(message); if (Session.state.value.message == message) Session.state.value = Session.state.value.copy(message = "") } }
        LaunchedEffect(Unit) { repo.loadError?.let { snackbar.showSnackbar(it) } }
        val names = listOf("线路", "分应用代理", "分流规则", "设置")
        @Composable
        fun PageFrame(onSave: (() -> Unit)? = null, content: @Composable () -> Unit) {
            Scaffold(topBar = {
                TopAppBar(title = { Text("HMengine-Flow") }, actions = {
                    if (onSave != null) TextButton(onClick = onSave, enabled = !saving) { Text("保存") }
                })
            },
                snackbarHost = { SnackbarHost(snackbar) },
                bottomBar = { NavigationBar { names.forEachIndexed { index, title ->
                    NavigationBarItem(selected = tab == index, onClick = { tab = index }, label = { Text(title) },
                        icon = { Icon(listOf(Icons.Default.Route, Icons.Default.Apps, Icons.AutoMirrored.Filled.AltRoute, Icons.Default.Settings)[index], title) })
                } } },
                floatingActionButton = {
                    if (tab == 0 && !editor) ExtendedFloatingActionButton(
                        onClick = { if (session.phase in listOf("on", "connecting")) send("disconnect") else if (session.phase == "off") connect() },
                        expanded = true,
                        icon = { Icon(Icons.Default.PowerSettingsNew, null) },
                        text = { Text(when (session.phase) { "on" -> "断开"; "connecting" -> "取消连接"; "stopping" -> "正在断开"; else -> "连接" }) })
                }
            ) { padding ->
                Box(Modifier.padding(padding).fillMaxSize()) { content() }
            }
        }
        val saveFrame: SavePageFrame = { onSave, content -> PageFrame(onSave, content) }
        when (tab) {
            0 -> PageFrame {
                LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp, 8.dp, 16.dp, 104.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    item { Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text("我的线路", style = MaterialTheme.typography.titleLarge)
                        TextButton(onClick = { editing = null; editor = true }, enabled = session.phase !in listOf("connecting", "stopping")) { Text("添加线路") }
                    } }
                    if (c.lines.isEmpty()) item { Text("添加服务端地址、服务密码和证书，即可连接。", Modifier.padding(vertical = 24.dp)) }
                    items(c.lines, key = { it.id }) { line ->
                        Card(Modifier.fillMaxWidth()) { Column(Modifier.padding(12.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                RadioButton(selected = c.selected == line.id, onClick = { if (session.phase !in listOf("connecting", "stopping")) save(c.copy(selected = line.id)) })
                                Column(Modifier.weight(1f).clickable { if (session.phase !in listOf("connecting", "stopping")) save(c.copy(selected = line.id)) }) {
                                    Text(line.name, style = MaterialTheme.typography.titleMedium)
                                }
                                IconButton(onClick = { editing = line; editor = true }, enabled = session.phase !in listOf("connecting", "stopping")) { Icon(Icons.Default.Edit, "编辑线路") }
                                IconButton(onClick = {
                                    val rest = c.lines.filter { it.id != line.id }; save(c.copy(lines = rest, selected = if (c.selected == line.id) rest.firstOrNull()?.id.orEmpty() else c.selected))
                                }, enabled = session.phase == "off" || session.lineId != line.id) { Icon(Icons.Default.DeleteOutline, "删除线路") }
                            }
                            if (session.phase == "on" && session.lineId == line.id) Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(session.latency?.let { "$it ms" } ?: "已连接", Modifier.weight(1f))
                                TextButton(onClick = { send("latency") }, enabled = !session.busy) { Text(if (session.busy) "正在测试…" else "测试延迟") }
                            }
                        } }
                    }
                }
            }
            1 -> AppsPage(c, saveFrame) { save(it) }
            2 -> RulesPage(c, saveFrame, { save(it) }, ::tell, {
                if (session.phase == "on") send("rules") else tell("请先连接线路再更新规则")
            })
            3 -> SettingsPage(c, saveFrame, { save(it) }, ::tell) { showLogs = true }
        }
        if (editor) LineEditor(editing, { editor = false }, { line ->
            val checked = line.checked()
            val lines = if (editing == null) c.lines + checked else c.lines.map { if (it.id == checked.id) checked else it }
            save(c.copy(lines = lines, selected = c.selected.ifEmpty { checked.id })) { editor = false }
        })
    }
    @Composable private fun AppsPage(c: AppConfig, frame: SavePageFrame, save: (AppConfig) -> Unit) {
        var query by remember { mutableStateOf("") }; var system by remember { mutableStateOf(false) }
        data class App(val id: String, val title: String, val system: Boolean, val icon: androidx.compose.ui.graphics.ImageBitmap)
        var apps by remember { mutableStateOf<List<App>?>(null) }
        var loadFailed by remember { mutableStateOf(false) }
        LaunchedEffect(Unit) {
            try {
                apps = withContext(Dispatchers.IO) {
                    packageManager.getInstalledApplications(PackageManager.ApplicationInfoFlags.of(0))
                        .filter { it.packageName != packageName }
                        .mapNotNull { info ->
                            runCatching {
                                App(
                                    info.packageName,
                                    packageManager.getApplicationLabel(info).toString(),
                                    info.flags and ApplicationInfo.FLAG_SYSTEM != 0,
                                    packageManager.getApplicationIcon(info).toBitmap(48, 48).asImageBitmap()
                                )
                            }.getOrNull()
                        }
                        .sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.title })
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                loadFailed = true
            }
        }
        var mode by remember(c.appMode) { mutableStateOf(c.appMode) }
        var selected by remember(c.packages) { mutableStateOf(c.packages) }
        val orderedApps = remember(apps, c.packages) {
            // 草稿勾选不改变位置，保存后再按新名单排序。
            apps.orEmpty().sortedBy { it.id !in c.packages }
        }
        val visibleApps = remember(orderedApps, system, query) {
            orderedApps.filter { (system || !it.system) && (it.title.contains(query, true) || it.id.contains(query, true)) }
        }
        frame({ save(c.copy(appMode = mode, packages = selected)) }) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(16.dp)) {
                item { Choice("分应用模式", mode, listOf("all" to "全部应用", "include" to "仅代理所选应用", "exclude" to "绕过所选应用")) { mode = it } }
                item { Text("未进入 VPN 的应用直接使用系统网络；进入 VPN 后仍按分流规则处理。", style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(vertical = 10.dp)) }
                item { Field("搜索应用名称或包名", query, { query = it }); Toggle("显示系统应用", system) { system = it }; Text("已选择 ${selected.size} 个应用") }
                when {
                    loadFailed -> item {
                        Text("无法加载应用列表，请重新进入此页面。", color = MaterialTheme.colorScheme.error)
                    }
                    apps == null -> item {
                        Column(
                            Modifier.fillMaxWidth().padding(vertical = 32.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            CircularProgressIndicator()
                            Text("正在加载应用列表…", style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                items(visibleApps, key = { it.id }) { app ->
                    Row(Modifier.fillMaxWidth().clickable(enabled = mode != "all") { selected = if (app.id in selected) selected - app.id else selected + app.id }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = app.id in selected, enabled = mode != "all", onCheckedChange = { checked -> selected = if (checked) selected + app.id else selected - app.id })
                        Image(app.icon, contentDescription = null, modifier = Modifier.size(36.dp).padding(end = 8.dp))
                        Column { Text(app.title); Text(app.id, style = MaterialTheme.typography.bodySmall) }
                    }
                }
            }
        }
    }
}

@Composable fun Field(label: String, value: String, change: (String) -> Unit, multiline: Boolean = false, password: Boolean = false, numeric: Boolean = false) {
    var visible by remember { mutableStateOf(false) }
    OutlinedTextField(value = value, onValueChange = change, label = { Text(label) }, modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        singleLine = !multiline, minLines = if (multiline) 3 else 1,
        visualTransformation = if (password && !visible) PasswordVisualTransformation() else VisualTransformation.None,
        keyboardOptions = KeyboardOptions(keyboardType = if (numeric) KeyboardType.Number else if (password) KeyboardType.Password else KeyboardType.Text),
        trailingIcon = if (password) { { IconButton(onClick = { visible = !visible }) { Icon(if (visible) Icons.Default.Visibility else Icons.Default.VisibilityOff, if (visible) "隐藏密码" else "显示密码") } } } else null)
}
@Composable fun Toggle(title: String, value: Boolean, change: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) { Text(title, Modifier.weight(1f)); Switch(value, change) }
}
@Composable fun Choice(title: String, value: String, choices: List<Pair<String, String>>, change: (String) -> Unit) {
    var menu by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth().padding(vertical = 5.dp)) {
        OutlinedButton(onClick = { menu = true }, modifier = Modifier.fillMaxWidth()) { Text("$title：${choices.firstOrNull { it.first == value }?.second.orEmpty()}") }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) { choices.forEach { (key, text) -> DropdownMenuItem(text = { Text(text) }, onClick = { menu = false; change(key) }) } }
    }
}
