package net.hmacg.hmengine.flow

import java.io.File
import java.io.FileOutputStream

/** 两个集合使用同一个持久化事务；进程中断后恢复原集合。 */
class RuleFiles(private val home: File) {
    private val current = File(home, "rules")
    private val backup = File(home, ".rules-old")
    private val staging = File(home, ".rules-new")
    private val pending = File(home, ".rules-pending")
    fun recover() {
        if (pending.exists() && backup.exists()) {
            check(!current.exists() || current.deleteRecursively()) { "无法恢复规则目录" }
            check(backup.renameTo(current)) { "无法恢复规则备份" }
        }
        check(!pending.exists() || pending.delete())
        check(!staging.exists() || staging.deleteRecursively())
        check(!backup.exists() || backup.deleteRecursively())
    }
    fun begin(data: Map<String, ByteArray>) {
        require(data.keys == setOf("cn-domain", "cn-ip"))
        recover(); check(current.isDirectory); check(staging.mkdir())
        for ((name, bytes) in data) FileOutputStream(File(staging, "$name.list")).use { it.write(bytes); it.fd.sync() }
        FileOutputStream(pending).use { it.write(1); it.fd.sync() }
        check(current.renameTo(backup)) { "无法备份原规则" }
        check(staging.renameTo(current)) { "无法提交新规则" }
    }
    fun commit() {
        check(pending.delete()) { "无法提交规则事务" }
        backup.deleteRecursively()
    }
}
