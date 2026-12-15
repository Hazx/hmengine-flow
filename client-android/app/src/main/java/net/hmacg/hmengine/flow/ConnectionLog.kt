package net.hmacg.hmengine.flow

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

private val vpnLogTerm = Regex("""(?:(?<=\p{IsHan}) )?VPN(?: (?=\p{IsHan}))?""")

internal class ConnectionLog(private val file: File, private val limit: Int = 20_000_000) {
    private data class Entry(val text: String, val bytes: Int)
    data class Page(
        val text: String = "",
        val hasOlder: Boolean = false,
        val previousRun: Boolean = false,
        val storageError: Boolean = false,
    )

    private val temporary = file.resolveSibling(file.name + ".tmp")
    private val entries = ArrayDeque<Entry>()
    private var bytes = 0
    private var loaded = false
    private var storageError = false
    private var sessionOpen = false
    private var awaitingFirstConnection = true
    private val changes = MutableStateFlow(0L)
    val revision = changes.asStateFlow()

    @Synchronized fun openSession() {
        sessionOpen = true
    }

    @Synchronized fun closeSession() {
        sessionOpen = false
        awaitingFirstConnection = true
        changes.value++
    }

    @Synchronized fun beginConnection() {
        if (!sessionOpen || !awaitingFirstConnection) return
        awaitingFirstConnection = false
        clear()
    }

    @Synchronized fun clear() {
        entries.clear()
        bytes = 0
        loaded = true
        temporary.delete()
        persist { Files.deleteIfExists(file.toPath()) }
        changes.value++
    }

    @Synchronized fun append(text: String) {
        if (!sessionOpen || awaitingFirstConnection) return
        val line = logWording(text).replace('\r', ' ').replace('\n', ' ')
        val entry = Entry(line, utf8Size(line))
        if (entry.bytes > limit) return

        val overflow = bytes > limit - entry.bytes
        if (overflow) {
            // Leave room for future appends so a full log needs fewer rewrites.
            val headroom = minOf(limit / 8, limit - entry.bytes)
            trimTo(limit - entry.bytes - headroom)
        }
        entries.addLast(entry)
        bytes += entry.bytes
        val rewrite = overflow || storageError
        persist {
            if (rewrite) writeSnapshot() else file.appendText(line + "\n", Charsets.UTF_8)
        }
        changes.value++
    }

    @Synchronized fun page(pagesBack: Int, pageSize: Int = 128): Page {
        load()
        val end = (entries.size.toLong() - pagesBack.toLong() * pageSize).coerceAtLeast(0).toInt()
        val start = (end - pageSize).coerceAtLeast(0)
        return Page(
            logWording((start until end).joinToString("\n") { entries[it].text }),
            start > 0,
            awaitingFirstConnection && entries.isNotEmpty(),
            storageError,
        )
    }

    private fun load() {
        if (loaded) return
        loaded = true
        temporary.delete()
        if (!file.exists()) return
        persist {
            file.useLines(Charsets.UTF_8) { lines ->
                lines.forEach { line ->
                    val size = utf8Size(line)
                    if (size <= limit) {
                        trimTo(limit - size)
                        entries.addLast(Entry(line, size))
                        bytes += size
                    }
                }
            }
        }
    }

    private fun trimTo(maximum: Int) {
        while (bytes > maximum) bytes -= entries.removeFirst().bytes
    }

    private fun writeSnapshot() {
        try {
            temporary.bufferedWriter(Charsets.UTF_8).use { output ->
                entries.forEach { entry ->
                    output.write(entry.text)
                    output.write("\n")
                }
            }
            Files.move(temporary.toPath(), file.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            temporary.delete()
        }
    }

    private inline fun persist(write: () -> Unit) {
        storageError = try {
            write()
            false
        } catch (_: IOException) {
            true
        }
    }

    private fun utf8Size(line: String) = line.toByteArray(Charsets.UTF_8).size + 1

    private fun logWording(text: String) = vpnLogTerm.replace(text, "代理")
}
