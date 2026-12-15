const { execFile } = require('node:child_process')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

let script

function sendWindowsPrinter(queue, bytes, { previous, drawer = false } = {}) {
  script ??= Buffer.from(readFileSync(path.join(__dirname, 'windows-printer.ps1'), 'utf8'), 'utf16le').toString('base64')
  const document = `StoreFront ${drawer ? 'drawer' : 'receipt'} ${randomUUID()}`
  const request = JSON.stringify({ queue, document, previous, drawer, bytes: Buffer.from(bytes).toString('base64') })

  return new Promise((resolve) => {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      if (error) {
        resolve({ ok: false, error: 'Windows printing did not respond. Check the Windows print queue before retrying.' })
        return
      }
      try {
        const result = JSON.parse(stdout.trim())
        const job = !drawer && result.id > 0 ? { queue, id: result.id, document } : undefined
        resolve(result.ok
          ? { ok: true, submitted: true, detail: drawer ? 'Drawer command sent to Windows' : 'Receipt sent to the Windows print queue', job }
          : { ok: false, error: result.error, job })
      } catch {
        resolve({ ok: false, error: 'Windows returned an unreadable print result. Check the Windows print queue before retrying.' })
      }
    })
    child.stdin.on('error', () => {})
    child.stdin.end(request, 'utf8')
  })
}

module.exports = { sendWindowsPrinter }
