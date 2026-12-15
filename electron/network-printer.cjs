const net = require('node:net')

function sendNetwork(host, port, bytes, { checkPaper = false, timeoutMs = 6000 } = {}) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    const timeout = setTimeout(() => done({ ok: false, error: `Printer at ${host}:${port} did not respond` }), timeoutMs)
    let finished = false
    function done(result) {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      socket.destroy()
      resolve(result)
    }
    function submit() {
      socket.end(Buffer.from(bytes), () => done({ ok: true, submitted: true, detail: 'Data sent to the printer' }))
    }
    socket.once('error', (error) => done({ ok: false, error: `Printer at ${host}:${port}: ${error.message}` }))
    socket.once('close', () => done({ ok: false, error: 'The printer disconnected before the transfer completed.' }))
    socket.once('connect', () => {
      if (!checkPaper) return submit()
      // DLE EOT 4 requests roll-paper status from compatible bidirectional ESC/POS printers.
      socket.once('data', (data) => {
        const status = data[0]
        if ((status & 0x93) !== 0x12) {
          done({ ok: false, error: 'The printer did not return a valid ESC/POS paper status.' })
        } else if ((status & 0x60) !== 0) {
          done({ ok: false, error: 'Printer is out of paper. Load a roll and close the cover.' })
        } else {
          submit()
        }
      })
      socket.write(Buffer.from([0x10, 0x04, 0x04]))
    })
  })
}

module.exports = { sendNetwork }
