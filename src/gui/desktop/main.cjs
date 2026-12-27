const { app, BrowserWindow, nativeTheme, shell } = require('electron');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { launchHistory } = require('../../ui/launchHistory');

const address = new URL(app.commandLine.getSwitchValue('tonka-url'));
if (address.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) ||
    address.username || address.password || !address.port) {
    throw new Error('The desktop window requires a local GUI address.');
}

app.setName('Tonka ViewBot');
nativeTheme.themeSource = 'dark';
app.on('window-all-closed', () => app.quit());
if (process.connected) process.once('disconnect', () => app.quit());

app.whenReady().then(() => {
    const window = new BrowserWindow({
        title: app.name,
        icon: path.join(__dirname, 'icon.png'),
        width: 1440,
        height: 920,
        minWidth: 540,
        minHeight: 420,
        show: false,
        autoHideMenuBar: true,
        backgroundColor: '#141414',
        titleBarStyle: 'hidden',
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            partition: 'tonka-desktop',
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
        },
    });
    window.removeMenu();
    const contents = window.webContents;
    const isAppFrame = frame => frame && frame === contents.mainFrame && frame.origin === address.origin;

    // Both the browser profile and the local port change on every launch.
    const history = launchHistory(app.getPath('appData'));
    contents.ipc.handle('read-launch-history', event => isAppFrame(event.senderFrame) ? history.read() : []);
    contents.ipc.handle('save-launch-history', (event, entries) => isAppFrame(event.senderFrame) && history.save(entries));

    contents.ipc.handle('list-web-proxy-sites', async event => {
        if (!isAppFrame(event.senderFrame)) return null;
        const file = path.join(__dirname, '../../../data/webProxySites.json');
        const catalog = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
        return catalog.sites.map(site => ({ name: site.name, url: site.url }));
    });
    contents.ipc.on('window-control', (event, action) => {
        if (!isAppFrame(event.senderFrame)) return;
        if (action === 'minimize') window.minimize();
        if (action === 'maximize') {
            if (window.isMaximized()) window.unmaximize();
            else window.maximize();
        }
        if (action === 'close') window.close();
    });
    const syncMaximized = () => contents.send('window-maximized', window.isMaximized());
    contents.on('did-finish-load', syncMaximized);
    window.on('maximize', syncMaximized);
    window.on('unmaximize', syncMaximized);
    window.on('restore', syncMaximized);

    contents.session.setPermissionCheckHandler(() => false);
    contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    contents.on('will-navigate', (event, url) => {
        if (new URL(url).origin !== address.origin) event.preventDefault();
    });
    contents.setWindowOpenHandler(({ url }) => {
        const link = new URL(url);
        if (['https:', 'http:'].includes(link.protocol) && !link.username && !link.password) {
            shell.openExternal(link.href).catch(() => {});
        }
        return { action: 'deny' };
    });
    window.once('ready-to-show', () => window.show());
    window.loadURL(address.href).catch(() => app.quit());
});
