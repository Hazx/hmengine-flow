package net.hmacg.hmengine.flow

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LogWindow(close: () -> Unit) {
    val revision by Diagnostics.log.revision.collectAsStateWithLifecycle()
    var pagesBack by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val page by produceState<ConnectionLog.Page?>(null, revision, pagesBack) {
        value = withContext(Dispatchers.IO) { Diagnostics.log.page(pagesBack) }
    }

    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Scaffold(topBar = {
            TopAppBar(title = { Text("日志") },
                navigationIcon = { TextButton(onClick = close) { Text("关闭") } },
                actions = {
                    TextButton(onClick = {
                        scope.launch {
                            withContext(Dispatchers.IO) { Diagnostics.log.clear() }
                            pagesBack = 0
                        }
                    }) { Text("清除日志") }
                })
        }) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp)) {
                val current = page
                if (current?.previousRun == true) {
                    Surface(
                        modifier = Modifier.fillMaxWidth().padding(bottom = 8.dp),
                        color = MaterialTheme.colorScheme.tertiaryContainer,
                        contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
                        shape = MaterialTheme.shapes.medium,
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text("上一次运行的日志", style = MaterialTheme.typography.titleMedium)
                            Text("首次点击「连接」时将清空这些日志，并记录新的连接过程。")
                        }
                    }
                }
                if (current?.storageError == true) {
                    Text("无法更新日志文件，请检查应用存储。", color = MaterialTheme.colorScheme.error)
                }
                if (current?.hasOlder == true || pagesBack > 0) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(enabled = current?.hasOlder == true, onClick = { pagesBack++ }) { Text("较早日志") }
                        TextButton(enabled = pagesBack > 0, onClick = { pagesBack-- }) { Text("较新日志") }
                    }
                }
                if (current == null) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                } else if (current.text.isEmpty()) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("暂无日志") }
                } else {
                    val entries = remember(current.text) { current.text.split('\n') }
                    key(pagesBack) {
                        SelectionContainer {
                            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                                entries.forEachIndexed { index, entry ->
                                    if (index > 0) {
                                        // Compose joins selected text nodes directly. Keep one selectable newline.
                                        Text("\n", Modifier.fillMaxWidth().height(6.dp), fontSize = 1.sp, lineHeight = 1.sp)
                                    }
                                    Text(entry, Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
