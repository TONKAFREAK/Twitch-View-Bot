const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('tonkaDesktop', {
    listWebProxySites: () => ipcRenderer.invoke('list-web-proxy-sites'),
    readLaunchHistory: () => ipcRenderer.invoke('read-launch-history'),
    saveLaunchHistory: entries => ipcRenderer.invoke('save-launch-history', entries),
});

// Keep window commands in the isolated preload. The page gets no IPC API.
window.addEventListener('DOMContentLoaded', () => {
    const controls = document.getElementById('window-controls');
    if (!controls) return;
    for (const button of controls.querySelectorAll('[data-window-action]')) {
        const action = button.dataset.windowAction;
        button.addEventListener('click', event => {
            if (event.isTrusted) ipcRenderer.send('window-control', action);
        });
    }

    const maximize = controls.querySelector('[data-window-action="maximize"]');
    ipcRenderer.on('window-maximized', (_event, maximized) => {
        const label = maximized ? 'Restore' : 'Maximize';
        maximize.toggleAttribute('data-maximized', maximized);
        maximize.setAttribute('aria-label', label);
        maximize.dataset.tip = label;
    });
    document.documentElement.setAttribute('data-window-controls', '');
}, { once: true });
