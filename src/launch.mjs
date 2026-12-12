import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import { CONSOLE_URL, CONTROL_HOST, CONTROL_PORT } from './local-address.js'
import { startService } from './service.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const installationId = createHash('sha256').update(root.toLowerCase()).digest('hex').slice(0, 24)
const setupPipe = '\\\\.\\pipe\\whatsapp-dots-' + installationId
const lockfile = new URL('../package-lock.json', import.meta.url)
const installStamp = new URL('../node_modules/.whatsapp-dots-install', import.meta.url)
const controlFile = new URL('../.control/control.json', import.meta.url)

async function acquireSetupLock() {
    const lock = createServer((socket) => socket.destroy())
    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
        try {
            await new Promise((resolve, reject) => {
                lock.once('error', reject)
                lock.listen(setupPipe, () => {
                    lock.off('error', reject)
                    resolve()
                })
            })
            return lock
        } catch (error) {
            if (error.code !== 'EADDRINUSE') throw error
            await delay(500)
        }
    }
    throw new Error('Setup is still running in another window. Wait for that window to finish, then reopen the launcher.')
}

function portInUse() {
    return new Promise((resolve, reject) => {
        const socket = connect({ host: CONTROL_HOST, port: CONTROL_PORT })
        socket.once('connect', () => { socket.destroy(); resolve(true) })
        socket.once('error', (error) => {
            if (error.code === 'ECONNREFUSED') resolve(false)
            else reject(error)
        })
        socket.setTimeout(1_500, () => {
            socket.destroy()
            reject(new Error('Could not check the local WhatsApp port. Try reopening the launcher.'))
        })
    })
}

async function ownServiceIsReady() {
    try {
        const { readToken } = JSON.parse(await readFile(controlFile, 'utf8'))
        if (typeof readToken !== 'string' || !/^[a-f0-9]{64}$/.test(readToken)) return false
        const response = await fetch(new URL('api/v1/status', CONSOLE_URL), {
            headers: { Authorization: 'Bearer ' + readToken },
            redirect: 'error',
            signal: AbortSignal.timeout(2_000),
        })
        if (!response.ok) return false
        const status = await response.json()
        return status.ok === true && Array.isArray(status.accounts)
    } catch {
        return false
    }
}

async function installDependencies() {
    const hash = createHash('sha256').update(await readFile(lockfile)).digest('hex')
    const stamp = [hash, process.platform, process.arch, process.versions.modules].join(':')
    try {
        if ((await readFile(installStamp, 'utf8')) === stamp) {
            await access(new URL('../node_modules/@whiskeysockets/baileys/package.json', import.meta.url))
            await access(new URL('../node_modules/better-sqlite3-multiple-ciphers/package.json', import.meta.url))
            await access(new URL('../node_modules/@primno/dpapi/package.json', import.meta.url))
            return
        }
    } catch { /* Reinstall after a clean checkout or an incomplete installation. */ }

    console.log('Installing WhatsApp dependencies. This may take a few minutes.')
    const status = await new Promise((resolve, reject) => {
        const child = spawn('cmd.exe', ['/d', '/c', 'npm.cmd', 'ci', '--no-fund', '--no-audit'], {
            cwd: root,
            stdio: 'inherit',
        })
        child.once('error', reject)
        child.once('exit', resolve)
    })
    if (status !== 0) {
        throw new Error('Dependency installation failed. Check your internet connection and the npm error above, then reopen the launcher.')
    }
    try {
        await access(new URL('../node_modules/@primno/dpapi/package.json', import.meta.url))
    } catch {
        throw new Error('Windows key protection did not install. Run the launcher again with the official Node.js 24 Windows installer.')
    }
    await writeFile(installStamp, stamp, 'utf8')
}

async function openConsole() {
    console.log('Open ' + CONSOLE_URL + ' in your Windows browser.')
    if (process.argv.includes('--no-browser')) return
    await new Promise((resolve) => {
        const browser = spawn('cmd.exe', ['/d', '/c', 'start', '""', CONSOLE_URL], {
            windowsVerbatimArguments: true,
            stdio: 'ignore',
            windowsHide: true,
        })
        browser.once('error', () => {
            console.log('The browser could not open automatically. Copy the address above into your Windows browser.')
            resolve()
        })
        browser.once('exit', (code) => {
            if (code !== 0) console.log('Copy the address above into your Windows browser.')
            resolve()
        })
    })
}

const portHelp = 'Port 3211 is in use. Close the other app or WhatsApp launcher using port 3211, then reopen this launcher.'
let stoppedDuringStartup = false
try {
    const lock = await acquireSetupLock()
    try {
        if (await portInUse()) {
            if (!await ownServiceIsReady()) throw new Error(portHelp)
            console.log('WhatsApp is already running.')
        } else {
            await installDependencies()
            if (!await startService()) stoppedDuringStartup = true
            else console.log('Keep this window open while you use WhatsApp. Press Ctrl+C to stop.')
        }
    } finally {
        lock.close()
    }
    if (!stoppedDuringStartup) await openConsole()
} catch (error) {
    console.error(error.code === 'EADDRINUSE' ? portHelp : error.message)
    process.exitCode = 1
}
