const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', () => {
  document.getElementById('folder').addEventListener('dragstart', (event) => {
    event.preventDefault();
    ipcRenderer.send('extension:drag');
  });
});
