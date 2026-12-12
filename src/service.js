import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { CONTROL_HOST, CONTROL_PORT } from './local-address.js'

export async function startService() {
    const server = createServer((_request, response) => {
        response.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
        response.end('WhatsApp is starting.\n')
    })
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(CONTROL_PORT, CONTROL_HOST, () => {
            server.off('error', reject)
            resolve()
        })
    })

    let closeStore
    let archive
    let manager
    let stopping
    const signals = process.platform === 'win32' ? ['SIGINT','SIGTERM','SIGBREAK'] : ['SIGINT','SIGTERM']
    const closeServer = () => new Promise(resolve => {
        const deadline = setTimeout(() => server.closeAllConnections(),5000)
        deadline.unref()
        server.close(() => {
            clearTimeout(deadline)
            resolve()
        })
    })
    let initialized
    const ready = new Promise(resolve => { initialized = resolve })
    function shutdown() {
        stopping ??= (async () => {
            const closed = closeServer()
            await ready
            const archiveResult = await Promise.allSettled([archive?.stop()])
            const resources = [...archiveResult,...await Promise.allSettled([manager?.shutdown(),closed])]
            try {
                closeStore?.()
                if (resources.some(result => result.status === 'rejected')) throw new Error('Shutdown cleanup failed.')
                console.log('WhatsApp stopped.')
            } catch (error) {
                console.error(error.message)
                process.exitCode = 1
            } finally {
                for (const signal of signals) process.removeListener(signal,shutdown)
            }
        })()
        return stopping
    }
    for (const signal of signals) process.on(signal,shutdown)
    try {
        const store = await import('./storage/store.js')
        closeStore = store.closeStore
        const { startControlServer } = await import('./http/control-server.js')
        const { AccountManager } = await import('./accounts/account-manager.js')
        manager = new AccountManager()
        const { startArchive } = await import('./archive/runtime.js')
        archive = startArchive(manager)
        manager.archive = archive
        if (!stopping) await manager.startConfiguredAccounts()
        if (!stopping) await startControlServer(manager, server, shutdown)
        if (!stopping) console.log(`WhatsApp archive: ${store.DATABASE_FILE}\nWhatsApp attachments: ${store.MEDIA_DIRECTORY}`)
    } catch (error) {
        if (!stopping) {
            initialized()
            await shutdown()
            throw error
        }
    } finally {
        initialized()
    }
    return !stopping
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        await startService()
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
