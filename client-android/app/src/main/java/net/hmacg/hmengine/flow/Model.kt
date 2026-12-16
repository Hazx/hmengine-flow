package net.hmacg.hmengine.flow

import org.json.JSONArray
import org.json.JSONObject
import java.net.IDN
import java.net.InetAddress
import java.security.cert.CertificateFactory
import java.util.UUID

private const val defaultDnsAddress = "223.5.5.5"

data class Line(val id: String = UUID.randomUUID().toString(), val name: String = "", val host: String = "",
    val port: Int = 8443, val password: String = "", val sni: String = "", val trust: String = "certificate",
    val certificate: String = "", val pin: String = "", val remoteDns: String = "", val allowIPv6: Boolean = false) {
    fun checked(): Line {
        require(name.isNotBlank() && name.length <= 80) { "线路名称须为 1～80 个字符" }
        require(port in 1..65535) { "服务端口须为 1～65535" }
        require(password.isNotEmpty() && password.length <= 4096) { "请填写服务密码" }
        require(trust in listOf("certificate", "system", "pin")) { "证书信任方式无效" }
        if (trust == "certificate") Certificates.checked(certificate)
        if (trust == "pin") require(runCatching { java.util.Base64.getDecoder().decode(pin).size == 32 }.getOrDefault(false)) { "公钥指纹须为 Base64 SHA-256 SPKI" }
        val dns = remoteDns.trim()
        return copy(host = address(host), sni = address(sni.ifBlank { host }),
            remoteDns = if (dns.isEmpty()) "" else dnsAddress(dns))
    }
    fun json() = JSONObject().put("id", id).put("name", name).put("host", host).put("port", port)
        .put("password", password).put("sni", sni).put("trust", trust).put("certificate", certificate).put("pin", pin)
        .put("remoteDns", remoteDns).put("allowIPv6", allowIPv6)
    companion object {
        fun parse(o: JSONObject) = Line(o.getString("id"), o.getString("name"), o.getString("host"), o.getInt("port"),
            o.getString("password"), o.optString("sni"), o.optString("trust", "certificate"), o.optString("certificate"),
            o.optString("pin"), o.optString("remoteDns"), o.optBoolean("allowIPv6", false)).checked()
    }

    internal fun checkedRemoteDns(): String {
        val dns = dnsAddress(remoteDns.ifBlank { defaultDnsAddress })
        if (!allowIPv6 && ':' in dns) throw ConnectionException(ConnectionFailure.REMOTE_DNS_IPV6)
        return dns
    }
}
object Certificates {
    const val LIMIT = 128 * 1024
    fun checked(pem: String): String {
        require(pem.toByteArray().size in 1..LIMIT && !pem.contains("PRIVATE KEY")) { "请导入 PEM 格式的服务器证书，最大 128KB" }
        require(pem.contains("-----BEGIN CERTIFICATE-----")) { "证书须为 PEM 格式" }
        require(CertificateFactory.getInstance("X.509").generateCertificates(pem.byteInputStream()).isNotEmpty()) { "服务器证书无效" }
        return pem
    }
}
object ApplicationRouting {
    fun selected(mode: String, requested: Set<String>, installed: Set<String>, own: String): Set<String> {
        require(mode in listOf("all", "include", "exclude")) { "分应用模式无效" }
        val packages = requested.intersect(installed) - own
        if (mode == "include") require(packages.isNotEmpty()) { "至少选择一个已安装应用" }
        return if (mode == "all") emptySet() else packages
    }
}
fun address(text: String): String {
    val s = text.trim()
    require(s.isNotEmpty() && s.length <= 253 && s.none { it.isWhitespace() || it.code < 32 }) { "地址不能为空或含空白字符" }
    if (s.contains(':')) { require(s.matches(Regex("[0-9A-Fa-f:.]+")) && runCatching { InetAddress.getByName(s) is java.net.Inet6Address }.getOrDefault(false)) { "IPv6 地址无效" }; return s }
    val name = IDN.toASCII(s.lowercase())
    require(name.split('.').all { it.matches(Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")) }) { "请填写域名或 IP，不包含协议、端口或路径" }
    return name
}
fun domainRule(text: String): String {
    val name = address(text.removePrefix("="))
    require(!name.contains(':') && !name.matches(Regex("[0-9]+(?:\\.[0-9]+){3}"))) { "域名绕过不能填写 IP" }
    return if (text.startsWith('=')) "=$name" else name
}
fun ipRange(text: String): String {
    val parts = text.trim().split('/')
    require(parts.size in 1..2) { "IP 范围无效" }
    val host = parts[0]
    require(host.contains(':') || host.matches(Regex("[0-9]+(?:\\.[0-9]+){3}"))) { "请填写 IP 或 CIDR" }
    val ip = InetAddress.getByName(host)
    require(host.contains(':') || host.split('.').all { (it.toIntOrNull() ?: -1) in 0..255 }) { "IPv4 地址无效" }
    val max = ip.address.size * 8
    val bits = if (parts.size == 1) max else parts[1].toIntOrNull()
    require(bits != null && bits in 0..max) { "CIDR 前缀长度无效" }
    return "$host/$bits"
}
private fun dnsAddress(text: String): String {
    val ip = text.trim()
    if (':' in ip) return address(ip)
    val parts = ip.split('.')
    require(parts.size == 4 && parts.all { it.matches(Regex("[0-9]{1,3}")) && it.toInt() <= 255 }) {
        "DNS 地址须为 IPv4 或 IPv6 地址"
    }
    return parts.joinToString(".") { it.toInt().toString() }
}
data class AppConfig(val lines: List<Line> = emptyList(), val selected: String = "", val lastConnected: String = "",
    val appMode: String = "all", val packages: Set<String> = emptySet(), val routingMode: String = "rule",
    val bypassLAN: Boolean = true, val bypassDomains: Boolean = true, val bypassIPs: Boolean = true,
    val cnDomain: Boolean = true, val cnIP: Boolean = true, val domains: List<String> = emptyList(), val ips: List<String> = emptyList(),
    val autoUpdate: Boolean = true, val updateHours: Int = 24, val updatedAt: Long = 0,
    val dns: String = defaultDnsAddress, val dnsMode: String = "udp-tcp", val logLevel: String = "warn",
    val upstreamEnabled: Boolean = false, val upstreamHost: String = "", val upstreamPort: Int = 8080,
    val upstreamUsername: String = "", val upstreamPassword: String = "") {
    internal fun restoreSelection(): AppConfig {
        val preferred = lines.firstOrNull { it.id == selected } ?: lines.firstOrNull { it.id == lastConnected }
        return copy(selected = preferred?.id ?: lines.firstOrNull()?.id.orEmpty())
    }

    fun checked(): AppConfig {
        require(lines.size <= 200 && lines.map { it.id }.distinct().size == lines.size) { "最多保存 200 条不同线路" }
        lines.forEach { require(it.id.matches(Regex("[a-f0-9-]{16,64}"))) { "线路 ID 无效" }; it.checked() }
        require(selected.isEmpty() || lines.any { it.id == selected }) { "选中线路不存在" }
        require(appMode in listOf("all", "include", "exclude")) { "分应用模式无效" }
        require(packages.size <= 10000 && packages.all { it.matches(Regex("[A-Za-z0-9_]+(?:\\.[A-Za-z0-9_]+)+")) }) { "应用包名无效" }
        require(routingMode in listOf("rule", "global") && logLevel in listOf("info", "warn", "error")) { "模式或日志级别无效" }
        dnsAddress(dns)
        require(dnsMode in listOf("udp-tcp", "tcp-udp", "udp", "tcp")) { "DNS 查询方式无效" }
        require(updateHours in 1..720 && domains.size <= 10000 && ips.size <= 10000) { "规则数量或更新间隔无效" }
        domains.forEach { domainRule(it) }; ips.forEach(::ipRange)
        if (upstreamEnabled) {
            address(upstreamHost); require(upstreamPort in 1..65535) { "上游代理端口无效" }
            require(upstreamUsername.none { it in ":\r\n" } && upstreamPassword.none { it in "\r\n" }) { "上游认证不能包含换行，用户名不能包含冒号" }
        }
        return this
    }
    fun json(): JSONObject = JSONObject().apply {
        put("schema", 1); put("lines", JSONArray(lines.map { it.json() })); put("selected", selected); put("lastConnected", lastConnected)
        put("appMode", appMode); put("packages", JSONArray(packages.sorted())); put("routingMode", routingMode)
        put("bypassLAN", bypassLAN); put("bypassDomains", bypassDomains); put("bypassIPs", bypassIPs)
        put("cnDomain", cnDomain); put("cnIP", cnIP); put("domains", JSONArray(domains)); put("ips", JSONArray(ips))
        put("autoUpdate", autoUpdate); put("updateHours", updateHours); put("updatedAt", updatedAt)
        put("dns", dns); put("dnsMode", dnsMode); put("logLevel", logLevel)
        put("upstreamEnabled", upstreamEnabled); put("upstreamHost", upstreamHost); put("upstreamPort", upstreamPort)
        put("upstreamUsername", upstreamUsername); put("upstreamPassword", upstreamPassword)
    }
    companion object {
        fun parse(o: JSONObject): AppConfig {
            require(o.getInt("schema") == 1) { "配置版本无效" }
            fun strings(name: String) = o.optJSONArray(name)?.let { a -> (0 until a.length()).map { a.getString(it) } } ?: emptyList()
            val a = o.getJSONArray("lines")
            return AppConfig((0 until a.length()).map { Line.parse(a.getJSONObject(it)) }, o.optString("selected"), o.optString("lastConnected"),
                o.optString("appMode", "all"), strings("packages").toSet(), o.optString("routingMode", "rule"),
                o.optBoolean("bypassLAN", true), o.optBoolean("bypassDomains", true), o.optBoolean("bypassIPs", true),
                o.optBoolean("cnDomain", true), o.optBoolean("cnIP", true), strings("domains"), strings("ips"),
                o.optBoolean("autoUpdate", true), o.optInt("updateHours", 24), o.optLong("updatedAt"), o.optString("dns", defaultDnsAddress),
                o.optString("dnsMode", "udp-tcp"), o.optString("logLevel", "warn"), o.optBoolean("upstreamEnabled"),
                o.optString("upstreamHost"), o.optInt("upstreamPort", 8080), o.optString("upstreamUsername"), o.optString("upstreamPassword")).checked()
        }
    }
}
object CoreConfig {
    val lan = listOf("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16", "::/128", "::1/128", "fc00::/7", "fe80::/10")
    fun make(c: AppConfig, directory: String): String {
        c.checked(); val line = c.lines.firstOrNull { it.id == c.selected } ?: error("请添加并选择一条线路")
        val proxies = JSONArray()
        if (c.upstreamEnabled) proxies.put(JSONObject().put("name", "UPSTREAM").put("type", "http").put("server", c.upstreamHost)
            .put("port", c.upstreamPort).put("username", c.upstreamUsername).put("password", c.upstreamPassword))
        proxies.put(JSONObject().put("name", line.id).put("type", "anytls").put("server", line.host).put("port", line.port)
            .put("password", line.password).put("sni", line.sni.ifBlank { line.host }).put("udp", true).put("alpn", JSONArray(listOf("http/1.1")))
            .put("skip-cert-verify", false).put("hmflow-min-tls", true).put("hmflow-ipv4-only", !line.allowIPv6).apply {
                if (line.trust == "certificate") put("hmflow-root-pem", line.certificate)
                if (line.trust == "pin") put("hmflow-spki", line.pin)
                if (c.upstreamEnabled) put("dialer-proxy", "UPSTREAM")
            })
        val rules = mutableListOf<String>(); val providers = JSONObject()
        if (c.bypassLAN) {
            rules += listOf("DOMAIN,localhost,DIRECT", "DOMAIN-SUFFIX,local,DIRECT", "DOMAIN-SUFFIX,lan,DIRECT", "DOMAIN-REGEX,^[^.]+$,DIRECT")
            rules += lan.map { "${if (':' in it) "IP-CIDR6" else "IP-CIDR"},$it,DIRECT" }
        }
        if (c.bypassDomains) rules += c.domains.map { "${if (it.startsWith('=')) "DOMAIN" else "DOMAIN-SUFFIX"},${address(it.removePrefix("="))},DIRECT" }
        if (c.bypassIPs) rules += c.ips.map { "${if (':' in it) "IP-CIDR6" else "IP-CIDR"},${ipRange(it)},DIRECT" }
        if (c.routingMode == "rule") for ((enabled, name, behavior) in listOf(Triple(c.cnDomain, "cn-domain", "domain"), Triple(c.cnIP, "cn-ip", "ipcidr"))) {
            if (enabled) {
                providers.put(name, JSONObject().put("type", "file").put("behavior", behavior).put("format", "text").put("path", "$directory/rules/$name.list"))
                rules += "RULE-SET,$name,DIRECT"
            }
        }
        rules += "MATCH,FLOW"
        fun dns(ip: String, mode: String, via: String = ""): String {
            val host = if (':' in ip) "[$ip]" else ip
            val protocol = if (mode.startsWith("udp")) "udp" else "tcp"
            val proxy = if (via.isNotEmpty()) "$via&" else ""
            return "$protocol://$host:53#${proxy}hmflow-dns=$mode"
        }
        val bootstrapDns = dnsAddress(c.dns)
        val remoteDns = line.checkedRemoteDns()
        val bootstrap = if (c.upstreamEnabled && (c.upstreamHost.contains(':') || c.upstreamHost.matches(Regex("[0-9.]+")))) "UPSTREAM" else ""
        return JSONObject().put("mode", "rule").put("ipv6", true).put("log-level", if (c.logLevel == "warn") "warning" else c.logLevel)
            .put("find-process-mode", "off").put("proxies", proxies).put("rules", JSONArray(rules)).put("rule-providers", providers)
            .put("proxy-groups", JSONArray().put(JSONObject().put("name", "FLOW").put("type", "select").put("proxies", JSONArray(listOf(line.id)))))
            .put("dns", JSONObject().put("enable", true).put("ipv6", line.allowIPv6).put("enhanced-mode", "redir-host")
                .put("nameserver", JSONArray(listOf(dns(remoteDns, "udp-tcp", "FLOW"))))
                .put("default-nameserver", JSONArray(listOf(dns(bootstrapDns, c.dnsMode))))
                .put("proxy-server-nameserver", JSONArray(listOf(dns(bootstrapDns, c.dnsMode, bootstrap))))).toString()
    }
}
