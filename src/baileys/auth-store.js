import { initAuthCreds, proto } from '@whiskeysockets/baileys'

import {
    clearAuthState,
    loadAuthKeys,
    loadCreds,
    saveAuthKeys,
    saveCreds,
} from '../storage/store.js'


export function createDatabaseAuthState(accountId, version, { isCurrent = () => true } = {}) {
    let creds = loadCreds(accountId, version)
    if (!creds) {
        creds = initAuthCreds()
        saveCreds(accountId, version, creds)
    }

    const keys = {
        get: async (type, ids) => {
            if (!isCurrent()) return {}
            const data = loadAuthKeys(accountId, version, type, ids)
            if (type === 'app-state-sync-key') {
                for (const id of Object.keys(data)) {
                    data[id] = proto.Message.AppStateSyncKeyData.fromObject(data[id])
                }
            }
            return data
        },
        set: async (data) => { if (isCurrent()) saveAuthKeys(accountId, version, data) },
        clear: async () => { if (isCurrent()) clearAuthState(accountId, version) },
    }

    return {
        state: { creds, keys },
        saveCreds: async () => { if (isCurrent()) saveCreds(accountId, version, creds) },
    }
}
