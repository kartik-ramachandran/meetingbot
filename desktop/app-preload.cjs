const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktopCompanion', {
  remind: reminder => ipcRenderer.invoke('companion:remind', reminder),
  calls: {
    now: () => ipcRenderer.invoke('calls:now'),
    check: () => ipcRenderer.invoke('calls:check'),
    dismiss: id => ipcRenderer.invoke('calls:dismiss', id),
    onChange: f => ipcRenderer.on('calls:changed', (_, list) => f(list)),
    onCheck: f => ipcRenderer.on('calls:please-check', () => f()),
  },
})
