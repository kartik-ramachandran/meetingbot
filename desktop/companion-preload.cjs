const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('companion', {
  onReminder: callback => ipcRenderer.on('companion:show', (_event, value) => callback(value)),
  onLeave: callback => ipcRenderer.on('companion:leave', () => callback()),
  act: action => ipcRenderer.send('companion:action', action),
  hover: interactive => ipcRenderer.send('companion:hover', Boolean(interactive)),
  ready: () => ipcRenderer.send('companion:ready'),
  voice: text => ipcRenderer.invoke('companion:voice', text),
  // Talking to Buddy.
  onListen: callback => ipcRenderer.on('companion:listen', (_event, value) => callback(value)),
  onHotkey: callback => ipcRenderer.on('companion:hotkey', () => callback()),
  onHandsFree: callback => ipcRenderer.on('companion:handsfree', (_event, value) => callback(value)),
  listen: () => ipcRenderer.send('companion:listen-request'),
  heard: input => ipcRenderer.invoke('companion:heard', input),
  ask: text => ipcRenderer.invoke('companion:heard', { text }),
  focus: () => ipcRenderer.send('companion:focus'),
  // Recording the screen.
  onRecord: callback => ipcRenderer.on('companion:record', (_event, value) => callback(value)),
  recordChunk: bytes => ipcRenderer.send('companion:rec-chunk', bytes),
  recordDone: ok => ipcRenderer.send('companion:rec-done', ok),
})
