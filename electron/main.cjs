// Electron main process. Kept as plain CommonJS so it runs without a build step.
const { app, BrowserWindow, ipcMain, safeStorage, Menu, shell } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { sendNetwork } = require('./network-printer.cjs')
const { sendWindowsPrinter } = require('./windows-printer.cjs')
const { pathToFileURL } = require('node:url')

const DEV_URL = process.env.VITE_DEV_SERVER_URL
const isDev = !!DEV_URL

const live = process.env.STOREFRONT_LIVE === '1' || require('../package.json').storefrontLive === true
if (live) {
  app.setName('StoreFront Till')
  const profile = app.commandLine.getSwitchValue('user-data-dir') || path.join(app.getPath('appData'), 'StoreFront Till')
  fs.mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
}

// One till app per machine: a second instance would fight over IndexedDB and the printer.
if (!app.requestSingleInstanceLock()) {
  app.quit()
}

let win = null

function createWindow() {
  win = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#eceeed',
    title: 'StoreFront Till',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  })

  // Removing the menu frees F10/Alt for till shortcuts.
  Menu.setApplicationMenu(null)
  win.once('ready-to-show', () => win.show())

  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) => {
    const localPermission = ['local-network-access', 'local-network', 'loopback-network'].includes(permission)
    callback(contents === win?.webContents && isAppPage(details.requestingUrl || contents.getURL()) && localPermission)
  })

  if (isDev) {
    win.loadURL(DEV_URL)
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'i') win.webContents.toggleDevTools()
    })
  } else {
    win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }

  // Never navigate the till window away from the app; open external links in the OS browser.
  win.webContents.on('will-navigate', (e, url) => {
    const allowed = isAppPage(url)
    if (!allowed) e.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

app.whenReady().then(() => {
  createWindow()
  app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow())
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

/* ---------- IPC: only the till's own page may call these ---------- */

const APP_FILE_URL = pathToFileURL(path.join(__dirname, '..', 'dist', 'index.html')).href

function isAppPage(url) {
  if (!url) return false
  if (!isDev) return url.split('#')[0] === APP_FILE_URL
  try {
    return new URL(url).origin === new URL(DEV_URL).origin
  } catch {
    return false
  }
}

function trustedSender(event) {
  return event.sender === win?.webContents && isAppPage(event.senderFrame?.url)
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event)) throw new Error('Untrusted IPC sender')
    return fn(...args)
  })
}

/* ---------- Secure token storage (OS-level encryption via safeStorage) ---------- */

const secretsDir = () => path.join(app.getPath('userData'), 'secrets')
const secretFile = (key) => path.join(secretsDir(), `${key.replace(/[^a-z0-9-]/gi, '_')}.bin`)

handle('secure:available', () => safeStorage.isEncryptionAvailable())

handle('secure:set', (key, value) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available')
  if (typeof key !== 'string' || typeof value !== 'string') throw new Error('Invalid arguments')
  fs.mkdirSync(secretsDir(), { recursive: true })
  fs.writeFileSync(secretFile(key), safeStorage.encryptString(value), { mode: 0o600 })
})

handle('secure:get', (key) => {
  try {
    const buf = fs.readFileSync(secretFile(String(key)))
    return safeStorage.decryptString(buf)
  } catch {
    return null
  }
})

handle('secure:remove', (key) => {
  try {
    fs.unlinkSync(secretFile(String(key)))
  } catch {
    /* already gone */
  }
})

/* ---------- ESC/POS printing ---------- */

// The renderer chooses the target, so only printer-like devices are accepted. Anything else
// would let a compromised page write arbitrary files or reach arbitrary LAN services.
const DEVICE_PATTERNS = [/^\/dev\/usb\/lp\d+$/, /^\/dev\/lp\d+$/, /^\/dev\/tty(USB|ACM|S)\d+$/, /^\/dev\/cu\.[\w.-]+$/, /^(\\\\\.\\)?(COM|LPT)\d+$/i]
const RAW_PRINT_PORTS = { min: 9100, max: 9109 }
const HOST_PATTERN = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$|^\[?[0-9a-f:]+\]?$/i

function sendDevice(devicePath, bytes) {
  if (!DEVICE_PATTERNS.some((re) => re.test(devicePath))) {
    return Promise.resolve({ ok: false, error: `${devicePath} is not a supported printer device (use /dev/usb/lp0, /dev/ttyUSB0, COM3 or LPT1)` })
  }
  return new Promise((resolve) => {
    // r+ never creates or truncates a file, so only an existing device node can be written.
    let expired = false
    const timeout = setTimeout(() => {
      expired = true
      resolve({ ok: false, error: 'The printer device timed out. Check for a receipt before retrying.' })
    }, 6000)
    fs.open(devicePath, 'r+', (openErr, fd) => {
      if (expired) {
        if (!openErr) fs.close(fd, () => {})
        return
      }
      if (openErr) {
        clearTimeout(timeout)
        return resolve({ ok: false, error: `Could not open ${devicePath}: ${openErr.message}` })
      }
      fs.write(fd, Buffer.from(bytes), (err, written) => {
        clearTimeout(timeout)
        fs.close(fd, () => {})
        if (err || written !== bytes.length) resolve({ ok: false, error: err?.message ?? 'The printer accepted only part of the job.' })
        else resolve({ ok: true, submitted: true, detail: `Sent ${written} bytes to ${devicePath}` })
      })
    })
  })
}

function mockPrint(bytes) {
  const dir = path.join(app.getPath('userData'), 'mock-printer')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${Date.now()}.bin`)
  fs.writeFileSync(file, Buffer.from(bytes))
  return { ok: true, detail: `Mock printer wrote ${file}` }
}

function validateBytes(bytes) {
  if (!Array.isArray(bytes) || bytes.length > 512 * 1024 || bytes.some((b) => !Number.isInteger(b) || b < 0 || b > 255)) {
    throw new Error('Invalid print data')
  }
}

async function installedPrinters() {
  return (await win.webContents.getPrintersAsync()).map(({ name, displayName }) => ({ name, displayName }))
}

handle('printer:list', () => installedPrinters())

async function dispatch(target, bytes, { previous, drawer = false } = {}) {
  validateBytes(bytes)
  if (!target || typeof target !== 'object') return { ok: false, error: 'No printer configured' }
  if (target.kind === 'windows_raw') {
    if (process.platform !== 'win32') return { ok: false, error: 'Windows receipt queues require the Windows desktop app.' }
    const printers = await installedPrinters()
    if (!printers.some(({ name }) => name === target.queueName)) return { ok: false, error: 'Select an installed Windows receipt printer in Settings.' }
    if (previous && (!Number.isInteger(previous.id) || previous.id < 1 || previous.id > 0xffffffff
      || typeof previous.document !== 'string' || !/^StoreFront receipt [0-9a-f-]{36}$/.test(previous.document))) {
      return { ok: false, error: 'The previous receipt job could not be identified. Check the Windows print queue before reprinting.' }
    }
    const installedPrevious = previous && printers.some(({ name }) => name === previous.queue) ? previous : undefined
    return sendWindowsPrinter(target.queueName, bytes, { previous: installedPrevious, drawer })
  }
  if (target.kind === 'network') {
    const host = String(target.host ?? '').trim()
    const port = Number(target.port) || 9100
    if (!host) return { ok: false, error: 'Printer IP address is missing' }
    if (!HOST_PATTERN.test(host)) return { ok: false, error: `${host} is not a valid printer address` }
    if (!Number.isInteger(port) || port < RAW_PRINT_PORTS.min || port > RAW_PRINT_PORTS.max) {
      return { ok: false, error: `Port ${port} is not a raw printing port (use ${RAW_PRINT_PORTS.min} to ${RAW_PRINT_PORTS.max})` }
    }
    return sendNetwork(host, port, bytes, { checkPaper: !drawer && target.checkPaper === true })
  }
  if (target.kind === 'device') {
    if (!target.devicePath) return { ok: false, error: 'Printer device path is missing' }
    return sendDevice(String(target.devicePath), bytes)
  }
  if (live) return { ok: false, error: 'Configure a physical receipt printer' }
  return mockPrint(bytes)
}

// Keep hardware writes and drawer pulses in the same order across receipt screens.
let printerQueue = Promise.resolve()
function queuePrinterAction(action) {
  const result = printerQueue.then(action)
  printerQueue = result.catch(() => {})
  return result
}

handle('printer:system', async (text, queueName) => {
  if (queueName && !(await installedPrinters()).some(({ name }) => name === queueName)) {
    return { ok: false, error: 'The saved printer is no longer installed. Select a printer in Settings.' }
  }
  if (typeof text !== 'string' || text.length > 20000) return { ok: false, error: 'Invalid receipt text' }
  const printWindow = new BrowserWindow({ show: false, parent: win, webPreferences: { sandbox: true } })
  const escaped = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const html = `<!doctype html><meta charset="utf-8"><style>@page{margin:2mm}body{margin:0}pre{white-space:pre-wrap;font:9pt monospace}</style><pre>${escaped}</pre>`
  try {
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    return await new Promise((resolve) => {
      printWindow.webContents.print({ silent: !!queueName, deviceName: queueName || undefined, printBackground: false, margins: { marginType: 'none' } }, (success, error) => {
        resolve(success ? { ok: true, submitted: true, detail: 'Sent to the system print queue' } : { ok: false, error: error || 'Print cancelled' })
      })
    })
  } finally {
    if (!printWindow.isDestroyed()) printWindow.destroy()
  }
})

handle('printer:raw', (target, bytes, previous) => queuePrinterAction(async () => {
  try {
    return await dispatch(target, bytes, { previous })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}))

handle('printer:drawer', (target) => queuePrinterAction(async () => {
  try {
    return await dispatch(target, [0x1b, 0x70, 0x00, 0x19, 0xfa], { drawer: true })
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}))

handle('app:info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  userData: app.getPath('userData'),
  safeStorage: safeStorage.isEncryptionAvailable(),
}))
