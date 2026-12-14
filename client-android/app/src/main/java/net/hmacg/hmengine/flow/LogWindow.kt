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
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LogWindow(close: () -> Unit) {
    val revision by Diagnostics.log.revision.collectAsStateWithLifecycle()
    var pagesBack by remember { mutableIntStateOf(0) }
    val page = remember(revision, pagesBack) { Diagnostics.log.page(pagesBack) }

    Dialog(onDismissRequest = close, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Scaffold(topBar = {
            TopAppBar(title = { Text("日志") },
                navigationIcon = { TextButton(onClick = close) { Text("关闭") } },
                actions = {
                    TextButton(onClick = {
                        Diagnostics.log.clear()
                        pagesBack = 0
                    }) { Text("清除日志") }
                })
        }) { padding ->
            Column(Modifier.fillMaxSize().padding(padding).padding(horizontal = 16.dp)) {
                if (page.hasOlder || pagesBack > 0) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        TextButton(enabled = page.hasOlder, onClick = { pagesBack++ }) { Text("较早日志") }
                        TextButton(enabled = pagesBack > 0, onClick = { pagesBack-- }) { Text("较新日志") }
                    }
                }
                if (page.text.isEmpty()) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Text("暂无日志") }
                } else {
                    key(pagesBack) {
                        SelectionContainer {
                            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                                Text(page.text, style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                }
            }
        }
    }
}
