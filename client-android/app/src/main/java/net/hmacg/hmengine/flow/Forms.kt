package net.hmacg.hmengine.flow

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

fun portInput(value: String) = value.filter { it in '0'..'9' }.take(5).let { if ((it.toIntOrNull() ?: 0) > 65535) "65535" else it }
@Composable fun LineEditor(original: Line?, close: () -> Unit, save: (Line) -> Unit) {
    var line by remember(original) { mutableStateOf(original ?: Line()) }
    var port by remember(original) { mutableStateOf(line.port.toString()) }
    var error by remember { mutableStateOf("") }
    val context = LocalContext.current; val scope = rememberCoroutineScope()
    val file = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch {
            try {
                val certificate = withContext(Dispatchers.IO) {
                    val bytes = context.contentResolver.openInputStream(uri)?.use { it.readNBytes(Certificates.LIMIT + 1) } ?: error("无法读取文件")
                    Certificates.checked(bytes.toString(Charsets.UTF_8))
                }
                line = line.copy(certificate = certificate); error = ""
            } catch (_: Exception) { error = "证书读取失败，请选择不超过 128KB 的 PEM 证书" }
        }
    }
    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxWidth().padding(16.dp).heightIn(max = 760.dp), shape = MaterialTheme.shapes.large) {
            Column(Modifier.padding(16.dp)) {
                Text(if (original == null) "添加线路" else "编辑线路：${original.name}", style = MaterialTheme.typography.titleLarge)
                Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(vertical = 8.dp)) {
                    Field("线路名称，例如：运维链路A线", line.name, { line = line.copy(name = it) })
                    Field("服务端地址", line.host, { line = line.copy(host = it) })
                    Field("服务端口", port, { port = portInput(it) }, numeric = true)
                    Field("远端 DNS（选填，默认 223.5.5.5）", line.remoteDns, { line = line.copy(remoteDns = it) })
                    Toggle("允许 IPv6 解析和连接", line.allowIPv6) { line = line.copy(allowIPv6 = it) }
                    if (!line.allowIPv6 && ':' in line.remoteDns) {
                        Text("关闭 IPv6 时，请将远端 DNS 改为 IPv4 地址", color = MaterialTheme.colorScheme.error,
                            style = MaterialTheme.typography.bodySmall)
                    }
                    Field("服务密码", line.password, { line = line.copy(password = it) }, password = true)
                    Field("TLS 服务端名称", line.sni, { line = line.copy(sni = it) })
                    Choice("服务端身份验证", line.trust, listOf("certificate" to "服务器证书", "system" to "系统信任", "pin" to "固定公钥指纹")) { line = line.copy(trust = it) }
                    if (line.trust == "certificate") {
                        TextButton(onClick = { file.launch(arrayOf("*/*")) }) { Text("选择证书文件") }
                        Field("服务器证书（PEM 文本）", line.certificate, { line = line.copy(certificate = it) }, multiline = true)
                    }
                    if (line.trust == "pin") { Field("SHA-256 SPKI（Base64）", line.pin, { line = line.copy(pin = it) }); Text("仅验证公钥，不校验证书链、名称及有效期。", style = MaterialTheme.typography.bodySmall) }
                    if (error.isNotEmpty()) Text(error, color = MaterialTheme.colorScheme.error)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = close) { Text("取消") }
                    Button(onClick = {
                        try {
                            val checked = line.copy(port = port.toIntOrNull() ?: 0).checked()
                            checked.checkedRemoteDns()
                            save(checked)
                        } catch (e: Exception) {
                            error = e.message ?: "线路配置无效"
                        }
                    }) { Text("保存线路") }
                }
            }
        }
    }
}
@Composable
internal fun RulesPage(c: AppConfig, frame: SavePageFrame, save: (AppConfig) -> Unit, reportError: (String) -> Unit, update: () -> Unit) {
    var draft by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c) }
    var domains by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c.domains.joinToString("\n")) }
    var ips by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c.ips.joinToString("\n")) }
    var hours by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c.updateHours.toString()) }
    frame({
        try {
            val next = draft.copy(
                lastConnected = c.lastConnected,
                updatedAt = c.updatedAt,
                domains = domains.lines().map(String::trim).filter(String::isNotEmpty).distinct(),
                ips = ips.lines().map(String::trim).filter(String::isNotEmpty).distinct(),
                updateHours = hours.toIntOrNull() ?: 0
            ).checked()
            save(next)
        } catch (e: Exception) {
            reportError(e.message ?: "规则配置无效")
        }
    }) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
            Choice("分流模式", draft.routingMode, listOf("rule" to "规则模式", "global" to "全局模式")) { draft = draft.copy(routingMode = it) }
            Toggle("绕过局域网", draft.bypassLAN) { draft = draft.copy(bypassLAN = it) }
            Toggle("绕过中国大陆域名", draft.cnDomain) { draft = draft.copy(cnDomain = it) }
            Toggle("绕过中国大陆 IP", draft.cnIP) { draft = draft.copy(cnIP = it) }
            Toggle("启用自定义域名绕过", draft.bypassDomains) { draft = draft.copy(bypassDomains = it) }
            Toggle("启用自定义 IP 范围绕过", draft.bypassIPs) { draft = draft.copy(bypassIPs = it) }
            Field("自定义域名绕过", domains, { domains = it }, multiline = true)
            Text("每行一条，普通域名包含子域名，前缀 = 仅精确匹配。", style = MaterialTheme.typography.bodySmall)
            Field("自定义 IP 范围绕过", ips, { ips = it }, multiline = true)
            Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Row(Modifier.weight(1f)) { Text("自动更新规则", Modifier.weight(1f)); Switch(draft.autoUpdate, { draft = draft.copy(autoUpdate = it) }) }
                TextButton(onClick = update) { Text("立即更新") }
            }
            Field("更新间隔（小时）", hours, { hours = it.filter(Char::isDigit).take(3) }, numeric = true)
            if (c.updatedAt > 0) Text("上次更新：${java.text.DateFormat.getDateTimeInstance().format(java.util.Date(c.updatedAt))}", style = MaterialTheme.typography.bodySmall)
            Text("全局模式保留局域网和自定义绕过。应用未进入 VPN 时，以上规则不处理其连接。", style = MaterialTheme.typography.bodySmall)
        }
    }
}

@Composable
internal fun SettingsPage(
    c: AppConfig,
    frame: SavePageFrame,
    save: (AppConfig) -> Unit,
    reportError: (String) -> Unit,
    showLogs: () -> Unit
) {
    var draft by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c) }; var port by remember(c.copy(lastConnected = "", updatedAt = 0)) { mutableStateOf(c.upstreamPort.toString()) }
    frame({
        try {
            save(draft.copy(lastConnected = c.lastConnected, updatedAt = c.updatedAt, upstreamPort = port.toIntOrNull() ?: 0).checked())
        } catch (e: Exception) {
            reportError(e.message ?: "设置无效")
        }
    }) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
            Text("本机设置", style = MaterialTheme.typography.titleLarge)
            Field("引导 DNS 地址", draft.dns, { draft = draft.copy(dns = it) })
            Choice("引导 DNS 查询方式", draft.dnsMode, listOf("udp-tcp" to "优先UDP+备用TCP", "tcp-udp" to "优先TCP+备用UDP", "udp" to "仅UDP", "tcp" to "仅TCP")) { draft = draft.copy(dnsMode = it) }
            Choice("日志级别", draft.logLevel, listOf("info" to "info", "warn" to "warn", "error" to "error")) { draft = draft.copy(logLevel = it) }
            Toggle("通过上游 HTTP 正向代理连接", draft.upstreamEnabled) { draft = draft.copy(upstreamEnabled = it) }
            if (draft.upstreamEnabled) {
                Field("上游代理地址", draft.upstreamHost, { draft = draft.copy(upstreamHost = it) })
                Field("上游代理端口", port, { port = portInput(it) }, numeric = true)
                Field("上游代理用户名", draft.upstreamUsername, { draft = draft.copy(upstreamUsername = it) })
                Field("上游代理密码", draft.upstreamPassword, { draft = draft.copy(upstreamPassword = it) }, password = true)
                Text("所有线路共用。仅可通过上游联网时，优先填写上游代理 IP，避免依赖本机域名引导解析。", style = MaterialTheme.typography.bodySmall)
            }
            OutlinedButton(onClick = showLogs, modifier = Modifier.padding(top = 12.dp)) { Text("查看日志") }
            Text("版本 ${BuildConfig.VERSION_NAME}", modifier = Modifier.padding(vertical = 12.dp))
        }
    }
}
