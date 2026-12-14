package net.hmacg.hmengine.flow

import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.nio.file.Files

class RuleFilesTest {
    private fun scenario(test: (File, RuleFiles) -> Unit) {
        val home = Files.createTempDirectory("hmflow-rules").toFile()
        try {
            File(home, "rules").mkdir()
            for (name in listOf("cn-domain", "cn-ip")) File(home, "rules/$name.list").writeText("old-$name")
            test(home, RuleFiles(home))
        } finally { home.deleteRecursively() }
    }
    private fun data() = mapOf("cn-domain" to "new-domain".toByteArray(), "cn-ip" to "new-ip".toByteArray())
    @Test fun interruptedUpdateRestoresBothFiles() = scenario { home, files ->
        files.begin(data()); assertEquals("new-domain", File(home, "rules/cn-domain.list").readText())
        RuleFiles(home).recover()
        assertEquals("old-cn-domain", File(home, "rules/cn-domain.list").readText())
        assertEquals("old-cn-ip", File(home, "rules/cn-ip.list").readText())
    }
    @Test fun committedUpdateSurvivesRestart() = scenario { home, files ->
        files.begin(data()); files.commit(); RuleFiles(home).recover()
        assertEquals("new-domain", File(home, "rules/cn-domain.list").readText())
        assertFalse(File(home, ".rules-old").exists())
    }
    @Test fun incompleteDirectorySwapRestoresOriginal() = scenario { home, files ->
        File(home, ".rules-pending").writeText("1")
        assertTrue(File(home, "rules").renameTo(File(home, ".rules-old")))
        files.recover(); assertEquals("old-cn-ip", File(home, "rules/cn-ip.list").readText())
        assertThrows(IllegalArgumentException::class.java) { files.begin(mapOf("../bad" to byteArrayOf())) }
    }
}
