'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const api = {};
for (const name of ['state','connections','save','reorderLines','clipboardLineAvailable','copyLine','importClipboardLine','start','stop','restart','select','mode','latency','updateRules','importCertificate','newID','openLogDirectory','clearLogs']) {
  api[name] = async value => { const result = await ipcRenderer.invoke(`flow:${name}`, value); if (!result.ok) throw new Error(result.error); return result.value; };
}
api.onState = callback => ipcRenderer.on('flow:state', (_event, state) => callback(state));
api.onLog = callback => ipcRenderer.on('flow:log', (_event, line) => callback(line));

api.onNotice = callback => ipcRenderer.on('flow:notice', (_event, notice) => callback(notice));
contextBridge.exposeInMainWorld('flow', api);
