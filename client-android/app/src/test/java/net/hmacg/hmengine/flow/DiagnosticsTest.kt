package net.hmacg.hmengine.flow

import org.junit.Assert.*
import org.junit.Test
import org.junit.Rule
import org.junit.rules.TemporaryFolder

class DiagnosticsTest {
    @get:Rule val directory = TemporaryFolder()
    private fun logFile() = directory.root.resolve("connection.log")

    @Test fun evictsOldEntriesByUtf8SizeIncludingNewlines() {
        val file = logFile()
        val log = ConnectionLog(file, 10)
        log.openSession()
        log.beginConnection()
        log.append("一") // 4 bytes with newline
        log.append("二")
        log.append("三")
        assertEquals("二\n三", log.page(0).text)
        log.append("这条记录太长")
        assertEquals("二\n三", log.page(0).text)
        assertEquals(8L, file.length())
        assertEquals("二\n三", ConnectionLog(file, 10).page(0).text)
    }

    @Test fun preservesLogsAcrossProcessRestartUntilFirstConnection() {
        val file = logFile()
        val log = ConnectionLog(file)
        log.openSession()
        log.beginConnection()
        log.append("连接失败")
        log.openSession() // Activity recreated while the task remains open.
        log.beginConnection()
        assertEquals(ConnectionLog.Page("连接失败"), log.page(0))

        val reopened = ConnectionLog(file) // A new process after an abrupt exit.
        reopened.openSession()
        reopened.append("后台事件")
        assertEquals(ConnectionLog.Page("连接失败", previousRun = true), reopened.page(0))
        reopened.beginConnection()
        reopened.append("未获得系统 VPN 授权")
        reopened.beginConnection()
        reopened.append("后续连接诊断")
        assertEquals(ConnectionLog.Page("未获得系统代理授权\n后续连接诊断"), reopened.page(0))
    }

    @Test fun usesProxyWordingInNewAndHistoricalLogs() {
        val file = logFile()
        file.writeText("连接失败 [vpn] 无法启动 VPN，请检查 VPN 授权\n")
        val log = ConnectionLog(file)
        log.openSession()
        assertEquals(
            ConnectionLog.Page("连接失败 [vpn] 无法启动代理，请检查代理授权", previousRun = true),
            log.page(0),
        )
        log.beginConnection()
        log.append("[info] VPN 已连接")
        assertEquals("[info] 代理已连接\n", file.readText())
        assertEquals("[info] 代理已连接", log.page(0).text)
    }

    @Test fun marksHistoryAfterTaskExitAndAllowsManualClear() {
        val file = logFile()
        val log = ConnectionLog(file)
        log.openSession()
        log.beginConnection()
        log.append("连接诊断")
        log.closeSession()
        log.append("后台 VPN 事件")
        log.openSession()
        assertEquals(ConnectionLog.Page("连接诊断", previousRun = true), log.page(0))

        log.clear()
        assertEquals(ConnectionLog.Page(), log.page(0))
        assertFalse(file.exists())
        log.beginConnection()
        log.append("新日志")
        log.clear()
        log.append("后续记录")
        assertEquals(ConnectionLog.Page("后续记录"), log.page(0))
    }

    @Test fun readsOlderPagesInChronologicalOrder() {
        val log = ConnectionLog(logFile())
        log.openSession()
        log.beginConnection()
        (1..5).forEach { log.append("记录 $it") }
        assertEquals(ConnectionLog.Page("记录 4\n记录 5", true), log.page(0, 2))
        assertEquals(ConnectionLog.Page("记录 2\n记录 3", true), log.page(1, 2))
        assertEquals(ConnectionLog.Page("记录 1"), log.page(2, 2))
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
