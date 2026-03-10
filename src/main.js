const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, net, shell, nativeImage } = require('electron');

let autoUpdater = null;
let updaterHandlersBound = false;
let manualUpdateCheckInProgress = false;
let connectivityTimer = null;
let connectivityLastStatus = null;
let connectivityDialogOpen = false;

const CONNECTIVITY_BANNER_ID = '__hery_connectivity_banner__';
const RUNTIME_PREFS_FILENAME = 'runtime-preferences.json';
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (error) {
  console.warn('electron-updater no esta disponible:', error.message);
}

function defaultConfig() {
  return {
    id: 'default',
    name: 'WebApp',
    windowTitle: 'pantallas.turnos',
    url: 'https://example.com',
    width: 1280,
    height: 800,
    fullscreen: false,
    kiosk: false,
    userAgent: '',
    toolbar: {
      cred: '',
    },
    graphics: {
      mode: 'auto',
    },
    autoUpdate: {
      enabled: false,
      feedUrl: '',
    },
    help: {
      authorGithubUrl: 'https://github.com/HeribertoKubuntu',
    },
    welcome: {
      enabled: true,
      delayMs: 2200,
      developerName: 'Heriberto Delgado',
      message: 'Preparando el entorno para abrir la aplicacion...',
    },
    connectivity: {
      enabled: true,
      checkIntervalMs: 30000,
      testUrl: '',
      notifyOnRestore: true,
      banner: {
        offlineMessage: 'Sin conexion a internet. Reintentando automaticamente...',
        restoredMessage: 'Conexion restaurada.',
        offlineBackgroundColor: '#b45309',
        restoredBackgroundColor: '#0f766e',
        textColor: '#ffffff',
        fontFamily: 'sans-serif',
        fontSizePx: 13,
        hideAfterMs: 2500,
      },
    },
  };
}

function readConfigFromEnv() {
  const raw = process.env.APP_CONFIG_JSON;
  const mergeWithDefaults = (input) => {
    const base = defaultConfig();
    return {
      ...base,
      ...input,
      graphics: {
        ...base.graphics,
        ...(input.graphics || {}),
      },
      autoUpdate: {
        ...base.autoUpdate,
        ...(input.autoUpdate || {}),
      },
      help: {
        ...base.help,
        ...(input.help || {}),
      },
      toolbar: {
        ...base.toolbar,
        ...(input.toolbar || {}),
      },
      welcome: {
        ...base.welcome,
        ...(input.welcome || {}),
      },
      connectivity: {
        ...base.connectivity,
        ...(input.connectivity || {}),
        banner: {
          ...base.connectivity.banner,
          ...((input.connectivity && input.connectivity.banner) || {}),
        },
      },
    };
  };

  if (raw) {
    try {
      return mergeWithDefaults(JSON.parse(raw));
    } catch (error) {
      console.error('No se pudo parsear APP_CONFIG_JSON:', error);
      return defaultConfig();
    }
  }

  // En app empaquetada usamos la config embebida en package.json.
  try {
    const packagedPackageJsonPath = path.join(app.getAppPath(), 'package.json');
    if (fs.existsSync(packagedPackageJsonPath)) {
      const packagedRaw = fs.readFileSync(packagedPackageJsonPath, 'utf8');
      const packaged = JSON.parse(packagedRaw);
      if (packaged?.heryAppConfig && typeof packaged.heryAppConfig === 'object') {
        return mergeWithDefaults(packaged.heryAppConfig);
      }
    }
  } catch (error) {
    console.warn('No se pudo leer config embebida del paquete:', error?.message || error);
  }

  // Fallback para modo desarrollo cuando APP_CONFIG_JSON no esta definido.
  try {
    const appsPath = path.join(process.cwd(), 'config', 'apps.json');
    const rawApps = fs.readFileSync(appsPath, 'utf8');
    const parsedApps = JSON.parse(rawApps);
    const firstApp = Array.isArray(parsedApps?.apps) && parsedApps.apps.length > 0 ? parsedApps.apps[0] : null;

    if (!firstApp) {
      return defaultConfig();
    }

    return mergeWithDefaults(firstApp);
  } catch (error) {
    console.error('No se pudo leer config/apps.json para modo desarrollo:', error?.message || error);
    return defaultConfig();
  }
}

function resolveIconPath(iconValue) {
  if (!iconValue || typeof iconValue !== 'string') {
    return '';
  }

  return path.isAbsolute(iconValue) ? iconValue : path.join(process.cwd(), iconValue);
}

function resolveRuntimeIconPath(config) {
  const candidates = [
    config?.icon,
    config?.iconWin,
    config?.iconMac,
    'src/icon.png',
    'src/icon.jpg',
    'src/icon.jpeg',
  ];

  for (const candidate of candidates) {
    const iconPath = resolveIconPath(candidate);
    if (iconPath && fs.existsSync(iconPath)) {
      return iconPath;
    }
  }

  return '';
}

function applyDockIconIfNeeded(iconPath) {
  if (process.platform !== 'darwin' || !iconPath) {
    return;
  }

  try {
    const iconImage = nativeImage.createFromPath(iconPath);
    if (!iconImage.isEmpty() && app.dock && typeof app.dock.setIcon === 'function') {
      app.dock.setIcon(iconImage);
    }
  } catch (error) {
    console.warn('No se pudo aplicar icono al dock en desarrollo:', error?.message || error);
  }
}

function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function buildUrlWithCred(baseUrl, credValue) {
  if (!baseUrl || !credValue) {
    return baseUrl;
  }

  try {
    const rawValue = String(credValue).trim();

    // Allow entering a full URL directly.
    if (/^https?:\/\//i.test(rawValue)) {
      return rawValue;
    }

    const parsed = new URL(baseUrl);

    if (rawValue.startsWith('?')) {
      parsed.search = rawValue;
      return parsed.toString();
    }

    if (rawValue.startsWith('#')) {
      parsed.hash = rawValue;
      return parsed.toString();
    }

    // Default behavior for this project: always persist the value as ?cred=.
    parsed.searchParams.set('cred', rawValue);
    return parsed.toString();
  } catch (error) {
    console.warn('No se pudo construir URL final con el complemento:', error?.message || error);
    return baseUrl;
  }
}

function isForceHttpEnabled(config) {
  return resolveForceHttp(config, null);
}

function resolveForceHttp(config, runtimePrefs) {
  if (typeof process.env.FORCE_HTTP === 'string') {
    return process.env.FORCE_HTTP.toLowerCase() === 'true';
  }

  if (typeof runtimePrefs?.forceHttp === 'boolean') {
    return runtimePrefs.forceHttp;
  }

  return Boolean(config?.connectivity?.forceHttp);
}

function applyProtocolPolicy(url, config, runtimePrefs) {
  if (!url) {
    return url;
  }

  if (!resolveForceHttp(config, runtimePrefs)) {
    return url;
  }

  return url.replace(/^https:/i, 'http:');
}

function getToolbarCred(runtimePrefs) {
  return String(runtimePrefs?.toolbarCred || '').trim();
}

function getTargetUrl(config, runtimePrefs) {
  const cred = getToolbarCred(runtimePrefs);
  if (!cred) {
    return '';
  }

  return applyProtocolPolicy(buildUrlWithCred(config.url, cred), config, runtimePrefs);
}

function isValidCredFormat(value) {
  return /^[A-Za-z0-9\-._~/?&=%#:]+$/.test(value);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function loadTargetUrlOrShowError(mainWindow, targetUrl) {
  try {
    await mainWindow.loadURL(targetUrl);
  } catch (error) {
    console.error('No se pudo cargar URL final:', targetUrl, error?.message || error);

    const html = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <title>Error al cargar URL</title>
    <style>
      body { font-family: Segoe UI, Arial, sans-serif; margin: 24px; color: #1f2937; }
      h1 { margin: 0 0 10px 0; font-size: 20px; }
      p { margin: 0 0 8px 0; font-size: 14px; }
      code { display: block; background: #eef2f7; border-radius: 6px; padding: 10px; word-break: break-all; }
    </style>
  </head>
  <body>
    <h1>No se pudo cargar la URL final</h1>
    <p>Verifica conectividad, certificado HTTPS o restricciones del sitio.</p>
    <p>URL intentada:</p>
    <code>${escapeHtml(targetUrl)}</code>
    <p>Error:</p>
    <code>${escapeHtml(error?.message || String(error))}</code>
  </body>
</html>`;

    await mainWindow.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`);
  }
}

function getRuntimePrefsPath() {
  return path.join(app.getPath('userData'), RUNTIME_PREFS_FILENAME);
}

function loadRuntimePrefs() {
  const defaults = {
    startInFullscreen: false,
    startMaximized: false,
    toolbarCred: '',
    forceHttp: null,
  };

  try {
    const prefsPath = getRuntimePrefsPath();
    if (!fs.existsSync(prefsPath)) {
      return defaults;
    }

    const raw = fs.readFileSync(prefsPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      ...defaults,
      ...parsed,
      startInFullscreen: Boolean(parsed?.startInFullscreen),
      startMaximized: Boolean(parsed?.startMaximized),
      toolbarCred: typeof parsed?.toolbarCred === 'string' ? parsed.toolbarCred.trim() : '',
      forceHttp: typeof parsed?.forceHttp === 'boolean' ? parsed.forceHttp : null,
    };
  } catch (error) {
    console.warn('No se pudieron leer preferencias locales:', error?.message || error);
    return defaults;
  }
}

function saveRuntimePrefs(preferences) {
  const prefsPath = getRuntimePrefsPath();
  const prefsDir = path.dirname(prefsPath);
  fs.mkdirSync(prefsDir, { recursive: true });
  fs.writeFileSync(prefsPath, JSON.stringify(preferences, null, 2), 'utf8');
}

async function loadWelcomePage(mainWindow, config) {
  if (!Boolean(config?.welcome?.enabled) || mainWindow.isDestroyed()) {
    return;
  }

  await mainWindow.loadFile(path.join(__dirname, 'welcome.html'), {
    query: {
      appName: config?.name || 'Aplicacion',
      developer: config?.welcome?.developerName || 'Heriberto Delgado',
      message: config?.welcome?.message || 'Preparando el entorno para abrir la aplicacion...',
    },
  });

  const delayMs = Math.max(0, Number(config?.welcome?.delayMs) || 2200);
  if (delayMs > 0) {
    await wait(delayMs);
  }
}

async function promptToolbarCred(mainWindow, currentCred) {
  if (mainWindow.isDestroyed()) {
    return null;
  }

  const promptWindow = new BrowserWindow({
    parent: mainWindow,
    modal: true,
    width: 520,
    height: 290,
    resizable: false,
    minimizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    title: 'ID Clínica',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const html = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <title>ID Clínca</title>
    <style>
      :root {
        --brand: #0f766e;
        --brand-dark: #115e59;
        --brand-soft: #ecfdf5;
        --border: #d1d5db;
        --text: #1f2937;
      }
      body {
        font-family: Segoe UI, Arial, sans-serif;
        margin: 0;
        color: var(--text);
        background: linear-gradient(160deg, #f0fdfa 0%, #ffffff 45%, #f8fafc 100%);
      }
      .card {
        margin: 18px;
        border: 1px solid var(--border);
        border-radius: 14px;
        background: #ffffff;
        box-shadow: 0 14px 36px rgba(15, 23, 42, 0.14);
        overflow: hidden;
      }
      .header {
        padding: 10px 14px;
        background: linear-gradient(90deg, #0f766e 0%, #155e75 100%);
        color: #ecfeff;
        font-size: 11px;
        letter-spacing: 0.5px;
        font-weight: 700;
      }
      .content {
        padding: 14px 16px 16px 16px;
      }
      .badge {
        display: inline-block;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.4px;
        color: var(--brand);
        background: var(--brand-soft);
        border: 1px solid #99f6e4;
        border-radius: 999px;
        padding: 4px 8px;
        margin-bottom: 10px;
      }
      h1 { font-size: 19px; margin: 0 0 8px 0; }
      p { margin: 0 0 12px 0; font-size: 13px; color: #374151; }
      input {
        width: 100%;
        box-sizing: border-box;
        padding: 10px 12px;
        font-size: 14px;
        border: 1px solid var(--border);
        border-radius: 10px;
        outline: none;
      }
      input:focus {
        border-color: var(--brand);
        box-shadow: 0 0 0 3px rgba(15, 118, 110, 0.15);
      }
      .hint {
        margin-top: 8px;
        font-size: 12px;
        color: #6b7280;
        background: #f8fafc;
        border: 1px dashed #cbd5e1;
        border-radius: 8px;
        padding: 7px 8px;
      }
      .actions { margin-top: 14px; display: flex; justify-content: flex-end; gap: 8px; }
      button {
        padding: 8px 12px;
        font-size: 13px;
        border-radius: 9px;
        border: 1px solid var(--border);
        background: #fff;
        cursor: pointer;
      }
      .primary {
        border-color: #0f766e;
        background: linear-gradient(180deg, var(--brand) 0%, var(--brand-dark) 100%);
        color: #fff;
        font-weight: 600;
      }
    </style>
  </head>
  <body>
    <div class="card">
      <span class="badge">ACCESO</span>
      <h1>Pantalla Turnos SD</h1>
      <p>Escribe el ID de Clínica.</p>
      <form id="cred-form">
        <input id="cred-input" type="text" value="${escapeHtml(
          currentCred || ''
        )}" autocomplete="off" pattern="[A-Za-z0-9-]+" title="Solo letras, numeros y guiones" />
        <div class="hint">Ejemplos: <code>torreon-57-1</code> - <code>torreon-diagonal-323-1</code></div>
        <div class="actions">
          <button id="cancel-btn" type="button">Cancelar</button>
          <button class="primary" type="submit">Continuar</button>
        </div>
      </form>
    </div>
    <script>
      const input = document.getElementById('cred-input');
      const form = document.getElementById('cred-form');
      const cancelBtn = document.getElementById('cancel-btn');

      input.focus();
      input.select();

      form.addEventListener('submit', (event) => {
        event.preventDefault();
        const rawValue = input.value.trim();
        if (!/^[A-Za-z0-9-]+$/.test(rawValue)) {
          window.alert('Formato invalido. Usa una ruta valida o URL completa.');
          input.focus();
          return;
        }

        const value = encodeURIComponent(rawValue);
        window.location.href = 'appcred://submit?value=' + value;
      });

      cancelBtn.addEventListener('click', () => {
        window.location.href = 'appcred://cancel';
      });
    </script>
  </body>
</html>`;

  return await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) {
        return;
      }

      settled = true;
      resolve(value);
      if (!promptWindow.isDestroyed()) {
        promptWindow.close();
      }
    };

    const handleNavigation = (event, targetUrl) => {
      if (!targetUrl.startsWith('appcred://')) {
        return;
      }

      event.preventDefault();

      try {
        const parsed = new URL(targetUrl);
        if (parsed.hostname === 'submit') {
          finish((parsed.searchParams.get('value') || '').trim());
          return;
        }
      } catch (error) {
        console.error('No se pudo parsear URL del prompt de complemento:', error?.message || error);
      }

      finish(null);
    };

    promptWindow.webContents.on('will-navigate', handleNavigation);
    promptWindow.webContents.on('will-redirect', handleNavigation);
    promptWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

    promptWindow.on('closed', () => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    });

    promptWindow
      .loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`)
      .catch((error) => {
        console.error('No se pudo abrir la ventana para ID Clínca:', error?.message || error);
        finish(null);
      });
  });
}

async function requestAndApplyCredential(mainWindow, config, runtimePrefs) {
  const currentCred = getToolbarCred(runtimePrefs);
  const newCred = await promptToolbarCred(mainWindow, currentCred);
  if (newCred === null) {
    return;
  }

  if (!newCred) {
    dialog
      .showMessageBox(mainWindow, {
        type: 'info',
        title: 'ID Clínca',
        message: 'No se aplicaron cambios porque el valor esta vacio.',
      })
      .catch(() => {});
    return;
  }

  if (!isValidCredFormat(newCred)) {
    dialog
      .showMessageBox(mainWindow, {
        type: 'warning',
        title: 'ID Clínca',
        message: 'Formato invalido.',
        detail: 'Usa una ruta valida o URL completa.',
      })
      .catch(() => {});
    return;
  }

  runtimePrefs.toolbarCred = newCred;
  saveRuntimePrefs(runtimePrefs);
  buildAppMenu(mainWindow, config, runtimePrefs);
  await loadWebAppWithConnectivityCheck(mainWindow, config);
  startConnectivityMonitoring(mainWindow, config);
}

function buildAppMenu(mainWindow, config, runtimePrefs) {
  const authorGithubUrl =
    config?.help?.authorGithubUrl || process.env.AUTHOR_GITHUB_URL || 'https://github.com/HeribertoKubuntu';
  const toolbarCred = (runtimePrefs?.toolbarCred || '').trim();
  const forceHttpEnabled = resolveForceHttp(config, runtimePrefs);
  const forceHttpControlledByEnv = typeof process.env.FORCE_HTTP === 'string';
  const fullScreenAccelerator = process.platform === 'darwin' ? 'Ctrl+Cmd+F' : 'F11';

  const template = [
    {
      label: 'ID Clínca',
      submenu: [
        {
          label: 'Registrar ID',
          click: async () => {
            await requestAndApplyCredential(mainWindow, config, runtimePrefs);
          },
        },
        {
          label: 'Eliminar ID',
          click: async () => {
            try {
              await mainWindow.webContents.session.clearCache();
              await mainWindow.webContents.session.clearStorageData();
              runtimePrefs.toolbarCred = '';
              saveRuntimePrefs(runtimePrefs);
              buildAppMenu(mainWindow, config, runtimePrefs);
              await loadWebAppWithConnectivityCheck(mainWindow, config);
              startConnectivityMonitoring(mainWindow, config);
              dialog
                .showMessageBox(mainWindow, {
                  type: 'info',
                  title: 'ID eliminado',
                  message: 'Se ha limpiado el registro',
                  detail: 'Se solicitara nuevamente para continuar.',
                })
                .catch(() => {});
            } catch (error) {
              console.error('No se pudo eliminar registros:', error?.message || error);
            }
          },
        },
        {
          label: 'Revisar URL final',
          click: async () => {
            try {
              const latestPrefs = loadRuntimePrefs();
              const targetUrl = getTargetUrl(config, latestPrefs);

              if (!targetUrl) {
                await dialog.showMessageBox(mainWindow, {
                  type: 'info',
                  title: 'Revisar URL final',
                  message: 'Aun no hay ID configurado.',
                  detail: 'Primero usa la opcion "Registrar ID" para completar la URL.',
                });
                return;
              }

              await dialog.showMessageBox(mainWindow, {
                type: 'info',
                title: 'Revisar URL final',
                message: 'URL calculada correctamente.',
                detail: `URL final:\n${targetUrl}\n\nURL + escapeHtml:\n${escapeHtml(targetUrl)}`,
              });
            } catch (error) {
              console.error('No se pudo revisar URL final:', error?.message || error);
            }
          },
        },
      ],
    },
    {
      label: 'Herramientas',
      submenu: [
        {
          label: 'Reiniciar app',
          click: () => {
            app.relaunch();
            app.exit(0);
          },
        },
        {
          type: 'checkbox',
          id: 'force-http',
          label: 'Forzar HTTP (sin HTTPS)',
          checked: forceHttpEnabled,
          enabled: !forceHttpControlledByEnv,
          click: async (menuItem) => {
            runtimePrefs.forceHttp = Boolean(menuItem.checked);
            saveRuntimePrefs(runtimePrefs);
            buildAppMenu(mainWindow, config, runtimePrefs);
            await loadWebAppWithConnectivityCheck(mainWindow, config);
            startConnectivityMonitoring(mainWindow, config);
          },
        },
        {
          type: 'checkbox',
          id: 'start-in-fullscreen',
          label: 'Iniciar siempre en pantalla completa',
          checked: Boolean(runtimePrefs?.startInFullscreen),
          enabled: !Boolean(config?.kiosk),
          click: (menuItem) => {
            const previousValue = Boolean(runtimePrefs?.startInFullscreen);
            const previousMaximized = Boolean(runtimePrefs?.startMaximized);
            const nextValue = Boolean(menuItem.checked);

            try {
              runtimePrefs.startInFullscreen = nextValue;
              if (nextValue) {
                runtimePrefs.startMaximized = false;
              }
              saveRuntimePrefs(runtimePrefs);

              if (!mainWindow.isDestroyed()) {
                if (nextValue) {
                  mainWindow.unmaximize();
                  mainWindow.setFullScreen(true);
                } else {
                  mainWindow.setFullScreen(false);
                }
              }

              if (nextValue) {
                const appMenu = Menu.getApplicationMenu();
                const maximizeItem = appMenu?.getMenuItemById('start-maximized');
                if (maximizeItem) {
                  maximizeItem.checked = false;
                }
              }
            } catch (error) {
              runtimePrefs.startInFullscreen = previousValue;
              runtimePrefs.startMaximized = previousMaximized;
              menuItem.checked = previousValue;
              dialog
                .showMessageBox(mainWindow, {
                  type: 'error',
                  title: 'Preferencias',
                  message: 'No se pudo guardar la preferencia de pantalla completa.',
                  detail: error?.message || String(error),
                })
                .catch(() => {});
            }
          },
        },
        {
          type: 'checkbox',
          id: 'start-maximized',
          label: 'Iniciar siempre maximizada',
          checked: Boolean(runtimePrefs?.startMaximized),
          enabled: !Boolean(config?.kiosk),
          click: (menuItem) => {
            const previousFullscreen = Boolean(runtimePrefs?.startInFullscreen);
            const previousMaximized = Boolean(runtimePrefs?.startMaximized);
            const nextValue = Boolean(menuItem.checked);

            try {
              runtimePrefs.startMaximized = nextValue;
              if (nextValue) {
                runtimePrefs.startInFullscreen = false;
              }
              saveRuntimePrefs(runtimePrefs);

              if (!mainWindow.isDestroyed()) {
                if (nextValue) {
                  mainWindow.setFullScreen(false);
                  mainWindow.maximize();
                } else if (mainWindow.isMaximized()) {
                  mainWindow.unmaximize();
                }
              }

              if (nextValue) {
                const appMenu = Menu.getApplicationMenu();
                const fullscreenItem = appMenu?.getMenuItemById('start-in-fullscreen');
                if (fullscreenItem) {
                  fullscreenItem.checked = false;
                }
              }
            } catch (error) {
              runtimePrefs.startInFullscreen = previousFullscreen;
              runtimePrefs.startMaximized = previousMaximized;
              menuItem.checked = previousMaximized;
              dialog
                .showMessageBox(mainWindow, {
                  type: 'error',
                  title: 'Preferencias',
                  message: 'No se pudo guardar la preferencia de inicio maximizado.',
                  detail: error?.message || String(error),
                })
                .catch(() => {});
            }
          },
        },
        {
          type: 'separator',
        },
        {
          label: 'Restablecer preferencias de ventana',
          enabled: !Boolean(config?.kiosk),
          click: () => {
            const previousFullscreen = Boolean(runtimePrefs?.startInFullscreen);
            const previousMaximized = Boolean(runtimePrefs?.startMaximized);

            try {
              runtimePrefs.startInFullscreen = false;
              runtimePrefs.startMaximized = false;
              saveRuntimePrefs(runtimePrefs);

              if (!mainWindow.isDestroyed()) {
                mainWindow.setFullScreen(false);
                if (mainWindow.isMaximized()) {
                  mainWindow.unmaximize();
                }
              }

              const appMenu = Menu.getApplicationMenu();
              const fullscreenItem = appMenu?.getMenuItemById('start-in-fullscreen');
              const maximizeItem = appMenu?.getMenuItemById('start-maximized');

              if (fullscreenItem) {
                fullscreenItem.checked = false;
              }

              if (maximizeItem) {
                maximizeItem.checked = false;
              }

              dialog
                .showMessageBox(mainWindow, {
                  type: 'info',
                  title: 'Preferencias',
                  message: 'Las preferencias de ventana se restablecieron correctamente.',
                })
                .catch(() => {});
            } catch (error) {
              runtimePrefs.startInFullscreen = previousFullscreen;
              runtimePrefs.startMaximized = previousMaximized;
              dialog
                .showMessageBox(mainWindow, {
                  type: 'error',
                  title: 'Preferencias',
                  message: 'No se pudieron restablecer las preferencias de ventana.',
                  detail: error?.message || String(error),
                })
                .catch(() => {});
            }
          },
        },
        {
          label: 'Salir',
          click: () => {
            app.quit();
          },
        },
      ],
    },
    {
      label: 'Vista',
      submenu: [
        {
          label: 'Acercar',
          role: 'zoomin',
          accelerator: 'CmdOrCtrl+Plus',
        },
        {
          label: 'Alejar',
          role: 'zoomout',
          accelerator: 'CmdOrCtrl+-',
        },
        {
          label: 'Restablecer zoom',
          role: 'resetzoom',
          accelerator: 'CmdOrCtrl+0',
        },
        {
          type: 'separator',
        },
        {
          label: 'Pantalla completa',
          role: 'togglefullscreen',
          accelerator: fullScreenAccelerator,
        },
        ...(process.platform === 'darwin'
          ? []
          : [
              {
                label: 'Pantalla completa (Alt+Enter)',
                accelerator: 'Alt+Enter',
                click: () => {
                  const isFullScreen = mainWindow.isFullScreen();
                  mainWindow.setFullScreen(!isFullScreen);
                },
              },
            ]),
      ],
    },
    {
      label: 'Ayuda',
      submenu: [
        {
          label: 'Perfil GitHub del autor',
          click: () => {
            shell.openExternal(authorGithubUrl);
          },
        },
        {
          label: 'Buscar actualizaciones',
          click: () => {
            checkForUpdatesFromMenu(config);
          },
        },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

function parseConfig() {
  return readConfigFromEnv();
}

function applyAppIdentity(config) {
  const appName = config?.name || 'WebApp';
  const appId = config?.id || 'default';

  app.setName(appName);
  app.name = appName;

  if (typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId(`com.herynativefier.${appId}`);
  }
}

function stopConnectivityMonitoring() {
  if (connectivityTimer) {
    clearInterval(connectivityTimer);
    connectivityTimer = null;
  }
}

function getConnectivityProbeUrl(config) {
  if (config?.connectivity?.testUrl) {
    return config.connectivity.testUrl;
  }

  try {
    return new URL(config.url).origin;
  } catch (error) {
    return 'https://example.com';
  }
}

function getConnectivityProbeUrlForTarget(config, targetUrl, runtimePrefs) {
  if (config?.connectivity?.testUrl) {
    return config.connectivity.testUrl;
  }

  try {
    return applyProtocolPolicy(new URL(targetUrl).origin, config, runtimePrefs);
  } catch (error) {
    return getConnectivityProbeUrl(config);
  }
}

async function loadCredentialRequiredPage(mainWindow) {
  const html = `<!doctype html>
<html lang="es">
  <head>
    <meta charset="UTF-8" />
    <title>Complemento de URL requerido</title>
    <style>
      :root {
        --bg-top: #ecfeff;
        --bg-mid: #f8fafc;
        --card-bg: #ffffff;
        --card-border: #d1d5db;
        --ink: #111827;
        --muted: #4b5563;
        --brand: #0f766e;
        --brand-dark: #115e59;
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Segoe UI", Arial, sans-serif;
        color: var(--ink);
        background:
          radial-gradient(circle at 12% 16%, #ccfbf1 0%, transparent 28%),
          radial-gradient(circle at 84% 18%, #dbeafe 0%, transparent 26%),
          linear-gradient(165deg, var(--bg-top) 0%, var(--bg-mid) 48%, #f1f5f9 100%);
        display: grid;
        place-items: center;
        padding: 24px;
      }
      .card {
        width: min(720px, 95vw);
        background: var(--card-bg);
        border: 1px solid var(--card-border);
        border-radius: 18px;
        box-shadow: 0 18px 50px rgba(15, 23, 42, 0.14);
        overflow: hidden;
      }
      .header {
        padding: 16px 18px;
        background: linear-gradient(90deg, #0f766e 0%, #155e75 100%);
        color: #ecfeff;
        font-size: 12px;
        letter-spacing: 0.6px;
        font-weight: 700;
      }
      .content {
        padding: 20px 20px 18px 20px;
      }
      h1 {
        font-size: 26px;
        margin: 0 0 10px 0;
        line-height: 1.18;
      }
      p {
        font-size: 14px;
        line-height: 1.5;
        margin: 0 0 10px 0;
        color: var(--muted);
      }
      code {
        background: #f1f5f9;
        border: 1px solid #dbe3ef;
        padding: 1px 6px;
        border-radius: 6px;
        color: #0f172a;
      }
      .steps {
        margin-top: 12px;
        padding: 10px 12px;
        border-radius: 12px;
        border: 1px dashed #bae6fd;
        background: #f0f9ff;
      }
      .steps strong {
        display: block;
        font-size: 12px;
        letter-spacing: 0.4px;
        text-transform: uppercase;
        color: #0369a1;
        margin-bottom: 6px;
      }
      .steps ol {
        margin: 0;
        padding-left: 18px;
        color: #0f172a;
        font-size: 13px;
      }
      .steps li { margin-bottom: 4px; }
      .actions {
        margin-top: 16px;
        display: flex;
        justify-content: flex-end;
      }
      button {
        padding: 10px 14px;
        font-size: 13px;
        border-radius: 10px;
        border: 1px solid #0f766e;
        background: linear-gradient(180deg, var(--brand) 0%, var(--brand-dark) 100%);
        color: #f0fdfa;
        font-weight: 600;
        cursor: pointer;
      }
      button:hover { filter: brightness(1.06); }
    </style>
  </head>
  <body>
    <section class="card">
      <div class="header">Pantallas Optica SD</div>
      <div class="content">
        <h1>Falta completar el ID de clínica</h1>
        <p>Para continuar, define el ID de clinica para esta pantalla.</p>
        <p>Puedes hacerlo desde el botón <code>Configurar ID</code>.</p>
        <div class="steps">
          <strong>Pasos</strong>
          <ol>
            <li>Captura el ID completo.</li>
            <li>La app validara conectividad automaticamente.</li>
            <li>Se mostraran imagenes en pantalla.</li>
          </ol>
        </div>
        <div class="actions">
          <button id="open-cred-btn" type="button">Configurar ID</button>
        </div>
      </div>
    </section>
    <script>
      const openCredBtn = document.getElementById('open-cred-btn');
      openCredBtn.addEventListener('click', () => {
        window.location.href = 'appcred://open-input';
      });
    </script>
  </body>
</html>`;

  await mainWindow.loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`);
}

function probeConnectivity(probeUrl) {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutId = null;
    const request = net.request({
      method: 'HEAD',
      url: probeUrl,
    });

    const done = (result) => {
      if (!settled) {
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        resolve(result);
      }
    };

    request.on('response', (response) => {
      done(response.statusCode >= 200 && response.statusCode < 500);
    });

    request.on('error', () => {
      done(false);
    });

    request.setHeader('Cache-Control', 'no-cache');
    timeoutId = setTimeout(() => {
      try {
        request.abort();
      } catch (error) {
        // Ignoramos error de abortado y reportamos sin conexion.
      }
      done(false);
    }, 5000);

    request.end();
  });
}

async function showConnectivityDialog(mainWindow, options) {
  if (connectivityDialogOpen || mainWindow.isDestroyed()) {
    return;
  }

  connectivityDialogOpen = true;
  try {
    await dialog.showMessageBox(mainWindow, options);
  } finally {
    connectivityDialogOpen = false;
  }
}

function jsString(value) {
  return JSON.stringify(String(value));
}

function getOfflineMessage(config) {
  return (
    config?.connectivity?.banner?.offlineMessage ||
    'No se detecto conexion. La aplicacion seguira intentando reconectar automaticamente.'
  );
}

function isOfflinePageLoaded(currentUrl) {
  if (!currentUrl) {
    return false;
  }

  return currentUrl.includes('/offline.html') || currentUrl.includes('\\offline.html');
}

async function loadOfflinePage(mainWindow, config) {
  await mainWindow.loadFile(path.join(__dirname, 'offline.html'), {
    query: {
      message: getOfflineMessage(config),
    },
  });
}

function getConnectivityBannerStyle(config, level) {
  const bannerConfig = config?.connectivity?.banner || {};
  return {
    message:
      level === 'ok'
        ? bannerConfig.restoredMessage || 'Conexion restaurada.'
        : bannerConfig.offlineMessage || 'Sin conexion a internet. Reintentando automaticamente...',
    backgroundColor:
      level === 'ok'
        ? bannerConfig.restoredBackgroundColor || '#0f766e'
        : bannerConfig.offlineBackgroundColor || '#b45309',
    textColor: bannerConfig.textColor || '#ffffff',
    fontFamily: bannerConfig.fontFamily || 'sans-serif',
    fontSizePx: Number(bannerConfig.fontSizePx) || 13,
    hideAfterMs: Math.max(500, Number(bannerConfig.hideAfterMs) || 2500),
  };
}

async function showConnectivityBanner(mainWindow, config, level = 'warning') {
  if (mainWindow.isDestroyed()) {
    return;
  }

  const style = getConnectivityBannerStyle(config, level);
  const script = `
    (() => {
      const id = ${jsString(CONNECTIVITY_BANNER_ID)};
      let banner = document.getElementById(id);
      if (!banner) {
        banner = document.createElement('div');
        banner.id = id;
        banner.style.position = 'fixed';
        banner.style.top = '0';
        banner.style.left = '0';
        banner.style.right = '0';
        banner.style.zIndex = '2147483647';
        banner.style.padding = '8px 12px';
        banner.style.fontFamily = ${jsString(style.fontFamily)};
        banner.style.fontSize = ${jsString(`${style.fontSizePx}px`)};
        banner.style.fontWeight = '600';
        banner.style.color = ${jsString(style.textColor)};
        banner.style.textAlign = 'center';
        banner.style.boxShadow = '0 2px 8px rgba(0,0,0,0.25)';
        document.documentElement.appendChild(banner);
      }
      banner.style.background = ${jsString(style.backgroundColor)};
      banner.textContent = ${jsString(style.message)};
    })();
  `;

  try {
    await mainWindow.webContents.executeJavaScript(script);
  } catch (error) {
    // Si la pagina no permite inyeccion temporalmente, solo registramos en consola.
    console.warn('No se pudo mostrar banner de conectividad:', error?.message || error);
  }
}

async function showConnectivityRestoreNotification(mainWindow, config) {
  if (mainWindow.isDestroyed()) {
    return;
  }

  const style = getConnectivityBannerStyle(config, 'ok');
  const script = `
    (() => {
      const message = ${jsString(style.message)};
      const hideAfterMs = ${jsString(String(style.hideAfterMs))};

      // Si la pagina tiene AWN disponible, la usamos para una notificacion mas visible.
      if (window.AWN) {
        try {
          if (!window.__heryRestoreNotifier) {
            window.__heryRestoreNotifier = new window.AWN({
              position: 'top-right',
              maxNotifications: 1,
              labels: {
                success: 'Conexion restaurada',
              },
            });
          }
          window.__heryRestoreNotifier.success(message);
          return;
        } catch (error) {
          // Si AWN falla, seguimos con fallback toast.
        }
      }

      const id = '__hery_restore_toast__';
      const existing = document.getElementById(id);
      if (existing) {
        existing.remove();
      }

      const toast = document.createElement('div');
      toast.id = id;
      toast.textContent = message;
      toast.style.position = 'fixed';
      toast.style.top = '16px';
      toast.style.right = '16px';
      toast.style.zIndex = '2147483647';
      toast.style.padding = '10px 14px';
      toast.style.borderRadius = '10px';
      toast.style.fontFamily = ${jsString(style.fontFamily)};
      toast.style.fontSize = ${jsString(`${style.fontSizePx}px`)};
      toast.style.fontWeight = '600';
      toast.style.color = ${jsString(style.textColor)};
      toast.style.background = ${jsString(style.backgroundColor)};
      toast.style.boxShadow = '0 8px 24px rgba(0,0,0,0.25)';
      toast.style.maxWidth = '70vw';
      toast.style.opacity = '0';
      toast.style.transform = 'translateY(-6px)';
      toast.style.transition = 'opacity 180ms ease, transform 180ms ease';

      document.documentElement.appendChild(toast);
      requestAnimationFrame(() => {
        toast.style.opacity = '1';
        toast.style.transform = 'translateY(0)';
      });

      setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-6px)';
        setTimeout(() => {
          if (toast.parentNode) {
            toast.remove();
          }
        }, 220);
      }, Number(hideAfterMs));
    })();
  `;

  try {
    await mainWindow.webContents.executeJavaScript(script);
  } catch (error) {
    console.warn('No se pudo mostrar notificacion de reconexion:', error?.message || error);
  }
}

async function hideConnectivityBanner(mainWindow) {
  if (mainWindow.isDestroyed()) {
    return;
  }

  const script = `
    (() => {
      const banner = document.getElementById(${jsString(CONNECTIVITY_BANNER_ID)});
      if (banner) {
        banner.remove();
      }
    })();
  `;

  try {
    await mainWindow.webContents.executeJavaScript(script);
  } catch (error) {
    console.warn('No se pudo ocultar banner de conectividad:', error?.message || error);
  }
}

async function loadWebAppWithConnectivityCheck(mainWindow, config) {
  const runtimePrefs = loadRuntimePrefs();
  const targetUrl = getTargetUrl(config, runtimePrefs);
  if (!targetUrl) {
    connectivityLastStatus = null;
    await loadCredentialRequiredPage(mainWindow);
    return;
  }

  const connectivityEnabled = Boolean(config?.connectivity?.enabled);
  if (!connectivityEnabled) {
    await loadTargetUrlOrShowError(mainWindow, targetUrl);
    return;
  }

  const probeUrl = getConnectivityProbeUrlForTarget(config, targetUrl, runtimePrefs);
  const online = await probeConnectivity(probeUrl);
  connectivityLastStatus = online;

  if (online) {
    await loadTargetUrlOrShowError(mainWindow, targetUrl);
    return;
  }

  await showConnectivityDialog(mainWindow, {
    type: 'warning',
    title: 'Sin conexion a internet',
    message: 'No se detecto conexion a internet al iniciar la app.',
    detail: 'La aplicacion seguira revisando la conexion automaticamente.',
  });

  await loadOfflinePage(mainWindow, config);
  await showConnectivityBanner(mainWindow, config, 'warning');
}

function startConnectivityMonitoring(mainWindow, config) {
  stopConnectivityMonitoring();

  if (!Boolean(config?.connectivity?.enabled)) {
    return;
  }

  const intervalMs = Math.max(10000, Number(config?.connectivity?.checkIntervalMs) || 30000);

  const runCheck = async () => {
    if (mainWindow.isDestroyed()) {
      stopConnectivityMonitoring();
      return;
    }

    const runtimePrefs = loadRuntimePrefs();
    const targetUrl = getTargetUrl(config, runtimePrefs);
    if (!targetUrl) {
      connectivityLastStatus = null;
      return;
    }

    const probeUrl = getConnectivityProbeUrlForTarget(config, targetUrl, runtimePrefs);

    const online = await probeConnectivity(probeUrl);

    if (connectivityLastStatus === null) {
      connectivityLastStatus = online;
      return;
    }

    if (!online && connectivityLastStatus) {
      connectivityLastStatus = false;
      await loadOfflinePage(mainWindow, config);
      await showConnectivityBanner(mainWindow, config, 'warning');
      return;
    }

    if (online && !connectivityLastStatus) {
      connectivityLastStatus = true;

      const currentUrl = mainWindow.webContents.getURL();
      const wasOfflinePage = isOfflinePageLoaded(currentUrl);

      if (wasOfflinePage) {
        await loadTargetUrlOrShowError(mainWindow, targetUrl);
      }

      if (Boolean(config?.connectivity?.notifyOnRestore)) {
        const bannerStyle = getConnectivityBannerStyle(config, 'ok');
        await showConnectivityBanner(mainWindow, config, 'ok');
        await showConnectivityRestoreNotification(mainWindow, config);
        setTimeout(() => {
          hideConnectivityBanner(mainWindow).catch(() => {});
        }, bannerStyle.hideAfterMs);
      } else {
        await hideConnectivityBanner(mainWindow);
      }
    }
  };

  connectivityTimer = setInterval(() => {
    runCheck().catch((error) => {
      console.error('Error al verificar conectividad:', error?.message || error);
    });
  }, intervalMs);
}

function configureGraphics(config) {
  const mode = config?.graphics?.mode || process.env.GRAPHICS_MODE || 'auto';

  if (mode === 'software') {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('use-angle', 'swiftshader');
    app.commandLine.appendSwitch('use-gl', 'swiftshader');
    return;
  }

  if (mode === 'hardware') {
    return;
  }

  // En Linux ARM dejamos la deteccion automatica de Chromium.
}

async function checkForUpdatesFromMenu(config) {
  if (!autoUpdater) {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Actualizaciones',
      message: 'El modulo de actualizaciones no esta disponible en esta instalacion.',
    });
    return;
  }

  if (!Boolean(config?.autoUpdate?.enabled)) {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Actualizaciones',
      message: 'Las actualizaciones automaticas estan desactivadas en la configuracion.',
    });
    return;
  }

  if (!app.isPackaged) {
    await dialog.showMessageBox({
      type: 'info',
      title: 'Actualizaciones',
      message: 'La busqueda de actualizaciones solo funciona en app empaquetada.',
    });
    return;
  }

  await dialog.showMessageBox({
    type: 'info',
    title: 'Actualizaciones',
    message: 'Buscando actualizaciones...',
  });

  manualUpdateCheckInProgress = true;
  setupAutoUpdater(config);
}

function setupAutoUpdater(config) {
  const updatesEnabled = Boolean(config?.autoUpdate?.enabled);
  const provider = config?.autoUpdate?.provider || process.env.AUTO_UPDATE_PROVIDER || 'generic';
  const feedUrl = config?.autoUpdate?.feedUrl || process.env.AUTO_UPDATE_FEED_URL || '';
  const githubOwner = config?.autoUpdate?.githubOwner || process.env.AUTO_UPDATE_GITHUB_OWNER || '';
  const githubRepo = config?.autoUpdate?.githubRepo || process.env.AUTO_UPDATE_GITHUB_REPO || '';

  if (!autoUpdater || !updatesEnabled || !app.isPackaged) {
    return;
  }

  if (provider === 'generic' && !feedUrl) {
    console.warn('[updater] provider generic requiere autoUpdate.feedUrl');
    return;
  }

  if (provider === 'github' && (!githubOwner || !githubRepo)) {
    console.warn('[updater] provider github requiere githubOwner y githubRepo');
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  if (!updaterHandlersBound) {
    autoUpdater.on('checking-for-update', () => {
      console.log('[updater] revisando actualizaciones...');
    });
    autoUpdater.on('update-available', (info) => {
      console.log('[updater] actualizacion disponible:', info?.version || 'sin version');
      if (manualUpdateCheckInProgress) {
        manualUpdateCheckInProgress = false;
        dialog
          .showMessageBox({
            type: 'info',
            title: 'Actualizaciones',
            message: `Hay una actualizacion disponible (${info?.version || 'nueva version'}). Se descargara automaticamente.`,
          })
          .catch(() => {});
      }
    });
    autoUpdater.on('update-not-available', () => {
      console.log('[updater] no hay actualizaciones disponibles');
      if (manualUpdateCheckInProgress) {
        manualUpdateCheckInProgress = false;
        dialog
          .showMessageBox({
            type: 'info',
            title: 'Actualizaciones',
            message: 'No hay actualizaciones disponibles por ahora.',
          })
          .catch(() => {});
      }
    });
    autoUpdater.on('error', (error) => {
      console.error('[updater] error:', error?.message || error);
      if (manualUpdateCheckInProgress) {
        manualUpdateCheckInProgress = false;
        dialog
          .showMessageBox({
            type: 'error',
            title: 'Actualizaciones',
            message: `No se pudo buscar actualizaciones: ${error?.message || error}`,
          })
          .catch(() => {});
      }
    });
    autoUpdater.on('update-downloaded', () => {
      console.log('[updater] actualizacion descargada, se instalara al cerrar la app');
      const cameFromManualCheck = manualUpdateCheckInProgress;
      manualUpdateCheckInProgress = false;

      if (Boolean(config?.kiosk)) {
        dialog
          .showMessageBox({
            type: 'info',
            title: 'Actualizacion lista',
            message: 'Se descargo una actualizacion y se reiniciara la app para instalarla ahora.',
            buttons: ['Reiniciar ahora'],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          })
          .then(() => {
            autoUpdater.quitAndInstall();
          })
          .catch(() => {});
        return;
      }

      dialog
        .showMessageBox({
          type: 'info',
          title: 'Actualizacion lista',
          message: cameFromManualCheck
            ? 'La actualizacion ya se descargo. Puedes reiniciar ahora para instalarla.'
            : 'Se descargo una actualizacion en segundo plano. Puedes reiniciar ahora para instalarla.',
          buttons: ['Reiniciar ahora', 'Despues'],
          defaultId: 0,
          cancelId: 1,
          noLink: true,
        })
        .then((result) => {
          if (result.response === 0) {
            autoUpdater.quitAndInstall();
          }
        })
        .catch(() => {});
    });
    updaterHandlersBound = true;
  }

  if (provider === 'generic') {
    autoUpdater.setFeedURL({
      provider: 'generic',
      url: feedUrl,
    });
  }

  if (provider === 'github') {
    autoUpdater.setFeedURL({
      provider: 'github',
      owner: githubOwner,
      repo: githubRepo,
      private: Boolean(config?.autoUpdate?.private),
      token: process.env.GH_TOKEN || '',
    });
  }

  autoUpdater.checkForUpdatesAndNotify().catch((error) => {
    console.error('[updater] fallo al buscar actualizaciones:', error?.message || error);
  });
}

async function createWindow(config) {
  const runtimePrefs = loadRuntimePrefs();
  const attemptedHttpFallback = new Set();
  const fixedWindowTitle = config.name || config.windowTitle || 'WebApp';
  const shouldStartFullscreen = Boolean(config.fullscreen) || Boolean(runtimePrefs?.startInFullscreen);
  const shouldStartMaximized = !shouldStartFullscreen && Boolean(runtimePrefs?.startMaximized);
  const runtimeIconPath = resolveRuntimeIconPath(config);

  const win = new BrowserWindow({
    title: fixedWindowTitle,
    width: config.width || 1280,
    height: config.height || 800,
    fullscreen: shouldStartFullscreen,
    kiosk: Boolean(config.kiosk),
    autoHideMenuBar: Boolean(config.kiosk),
    ...(runtimeIconPath && process.platform !== 'darwin' ? { icon: runtimeIconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: true,
    },
  });

  if (shouldStartMaximized) {
    win.maximize();
  }

  if (config.userAgent) {
    win.webContents.setUserAgent(config.userAgent);
  }

  const handleCredentialDeepLink = (event, targetUrl) => {
    if (!targetUrl || !targetUrl.startsWith('appcred://')) {
      return false;
    }

    event.preventDefault();
    if (targetUrl === 'appcred://open-input') {
      requestAndApplyCredential(win, config, runtimePrefs).catch((error) => {
        console.error('No se pudo aplicar complemento URL desde pantalla inicial:', error?.message || error);
      });
    }
    return true;
  };

  win.webContents.on('will-navigate', (event, targetUrl) => {
    handleCredentialDeepLink(event, targetUrl);
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) {
      return;
    }

    const looksLikeCertError = /CERT|certificate|SSL|TLS/i.test(String(errorDescription || ''));
    const isHttpsUrl = typeof validatedURL === 'string' && validatedURL.startsWith('https://');

    if (
      resolveForceHttp(config, runtimePrefs) &&
      looksLikeCertError &&
      isHttpsUrl &&
      !attemptedHttpFallback.has(validatedURL)
    ) {
      const httpUrl = validatedURL.replace(/^https:/, 'http:');
      attemptedHttpFallback.add(validatedURL);
      console.warn('[nav] certificado HTTPS invalido, reintentando por HTTP:', httpUrl);
      loadTargetUrlOrShowError(win, httpUrl).catch((error) => {
        console.error('No se pudo aplicar fallback HTTP:', error?.message || error);
      });
      return;
    }

    console.error('[nav] did-fail-load:', {
      errorCode,
      errorDescription,
      validatedURL,
    });
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url && url.startsWith('appcred://')) {
      requestAndApplyCredential(win, config, runtimePrefs).catch((error) => {
        console.error('No se pudo aplicar complemento URL desde enlace:', error?.message || error);
      });
      return { action: 'deny' };
    }

    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Evita que el title de la pagina web cambie el titulo nativo de la ventana.
  win.webContents.on('page-title-updated', (event) => {
    event.preventDefault();
    win.setTitle(fixedWindowTitle);
  });

  buildAppMenu(win, config, runtimePrefs);
  await loadWelcomePage(win, config);

  if (win.isDestroyed()) {
    return;
  }

  await loadWebAppWithConnectivityCheck(win, config);
  win.setTitle(fixedWindowTitle);
  startConnectivityMonitoring(win, config);
}

const startupConfig = readConfigFromEnv();

applyAppIdentity(startupConfig);

configureGraphics(startupConfig);
app.commandLine.appendSwitch('disable-features', 'TranslateUI');

app.whenReady().then(() => {
  const config = parseConfig();
  applyAppIdentity(config);
  applyDockIconIfNeeded(resolveRuntimeIconPath(config));
  createWindow(config).catch((error) => {
    console.error('No se pudo crear la ventana principal:', error?.message || error);
  });
  setupAutoUpdater(config);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(config).catch((error) => {
        console.error('No se pudo recrear la ventana principal:', error?.message || error);
      });
    }
  });
});

app.on('window-all-closed', () => {
  stopConnectivityMonitoring();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
