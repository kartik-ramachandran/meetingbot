const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktopCompanion', {
  remind: reminder => ipcRenderer.invoke('companion:remind', reminder),
})
