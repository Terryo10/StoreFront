const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const electronRequire = createRequire(require.resolve('electron/package.json'))
const { downloadArtifact } = electronRequire('@electron/get')
const { version } = electronRequire('./package.json')
const checksums = electronRequire('./checksums.json')

async function packageWindows() {
  const arch = process.argv[2] ?? 'x64'
  if (!['x64', 'arm64'].includes(arch)) throw new Error('Use x64 or arm64 for the Windows architecture.')

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'storefront-windows-'))
  try {
    const binary = await downloadArtifact({ version, artifactName: 'electron', platform: 'win32', arch, checksums })
    const name = `StoreFront-Windows-${arch}`
    const runtime = path.join(tmp, name)
    await fs.mkdir(runtime)
    execFileSync('tar', ['-xf', binary, '-C', runtime], { stdio: 'inherit' })
    await fs.rename(path.join(runtime, 'electron.exe'), path.join(runtime, 'StoreFront.exe'))

    const source = path.resolve(__dirname, '..')
    const app = path.join(runtime, 'resources', 'app')
    await fs.mkdir(app, { recursive: true })
    await fs.cp(path.join(source, 'dist'), path.join(app, 'dist'), { recursive: true })
    await fs.mkdir(path.join(app, 'electron'))
    for (const file of ['main.cjs', 'preload.cjs', 'network-printer.cjs', 'windows-printer.cjs', 'windows-printer.ps1']) {
      await fs.copyFile(path.join(__dirname, file), path.join(app, 'electron', file))
    }
    const { version: appVersion } = require('../package.json')
    await fs.writeFile(path.join(app, 'package.json'), JSON.stringify({
      name: 'storefront-till',
      productName: 'StoreFront Till',
      version: appVersion,
      main: 'electron/main.cjs',
      storefrontLive: true,
    }, null, 2))
    const output = path.join(source, 'release', `${name}.zip`)
    await fs.mkdir(path.dirname(output), { recursive: true })
    if (process.platform === 'win32') {
      execFileSync('tar', ['-a', '-cf', output, '-C', tmp, name], { stdio: 'inherit' })
    } else {
      execFileSync('zip', ['-q', '-r', path.join(tmp, name + '.zip'), name], { cwd: tmp, stdio: 'inherit' })
      await fs.copyFile(path.join(tmp, name + '.zip'), output)
    }
    console.log(output)
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

packageWindows().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
