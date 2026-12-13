import assert from 'node:assert/strict'
import { Dpapi } from '@primno/dpapi'
import { execFile, fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)

test('repo-local archive and linked accounts survive interrupted pairing and service restarts', { timeout:120_000 }, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wa-recovery-'))
    t.after(() => rm(root, { recursive:true, force:true, maxRetries:4, retryDelay:100 }))
    await cp('src', join(root, 'src'), { recursive:true })
    await writeFile(join(root, 'package.json'), '{"type":"module"}')
    await symlink(resolve('node_modules'), join(root, 'node_modules'), 'junction')

    const storePath = join(root, 'src', 'storage', 'store.js')
    const key = randomBytes(32)
    const storeSource = await readFile(storePath, 'utf8')
    await writeFile(storePath, storeSource.replace('await getDatabaseKey()', JSON.stringify(key.toString('hex'))))
    const managerPath = join(root, 'src', 'accounts', 'account-manager.js')
    const managerSource = await readFile(managerPath, 'utf8')
    await writeFile(managerPath, managerSource.replace('socket = makeWASocket({', 'socket = globalThis.createTestSocket({'))

    const fixture = join(root, 'fixture.mjs')
    await writeFile(fixture, String.raw`
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { Boom } from '@hapi/boom'
import { AccountManager } from './src/accounts/account-manager.js'
import * as store from './src/storage/store.js'

const sockets = []
globalThis.createTestSocket = ({ auth }) => {
    const socket = {
        auth, ev: new EventEmitter(), user: { id:'923000000099@s.whatsapp.net' },
        end() { this.ev.emit('connection.update', { connection:'close' }) },
    }
    sockets.push(socket)
    return socket
}
const manager = new AccountManager()
manager.webVersionExpires = Infinity
manager.restoreContactAliases = async () => {}
manager.refreshMissingGroupMetadata = async () => {}
manager.scheduleAutoContactSync = () => {}
const scanned = 'scanned'
const missing = 'missing'
const abandoned = 'abandoned'

if (process.argv[2] === 'seed') {
    store.createAccount({ id:missing, name:'Missing' })
    store.updateAccount(missing, { status:'connected', last_connected_at:new Date().toISOString() })
    store.createAccount({ id:abandoned, name:'Abandoned', pending:true })
    store.createAccount({ id:scanned, name:'Scanned', pending:true })
    await manager.connectAccount(scanned)
    const socket = sockets[0]
    socket.auth.creds.me = socket.user
    socket.ev.emit('creds.update', { me:socket.user })
    assert.equal(await manager.cancelPendingPair(scanned), false)
    assert.equal(store.getAccount(scanned).pairing_pending, 1)
    process.send('scanned')
    await delay(60_000)
} else if (process.argv[2] === 'recover') {
    await manager.startConfiguredAccounts()
    assert.equal(store.getAccount(abandoned), null)
    assert.equal(manager.getAccount(missing).status, 'recovery_required')
    assert.equal(manager.getAccount(missing).needsPairing, true)
    assert.equal(store.loadCreds(missing, 1), null)
    assert.equal(sockets.length, 1)
    assert.equal(sockets[0].auth.creds.me.id, sockets[0].user.id)
    assert.equal(manager.getAccount(scanned).status, 'connecting')
    sockets[0].ev.emit('connection.update', { connection:'open' })
    assert.equal(manager.getAccount(scanned).pairingPending, false)

    sockets[0].ev.emit('connection.update', { connection:'close', lastDisconnect:{ error:new Boom('Timed out', { statusCode:408 }) } })
    assert.equal(manager.getAccount(scanned).status, 'disconnected')
    assert.ok(manager.getAccount(scanned).nextReconnectAt)
    for (let tick = 0; tick < 50 && sockets.length === 1; tick++) await delay(50)
    assert.equal(sockets.length, 2)
    assert.equal(manager.getAccount(scanned).status, 'connecting')
    assert.equal(sockets[1].auth.creds.me.id, sockets[1].user.id)

    sockets[1].ev.emit('connection.update', { connection:'close', lastDisconnect:{
        error:new Boom('Stream Errored (conflict)', { statusCode:401, data:{ tag:'conflict', attrs:{ type:'device_removed', private:'fixture-secret' } } })
    } })
    assert.equal(manager.getAccount(scanned).status, 'logged_out')
    assert.equal(manager.getAccount(scanned).nextReconnectAt, null)
    const diagnostic = store.listActivity({ accountId:scanned, action:'account.disconnect' }).items[0]
    assert.deepEqual(diagnostic.details, { status:'logged_out', statusCode:401, reason:'device_removed' })
    assert.ok(store.loadCreds(scanned, 1)?.me.id)
} else {
    await manager.startConfiguredAccounts()
    assert.equal(sockets.length, 0)
    assert.equal(manager.getAccount(scanned).status, 'logged_out')
    assert.match(manager.getAccount(scanned).lastError, /401, device_removed/)
    assert.equal(manager.getAccount(missing).status, 'recovery_required')
    await manager.repairAccount(missing)
    assert.equal(store.getAccount(missing).auth_version, 2)
    assert.equal(manager.getAccount(missing).status, 'authenticating')
    assert.equal(sockets.length, 1)
}
await manager.shutdown()
store.closeStore()
`)

    await mkdir(join(root, '.control'))
    const override = join(root, '.control', 'storage.json')
    await writeFile(override, '{}')
    await assert.rejects(run(process.execPath, [fixture, 'seed']), /legacy storage override/)
    await rm(override)

    const child = fork(fixture, ['seed'], { stdio:['ignore','ignore','inherit','ipc'] })
    const exited = once(child, 'exit')
    try {
        const [message] = await Promise.race([
            once(child, 'message'),
            exited.then(([code]) => { throw Error('Seed process exited before saving the scanned identity (' + code + ').') }),
        ])
        assert.equal(message, 'scanned')
    } finally {
        child.kill('SIGKILL')
        await exited
    }
    const entropy = Buffer.from('WhatsApp Dots Agent SQLite key v1', 'utf8')
    const protectedKey = Dpapi.protectData(key, entropy, 'CurrentUser')
    await writeFile(join(root, '.control', 'archive-key.dpapi'), Buffer.from(protectedKey).toString('base64'))
    await writeFile(storePath, storeSource)
    await run(process.execPath, [fixture, 'recover'])
    await run(process.execPath, [fixture, 'verify'])

    const database = join(root, 'data', 'whatsapp.sqlite')
    await rename(database, database + '.backup')
    await assert.rejects(run(process.execPath, [fixture, 'verify']), /WhatsApp archive is missing/)
    await assert.rejects(readFile(database), { code:'ENOENT' })
    await writeFile(database, Buffer.alloc(4096, 1))
    await assert.rejects(run(process.execPath, [fixture, 'verify']), /Unable to open the WhatsApp archive/)
})
