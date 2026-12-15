const { test } = require('node:test')
const assert = require('node:assert/strict')
const net = require('node:net')
const { once } = require('node:events')
const { sendNetwork } = require('./network-printer.cjs')

const host = '127.0.0.1'
const query = Buffer.from([0x10, 0x04, 0x04])
const receipt = Buffer.from('receipt')

async function printer(t, receive) {
  const server = net.createServer(receive)
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return server.address().port
}

test('paper out is reported before any receipt bytes are sent', async (t) => {
  const received = []
  const port = await printer(t, (socket) => socket.on('data', (data) => {
    received.push(data)
    socket.write(Buffer.from([0x72]))
  }))
  const result = await sendNetwork(host, port, receipt, { checkPaper: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /out of paper/)
  assert.deepEqual(Buffer.concat(received), query)
})

test('ready printer receives the receipt without confirming physical output', async (t) => {
  const port = await printer(t, (socket) => socket.once('data', () => socket.write(Buffer.from([0x12]))))
  const result = await sendNetwork(host, port, receipt, { checkPaper: true })
  assert.equal(result.ok, true)
  assert.equal(result.submitted, true)
})

test('a connection lost during the paper check fails the job', async (t) => {
  const port = await printer(t, (socket) => socket.once('data', () => socket.destroy()))
  const result = await sendNetwork(host, port, receipt, { checkPaper: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /disconnect|ECONNRESET/)
})
