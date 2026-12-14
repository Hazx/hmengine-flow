package net.hmacg.hmengine.flow

import org.junit.Assert.*
import org.junit.Test

class DiagnosticsTest {
    @Test fun evictsOldEntriesByUtf8SizeIncludingNewlines() {
        val log = TemporaryLog(10)
        log.openSession()
        log.append("一") // 4 bytes with newline
        log.append("二")
        log.append("三")
        assertEquals("二\n三", log.page(0).text)
        log.append("这条记录太长")
        assertEquals("二\n三", log.page(0).text)
    }

    @Test fun keepsBackgroundLogsAndStopsRecordingAfterExit() {
        val log = TemporaryLog()
        log.openSession()
        log.append("连接失败")
        log.openSession() // Activity recreated while the task remains open.
        assertEquals("连接失败", log.page(0).text)

        log.closeSession()
        log.append("后台 VPN 事件")
        log.openSession()
        assertEquals("", log.page(0).text)

        log.append("新的连接诊断")
        log.clear()
        log.append("后续记录")
        assertEquals("后续记录", log.page(0).text)
    }

    @Test fun readsOlderPagesInChronologicalOrder() {
        val log = TemporaryLog()
        log.openSession()
        (1..5).forEach { log.append("记录 $it") }
        assertEquals(TemporaryLog.Page("记录 4\n记录 5", true), log.page(0, 2))
        assertEquals(TemporaryLog.Page("记录 2\n记录 3", true), log.page(1, 2))
        assertEquals(TemporaryLog.Page("记录 1", false), log.page(2, 2))
    }

    @Test fun mapsFailureCodesWithoutDisplayingUnderlyingExceptionText() {
        for (code in listOf("dns", "dial", "tls", "heartbeat", "tun")) {
            assertEquals(code, ConnectionFailure.fromCode(code).code)
        }
        assertEquals(ConnectionFailure.OTHER, ConnectionFailure.fromCode("raw exception"))
        val failure = runCatching {
            connectionStep(ConnectionFailure.VPN) { error("sensitive input") }
        }.exceptionOrNull()
        assertEquals(ConnectionFailure.VPN.description, failure?.message)
        assertNull(failure?.cause)
    }
}
