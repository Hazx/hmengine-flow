package net.hmacg.hmengine.flow

import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ModelTest {
    private fun line() = Line(name = "运维链路A线", host = "example.com", password = "服务密码😀", trust = "system").checked()
    @Test fun settingsRoundTrip() {
        val l=line(); val c=AppConfig(lines=listOf(l),selected=l.id,lastConnected=l.id,appMode="include",packages=setOf("com.example.browser"))
        assertEquals(c,AppConfig.parse(c.json()));assertEquals("warn",c.logLevel);assertEquals("udp-tcp",c.dnsMode)
    }
    @Test fun restoresLastSelectionEvenWhenAnotherLineWasLastConnected() {
        val connected = line()
        val selected = line()
        val config = AppConfig(lines = listOf(connected, selected), selected = selected.id, lastConnected = connected.id)
        assertEquals(selected.id, AppConfig.parse(config.json()).restoreSelection().selected)
        assertEquals(connected.id, config.copy(selected = "").restoreSelection().selected)
        assertEquals(connected.id, config.copy(lines = listOf(connected)).restoreSelection().selected)
        assertEquals(selected.id, AppConfig(lines = listOf(selected)).restoreSelection().selected)
        assertEquals("", AppConfig().restoreSelection().selected)
    }
    @Test fun portsAndNamesAreValidated() {
        for (port in listOf(0,65536,-1)) assertThrows(IllegalArgumentException::class.java) { line().copy(port=port).checked() }
        assertEquals(65535,line().copy(port=65535).checked().port)
        assertThrows(IllegalArgumentException::class.java) { line().copy(host="https://example.com").checked() }
        assertThrows(IllegalArgumentException::class.java) { line().copy(password="").checked() }
        assertEquals("example.com",line().copy(host="EXAMPLE.COM").checked().host)
    }
    @Test fun proxyConfigurationPreservesProtocolAndRuleOrder() {
        val l=line();val c=AppConfig(lines=listOf(l),selected=l.id,domains=listOf("example.org","=exact.org"),ips=listOf("203.0.113.0/24"))
        val o=JSONObject(CoreConfig.make(c,"/private"));val proxy=o.getJSONArray("proxies").getJSONObject(0)
        assertEquals("http/1.1",proxy.getJSONArray("alpn").getString(0));assertTrue(proxy.getBoolean("udp"));assertFalse(proxy.getBoolean("skip-cert-verify"))
        assertTrue(proxy.getBoolean("hmflow-min-tls"));assertFalse(o.has("external-controller"));assertFalse(o.has("mixed-port"))
        assertEquals("warning",o.getString("log-level"))
        val rules=o.getJSONArray("rules").let { a -> (0 until a.length()).map { a.getString(it) } }
        assertTrue(rules.indexOf("DOMAIN-SUFFIX,example.org,DIRECT")<rules.indexOf("RULE-SET,cn-domain,DIRECT"))
        assertEquals("MATCH,FLOW",rules.last());assertTrue(rules.contains("DOMAIN,exact.org,DIRECT"))
        assertFalse(JSONObject(CoreConfig.make(c.copy(routingMode="global"),"/private")).getJSONObject("rule-providers").has("cn-ip"))
    }
    @Test fun dnsModesAndUpstreamKeepExpectedPaths() {
        val l=line().copy(remoteDns="8.8.8.8")
        for (mode in listOf("udp-tcp","tcp-udp","udp","tcp")) {
            val c=AppConfig(lines=listOf(l),selected=l.id,dns="2001:4860:4860::8888",dnsMode=mode,upstreamEnabled=true,upstreamHost="127.0.0.1")
            val o=JSONObject(CoreConfig.make(c,"/private"));assertEquals("UPSTREAM",o.getJSONArray("proxies").getJSONObject(1).getString("dialer-proxy"))
            val dns = o.getJSONObject("dns")
            val protocol = if (mode.startsWith("udp")) "udp" else "tcp"
            val bootstrap = "$protocol://[2001:4860:4860::8888]:53"
            assertEquals("udp://8.8.8.8:53#FLOW&hmflow-dns=udp-tcp", dns.getJSONArray("nameserver").getString(0))
            assertEquals("$bootstrap#UPSTREAM&hmflow-dns=$mode", dns.getJSONArray("proxy-server-nameserver").getString(0))
            assertEquals("$bootstrap#hmflow-dns=$mode", dns.getJSONArray("default-nameserver").getString(0))
        }
    }
    @Test fun legacyLinesDefaultToRemoteDnsAndEachLineKeepsItsOwnAddress() {
        val first = line().copy(remoteDns = "8.8.8.8")
        val second = line().copy(remoteDns = "2606:4700:4700::1111", allowIPv6 = true)
        val settings = AppConfig(lines = listOf(first, second), selected = first.id, dns = "9.9.9.9", dnsMode = "tcp")
        assertEquals(settings, AppConfig.parse(settings.json()))
        val legacy = settings.json().apply { getJSONArray("lines").getJSONObject(0).remove("remoteDns") }
        val restored = AppConfig.parse(legacy)
        assertEquals("9.9.9.9", restored.dns)
        assertEquals("", restored.lines.first().remoteDns)
        fun remote(c: AppConfig) = JSONObject(CoreConfig.make(c, "/private"))
            .getJSONObject("dns").getJSONArray("nameserver").getString(0)
        assertEquals("udp://223.5.5.5:53#FLOW&hmflow-dns=udp-tcp", remote(restored))
        assertEquals("udp://8.8.8.8:53#FLOW&hmflow-dns=udp-tcp", remote(settings))
        assertEquals("udp://[2606:4700:4700::1111]:53#FLOW&hmflow-dns=udp-tcp", remote(settings.copy(selected = second.id)))
        for (invalid in listOf("dns.example.com", "8.8.8.8/32", "8.8.8.256", "8.8.8.8:53")) {
            assertThrows(IllegalArgumentException::class.java) { first.copy(remoteDns = invalid).checked() }
        }
    }
    @Test fun ipv6IsOptInPerLineAndDoesNotChangeBootstrapDns() {
        val v4 = line()
        val v6 = line().copy(allowIPv6 = true, remoteDns = "2606:4700:4700::1111")
        val settings = AppConfig(lines = listOf(v4, v6), selected = v4.id, dns = "2001:4860:4860::8888")
        val legacy = settings.json().apply { getJSONArray("lines").getJSONObject(0).remove("allowIPv6") }
        assertFalse(AppConfig.parse(legacy).lines.first().allowIPv6)
        val off = JSONObject(CoreConfig.make(settings, "/private"))
        val on = JSONObject(CoreConfig.make(settings.copy(selected = v6.id), "/private"))
        assertTrue(off.getBoolean("ipv6"))
        assertFalse(off.getJSONObject("dns").getBoolean("ipv6"))
        assertTrue(on.getJSONObject("dns").getBoolean("ipv6"))
        assertTrue(off.getJSONArray("proxies").getJSONObject(0).getBoolean("hmflow-ipv4-only"))
        assertFalse(on.getJSONArray("proxies").getJSONObject(0).getBoolean("hmflow-ipv4-only"))
        assertEquals(off.getJSONObject("dns").getJSONArray("proxy-server-nameserver").toString(),
            on.getJSONObject("dns").getJSONArray("proxy-server-nameserver").toString())
        val incompatible = settings.copy(lines = listOf(v6.copy(allowIPv6 = false)), selected = v6.id)
        assertEquals(ConnectionFailure.REMOTE_DNS_IPV6,
            assertThrows(ConnectionException::class.java) { CoreConfig.make(incompatible, "/private") }.failure)
    }
    @Test fun editingInactiveLinesDoesNotChangeRunningCoreConfiguration() {
        val current=line();val c=AppConfig(lines=listOf(current),selected=current.id)
        val extra=line().copy(name="另一条线路",password="another-password")
        assertEquals(CoreConfig.make(c,"/private"),CoreConfig.make(c.copy(lines=c.lines+extra),"/private"))
        assertEquals(CoreConfig.make(c,"/private"),CoreConfig.make(c.copy(lines=listOf(current.copy(name="新名称"))),"/private"))
    }
    @Test fun certificatesAndRangesRejectInvalidInput() {
        val pem=javaClass.getResourceAsStream("/server.pem")!!.bufferedReader().use { it.readText() }
        assertEquals(pem,Certificates.checked(pem))
        assertEquals("certificate",line().copy(trust="certificate",certificate=pem).checked().trust)
        assertThrows(Exception::class.java) { Certificates.checked("not a certificate") }
        assertThrows(Exception::class.java) { Certificates.checked("-----BEGIN PRIVATE KEY-----") }
        assertThrows(Exception::class.java) { line().copy(trust="pin",pin="bad").checked() }
        assertEquals("192.0.2.3/32",ipRange("192.0.2.3"));assertEquals("2001:db8::/32",ipRange("2001:db8::/32"))
        for (value in listOf("example.com/24","192.0.2.1/33","2001:db8::/129","999.0.0.1")) assertThrows(Exception::class.java) { ipRange(value) }
    }
    @Test fun applicationSelectionDoesNotBroadenEmptyWhitelist() {
        val installed = setOf("com.example.browser", "com.example.mail", "net.hmacg.hmengine.flow")
        assertThrows(IllegalArgumentException::class.java) { ApplicationRouting.selected("include", emptySet(), installed, "net.hmacg.hmengine.flow") }
        assertThrows(IllegalArgumentException::class.java) { ApplicationRouting.selected("include", setOf("com.removed.app"), installed, "net.hmacg.hmengine.flow") }
        assertEquals(setOf("com.example.browser"), ApplicationRouting.selected("include", setOf("com.example.browser", "net.hmacg.hmengine.flow"), installed, "net.hmacg.hmengine.flow"))
        assertEquals(emptySet<String>(), ApplicationRouting.selected("all", setOf("com.example.mail"), installed, "net.hmacg.hmengine.flow"))
        assertEquals(setOf("com.example.mail"), ApplicationRouting.selected("exclude", setOf("com.example.mail", "com.removed.app"), installed, "net.hmacg.hmengine.flow"))
    }
}
