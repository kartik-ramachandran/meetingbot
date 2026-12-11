const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('desktopCompanion', {
  remind: reminder => ipcRenderer.invoke('companion:remind', reminder),
  pickFolder: start => ipcRenderer.invoke('folders:pick', start),
  openFolder: () => ipcRenderer.invoke('folders:open'),
  calls: {
    now: () => ipcRenderer.invoke('calls:now'),
    check: () => ipcRenderer.invoke('calls:check'),
    dismiss: id => ipcRenderer.invoke('calls:dismiss', id),
    listen: call => ipcRenderer.invoke('calls:listen', call),
    stop: () => ipcRenderer.invoke('calls:stop'),
    onChange: f => ipcRenderer.on('calls:changed', (_, now) => f(now)),
    onCheck: f => ipcRenderer.on('calls:please-check', () => f()),
  },
})
// There's no title bar: the page leaves room for Windows' own buttons.
window.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('own-bar'))
