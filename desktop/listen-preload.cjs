const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('listener', {
  segment: part => ipcRenderer.invoke('listen:segment', part),
  level: l => ipcRenderer.send('listen:level', l),
  lost: () => ipcRenderer.send('listen:lost'),
})
