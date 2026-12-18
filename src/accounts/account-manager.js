import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'

import { Boom } from '@hapi/boom'
import pino from 'pino'
import makeWASocket, {
    Browsers,
    DisconnectReason,
    downloadMediaMessage,
    fetchLatestWaWebVersion,
    getBinaryNodeChild,
    proto,
} from '@whiskeysockets/baileys'

import { createDatabaseAuthState } from '../baileys/auth-store.js'
import { readSavedContacts } from '../baileys/contact-sync.js'
import { resolveStoredMediaPath, storedMediaPath } from '../storage/paths.js'
import { extractMediaMetadata, extractText, hasMessageContent, messageContentType, serializeMessage } from '../messages/message-utils.js'
import {
    MEDIA_DIRECTORY,
    addOutboxItem,
    addActivityEvent,
    addServiceContact,
    contactLabel,
    createAccount as createAccountRow,
    deleteMessages,
    deleteAccountAuthState,
    deleteAccountData,
    exportMessages,
    findContact,
    findMessagesById,
    getAccount,
    getChat,
    getContact,
    getMessage,
    getOldestMessage,
    getOutboxByIdempotencyKey,
    isKnownContact,
    listAccounts,
    listContacts,
    listConversations,
    listGroupParticipants,
    listMessages,
    listUnmappedContactLids,
    listOutbox,
    listPendingPairings,
    loadCreds,
    listActivity,
    markContactKnown,
    recordReaction,
    recordReceipt,
    recoverInflightOutbox,
    saveContactAlias,
    setSyncState,
    transaction,
    updateAccount,
    updateMedia,
    updateMessageDelivery,
    updateOutboxItem,
    updateActivityByRequestId,
    upsertChat,
    upsertContact,
    upsertGroup,
    upsertMessage,
} from '../storage/store.js'


const MEDIA_EXTENSIONS = new Map([
    ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'],
    ['video/mp4', 'mp4'], ['video/3gpp', '3gp'], ['audio/ogg', 'ogg'],
    ['audio/mpeg', 'mp3'], ['audio/mp4', 'm4a'], ['audio/aac', 'aac'],
    ['application/pdf', 'pdf'],
])
const MAX_RECONNECT_DELAY_MS = 60_000
const BAILEYS_LOGGER = pino({ level: 'silent' })
const DISCONNECT_REASONS = new Set(['conflict', 'device_removed', 'replaced', 'logged_out', 'bad_session',
    'restart required', 'not-authorized', 'policy-violation', 'system-shutdown'])
const MISSING_AUTH_MESSAGE = 'Saved WhatsApp credentials are missing. Choose “Pair again” to recover this account.'

function disconnectReason(error) {
    const streamReason = /^Stream Errored \(([^)]+)\)$/.exec(error?.message || '')?.[1]
    const reason = [error?.data?.attrs?.type, error?.data?.type, error?.data?.tag, streamReason]
        .find(value => DISCONNECT_REASONS.has(value))
    if (reason) return reason
    if (error?.message === 'Connection Failure') return 'connection failure'
    return null
}


function normalizePhone(value) {
    return String(value ?? '').replace(/\D/g, '')
}


function safeSegment(value) {
    const normalized = String(value || 'unknown')
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '').slice(0, 64)
    return normalized || 'unknown'
}


function extensionFor(mimetype) {
    return MEDIA_EXTENSIONS.get(String(mimetype || '').split(';', 1)[0].toLowerCase()) || 'bin'
}


function jidPhone(value) {
    return String(value || '').split('@', 1)[0].split(':', 1)[0]
}


function isSupportedRecipientJid(jid) {
    return /^\d{4,20}(?::\d+)?@(?:s\.whatsapp\.net|lid)$/.test(jid)
        || /^\d{4,30}(?:-\d{4,30})?@g\.us$/.test(jid)
}


function publicAccount(account, runtime = null) {
    if (!account) return null
    return {
        id: account.id,
        name: account.name,
        phone: account.phone,
        status: runtime?.status || account.status,
        connected: runtime?.status === 'connected',
        qrAvailable: Boolean(runtime?.qr),
        pairingPending: Boolean(account.pairing_pending),
        needsPairing: ['logged_out', 'recovery_required'].includes(runtime?.status || account.status),
        reconnectAttempt: runtime?.reconnectAttempt || 0,
        nextReconnectAt: runtime?.nextReconnectAt || null,
        lastConnectedAt: account.last_connected_at,
        lastError: account.last_error,
        syncStatus: account.sync_status,
        syncType: account.sync_type,
        syncProgress: account.sync_progress,
        syncUpdatedAt: account.sync_updated_at,
        createdAt: account.created_at,
    }
}


export class AccountManager {
    constructor() {
        this.sessions = new Map()
        this.groupJoins = new Map()
        this.shuttingDown = false
        this.webVersion = undefined
        this.webVersionExpires = 0
        const recovered = recoverInflightOutbox()
        if (recovered) console.log(`Marked ${recovered} interrupted outbox send(s) uncertain; none were retried.`)
    }

    listAccounts() {
        return listAccounts().map((account) => publicAccount(account, this.sessions.get(account.id)))
    }

    getAccount(accountId) {
        const account = getAccount(accountId)
        return publicAccount(account, account ? this.sessions.get(account.id) : null)
    }

    listConversations(accountId, query, options) {
        return listConversations(accountId, query, options)
    }

    listMessages(accountId, chatJid, options) {
        return listMessages(accountId, chatJid, options)
    }

    listContacts(accountId, query, options) {
        return listContacts(accountId, query, options)
    }

    async listGroupParticipants(accountId, groupJid) {
        const participants = listGroupParticipants(accountId, groupJid)
        const socket = this.sessions.get(accountId)?.socket
        const lidMapping = socket?.signalRepository?.lidMapping
        if (!lidMapping?.getPNForLID) return participants
        return Promise.all(participants.map(async (member) => {
            if (member.display_name || !member.participant_jid?.endsWith('@lid')) return member
            try {
                const phoneJid = await lidMapping.getPNForLID(member.participant_jid)
                if (!phoneJid) return member
                const normalizedPhoneJid = phoneJid.replace(/:\d+@/, '@')
                const contact = getContact(accountId, normalizedPhoneJid)
                const displayName = contact?.name || contact?.notify || contact?.verified_name
                return displayName ? { ...member, display_name: displayName } : member
            } catch {
                return member
            }
        }))
    }

    listOutbox(accountId, limit, offset) {
        return listOutbox(accountId, limit, offset)
    }

    listActivity(options) {
        return listActivity(options)
    }

    recordActivity(event) {
        return addActivityEvent(event)
    }

    exportMessages(accountId, options) {
        return exportMessages(accountId, options)
    }

    async startConfiguredAccounts() {
        const accounts = listAccounts()
        for (const { id } of listPendingPairings()) {
            if (await this.cancelPendingPair(id)) continue
            const account = getAccount(id)
            if (!account?.is_active) continue
            if (['logged_out', 'connection_replaced'].includes(account.status)) {
                updateAccount(id, { pairing_pending: 0 })
            }
            accounts.push(account)
        }
        for (const account of accounts) {
            if (!['logged_out', 'recovery_required', 'connection_replaced'].includes(account.status)) {
                this.connectAccount(account.id).catch((error) => this.reportSocketError(account.id, error))
            }
        }
    }

    addAccount(name, { pending = false } = {}) {
        const id = randomUUID()
        const label = name.trim()
        if (!label || label.length > 80) throw new Error('Enter an account name from 1 to 80 characters.')
        createAccountRow({ id, name: label, pending })
        this.connectAccount(id).catch((error) => this.reportSocketError(id, error))
        return this.getAccount(id)
    }

    async cancelPendingPair(accountId) {
        const account = getAccount(accountId)
        if (!account?.pairing_pending) return false
        if (loadCreds(accountId, account.auth_version)?.me?.id) return false
        const session = this.sessions.get(accountId)
        if (session?.status === 'connected') return false
        if (session?.reconnectTimer) clearTimeout(session.reconnectTimer)
        this.sessions.delete(accountId)
        session?.socket?.end(new Error('Pending pairing cancelled.'))
        deleteAccountData(accountId)
        return true
    }

    renameAccount(accountId, name) {
        if (!getAccount(accountId)) throw new Error('Account not found.')
        const normalizedName = String(name || '').trim()
        if (!normalizedName) throw new Error('Account name is required.')
        if (normalizedName.length > 80) throw new Error('Account name must be 80 characters or fewer.')
        updateAccount(accountId, { name: normalizedName })
        return this.getAccount(accountId)
    }

    async reconnect(accountId) {
        const account = getAccount(accountId)
        if (!account) throw new Error('Account not found.')
        if (['logged_out', 'recovery_required'].includes(account.status)) {
            throw new Error('Choose “Pair again” to start a fresh linked-device session.')
        }
        await this.connectAccount(accountId, { force: true })
        return this.getAccount(accountId)
    }

    async repairAccount(accountId) {
        const account = getAccount(accountId)
        if (!account) throw new Error('Account not found.')
        const nextVersion = account.auth_version + 1
        transaction(() => {
            createDatabaseAuthState(accountId, nextVersion)
            updateAccount(accountId, {
                auth_version: nextVersion,
                status: 'authenticating',
                last_error: null,
            })
        })
        await this.connectAccount(accountId, { force: true })
        return this.getAccount(accountId)
    }

    async forgetAuthentication(accountId) {
        const account = getAccount(accountId)
        if (!account) throw new Error('Account not found.')

        const session = this.sessions.get(accountId)
        if (session?.reconnectTimer) clearTimeout(session.reconnectTimer)
        if (session) this.sessions.delete(accountId)

        let remoteLogout = 'not_connected'
        if (session?.socket) {
            if (session.status === 'connected') {
                let timeout
                try {
                    remoteLogout = await Promise.race([
                        session.socket.logout('Account authentication removed by the operator.')
                            .then(() => 'unlinked')
                            .catch(() => 'not_confirmed'),
                        new Promise((resolve) => { timeout = setTimeout(() => resolve('not_confirmed'), 5_000) }),
                    ])
                } finally {
                    clearTimeout(timeout)
                }
            } else {
                session.socket.end(new Error('Account authentication removed by the operator.'))
            }
        }

        transaction(() => {
            deleteAccountAuthState(accountId)
            updateAccount(accountId, {
                auth_version: account.auth_version + 1,
                status: 'logged_out',
                last_error: remoteLogout !== 'unlinked'
                    ? 'Local authentication was removed, but WhatsApp remote logout was not confirmed.'
                    : null,
            })
        })
        return {
            account: this.getAccount(accountId),
            localAuthRemoved: true,
            remoteLogout,
        }
    }

    async deleteAccount(accountId) {
        const session = this.sessions.get(accountId)
        let remoteLogout = 'not_connected'
        if (getAccount(accountId)) {
            const authResult = await this.forgetAuthentication(accountId)
            remoteLogout = authResult.remoteLogout
        } else if (session?.socket) {
            if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
            this.sessions.delete(accountId)
            session.socket.end(new Error('Account and stored data deleted.'))
        }

        const accountMediaPath = resolve(MEDIA_DIRECTORY, safeSegment(accountId))
        const mediaRoot = resolve(MEDIA_DIRECTORY) + sep
        if (!accountMediaPath.startsWith(mediaRoot)) {
            throw new Error('Account media directory escaped the configured media root.')
        }
        const database = deleteAccountData(accountId)

        let mediaRemoved = false
        try {
            await rm(accountMediaPath, { recursive: true, force: true })
            mediaRemoved = true
        } catch {
            mediaRemoved = false
        }
        return { ...database, remoteLogout, mediaRemoved }
    }

    async connectAccount(accountId, { force = false } = {}) {
        if (this.shuttingDown) return
        const account = getAccount(accountId)
        if (!account || !account.is_active) return
        const current = this.sessions.get(accountId)
        if (current && !force) return
        if (current?.reconnectTimer) clearTimeout(current.reconnectTimer)
        this.sessions.delete(accountId)
        current?.socket?.end(new Error('Replacing WhatsApp socket.'))

        const storedCreds = loadCreds(accountId, account.auth_version)
        if (!storedCreds && account.last_connected_at) {
            updateAccount(accountId, { status: 'recovery_required', last_error: MISSING_AUTH_MESSAGE })
            return
        }
        const session = {
            socket: null,
            qr: null,
            status: storedCreds?.me?.id ? 'connecting' : 'authenticating',
            reconnectAttempt: current?.reconnectAttempt || 0,
            reconnectTimer: null,
            authVersion: account.auth_version,
            accountId,
        }
        this.sessions.set(accountId, session)
        const auth = createDatabaseAuthState(accountId, account.auth_version, {
            isCurrent: () => this.sessions.get(accountId) === session,
        })
        updateAccount(accountId, { status: session.status, last_error: null })

        let socket
        try {
            // The bundled Baileys revision can be rejected when WhatsApp updates Web.
            if (Date.now() >= this.webVersionExpires) {
                const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(5_000) })
                if (this.shuttingDown || this.sessions.get(accountId) !== session) return
                if (isLatest) this.webVersion = version
                this.webVersionExpires = Date.now() + (isLatest ? 3_600_000 : 60_000)
            }
            socket = makeWASocket({
                ...(this.webVersion ? { version: this.webVersion } : {}),
                auth: auth.state,
                logger: BAILEYS_LOGGER,
                markOnlineOnConnect: false,
                syncFullHistory: true,
                browser: Browsers.windows('Chrome'),
            })
        } catch (error) {
            session.status = 'failed'
            updateAccount(accountId, { status: 'failed' })
            this.scheduleReconnect(session)
            throw error
        }
        session.socket = socket
        socket.ev.on('creds.update', () => {
            auth.saveCreds().catch((error) => this.reportSocketError(accountId, error))
        })
        this.bindEvents(session, socket)
    }

    bindEvents(session, socket) {
        const accountId = session.accountId
        socket.ev.on('connection.update', (update) => {
            if (this.shuttingDown || this.sessions.get(accountId) !== session) return
            if (update.qr) {
                session.qr = update.qr
                session.status = 'pairing'
                updateAccount(accountId, { status: 'pairing', last_error: null })
            }
            if (update.connection === 'connecting') {
                session.status = session.qr ? 'pairing' : 'connecting'
                updateAccount(accountId, { status: session.status })
                return
            }
            if (update.connection === 'open') {
                session.qr = null
                session.status = 'connected'
                session.reconnectAttempt = 0
                const phone = jidPhone(socket.user?.id || socket.user?.lid)
                const previous = getAccount(accountId)
                transaction(() => {
                    updateAccount(accountId, {
                        status: 'connected',
                        pairing_pending: 0,
                        phone: phone || previous?.phone,
                        last_connected_at: new Date().toISOString(),
                        last_error: null,
                    })
                    if (previous?.pairing_pending) addActivityEvent({accountId,source:'ui',action:'account.add',outcome:'completed'})
                    this.archive?.captureConnection(accountId, 'connected')
                })
                this.restoreContactAliases(session).catch(() => {
                    console.warn('Could not restore cached WhatsApp contact links.')
                })
                if (!previous?.pairing_pending) this.scheduleAutoContactSync(session)
                if (!session.groupMetadataRefreshStarted) {
                    session.groupMetadataRefreshStarted = true
                    this.refreshMissingGroupMetadata(session).catch(() => {
                        console.warn(`Could not refresh group metadata for account ${accountId}.`)
                    })
                }
                return
            }
            if (update.connection === 'close') {
                session.qr = null
                const error = update.lastDisconnect?.error
                const statusCode = error ? new Boom(error).output.statusCode : null
                const reason = disconnectReason(error)
                const loggedOut = statusCode === DisconnectReason.loggedOut
                const replaced = statusCode === DisconnectReason.connectionReplaced
                session.status = loggedOut ? 'logged_out' : replaced ? 'connection_replaced' : 'disconnected'
                const message = loggedOut
                    ? 'WhatsApp logged out this linked device. Choose “Pair again”.'
                    : replaced ? 'WhatsApp replaced this connection. Review the linked device and reconnect manually.'
                        : 'WhatsApp connection closed.'
                const diagnostic = [statusCode, reason].filter(value => value != null).join(', ')
                transaction(() => {
                    const account = getAccount(accountId)
                    const linked = Boolean(loadCreds(accountId, account.auth_version)?.me?.id)
                    updateAccount(accountId, {
                        status: session.status,
                        last_error: diagnostic ? `${message} (${diagnostic})` : message,
                        pairing_pending: (loggedOut || replaced) && linked ? 0 : account.pairing_pending,
                    })
                    if (loggedOut || replaced || session.reconnectAttempt === 0) {
                        addActivityEvent({ accountId, source: 'service', action: 'account.disconnect', outcome: 'failed',
                            details: { status: session.status, statusCode, reason } })
                    }
                    this.archive?.captureConnection(accountId, session.status)
                })
                if (!loggedOut && !replaced) this.scheduleReconnect(session)
            }
        })

        socket.ev.on('messaging-history.set', (history) => {
            this.processHistory(session, history).catch((error) => this.reportSocketError(accountId, error))
        })
        socket.ev.on('messaging-history.status', (historyStatus) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            const completed = historyStatus.status === 'complete'
            const requestId = historyStatus.peerDataRequestSessionId
            transaction(() => {
                setSyncState(accountId, {
                    status: completed ? 'complete' : 'paused',
                    type: String(historyStatus.syncType),
                    progress: completed && historyStatus.explicit ? 100 : null,
                    requestId,
                })
                if (completed && historyStatus.explicit) {
                    session.historyEventId ||= randomUUID()
                    this.archive?.captureProviderEvent('history.completed', [requestId || session.historyEventId,historyStatus.syncType],
                        { accountId,status:'complete',type:String(historyStatus.syncType) })
                }
            })
            updateActivityByRequestId(accountId, requestId, completed ? 'completed' : 'partial', {
                progress: completed ? 100 : null,
            })
        })
        socket.ev.on('messages.upsert', ({ messages, type }) => {
            if (type !== 'notify' && type !== 'append') return
            this.processMessages(session, messages, type).catch((error) => this.reportSocketError(accountId, error))
        })
        const updateContacts = (contacts) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            if (session.contactChangesDuringSync) session.contactChangesDuringSync.push(...contacts)
            transaction(() => contacts.forEach((contact) => upsertContact(accountId, contact)))
            if (session.status === 'connected') {
                this.restoreContactAliases(session).catch(() => {
                    console.warn('Could not restore cached WhatsApp contact links.')
                })
            }
        }
        socket.ev.on('contacts.upsert', updateContacts)
        socket.ev.on('contacts.update', updateContacts)
        socket.ev.on('lid-mapping.update', ({ lid, pn }) => {
            if (this.sessions.get(accountId) === session) saveContactAlias(accountId, lid, pn, true)
        })
        socket.ev.on('chats.upsert', (chats) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            transaction(() => chats.forEach((chat) => upsertChat(accountId, chat)))
        })
        socket.ev.on('chats.update', (chats) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            // Baileys sends new unread messages as deltas on chat updates.
            transaction(() => chats.forEach((chat) => upsertChat(accountId, chat, { unreadDelta: true })))
        })
        socket.ev.on('groups.upsert', (groups) => {
            transaction(() => groups.forEach((group) => upsertGroup(accountId, group)))
        })
        socket.ev.on('groups.update', (groups) => {
            transaction(() => groups.forEach((group) => upsertGroup(accountId, group)))
        })
        socket.ev.on('group-participants.update', (event) => {
            socket.groupMetadata(event.id)
                .then((metadata) => upsertGroup(accountId, metadata))
                .catch((error) => this.reportSocketError(accountId, error))
        })
        socket.ev.on('messages.update', (updates) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            transaction(() => {
            for (const item of updates) {
                if (!item.key?.remoteJid || !item.key?.id) continue
                if (item.update?.message) {
                    const { remoteJid,id,participant = '' } = item.key
                    const existing = getMessage(accountId, remoteJid, id, participant)
                    if (existing?.raw && !existing.deleted_at) {
                        const changed = serializeMessage(existing.raw.message) !== serializeMessage(item.update.message)
                        this.saveMessage(accountId, {
                            ...existing.raw,
                            message: item.update.message,
                        }, 'edit')
                        if (changed && !existing.from_me) {
                            this.archive?.captureProviderEvent('message.edited',
                                [remoteJid,id,participant,String(item.update.messageTimestamp || ''),serializeMessage(item.update.message)],
                                { accountId,chatId:remoteJid,senderId:existing.sender_jid,text:extractText({ message:item.update.message }),
                                    type:existing.message_type, previousText:existing.text })
                        }
                    }
                }
                const status = item.update?.status
                if (status !== undefined) updateMessageDelivery(accountId, item.key.remoteJid, item.key.id, String(status))
            }
            })
        })
        socket.ev.on('message-receipt.update', (receipts) => {
            for (const item of receipts) {
                if (!item.key?.remoteJid || !item.key?.id) continue
                const receipt = item.receipt || {}
                recordReceipt(accountId, {
                    chatJid: item.key.remoteJid,
                    messageId: item.key.id,
                    participantJid: receipt.userJid || receipt.participant || '',
                    type: receipt.receiptTimestamp ? 'received' : 'unknown',
                    timestamp: receipt.receiptTimestamp,
                    rawJson: serializeMessage(receipt),
                })
            }
        })
        socket.ev.on('messages.reaction', (reactions) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            transaction(() => {
                for (const { key, reaction } of reactions) this.saveReaction(session, key, reaction)
            })
        })
        socket.ev.on('messages.delete', (event) => {
            if (this.sessions.get(accountId) !== session || this.shuttingDown) return
            transaction(() => {
                if (event.all && event.jid) deleteMessages(accountId, event.jid)
                for (const key of event.keys || []) {
                    if (!key.remoteJid || !key.id) continue
                    const original = getMessage(accountId,key.remoteJid,key.id,key.participant || '')
                    deleteMessages(accountId,key.remoteJid,key.id,key.participant || '')
                    if (original && !original.deleted_at) this.archive?.captureProviderEvent('message.deleted',
                        [key.remoteJid,key.id,key.participant || ''],{ accountId,chatId:key.remoteJid,type:'delete',messageRow:original })
                }
            })
        })
    }

    scheduleAutoContactSync(session) {
        if (session.autoContactSyncDone || session.contactChangesDuringSync) return
        if (this.sessions.get(session.accountId) !== session || session.status !== 'connected' || this.shuttingDown) return
        this.syncContacts(session.accountId)
            .then(() => { session.autoContactSyncDone = true })
            .catch(() => {})
    }

    async syncContacts(accountId) {
        const session = this.sessions.get(accountId)
        if (session?.status !== 'connected') throw new Error('Connect this WhatsApp account before syncing.')
        if (session.contactChangesDuringSync) throw new Error('Contact sync is already running for this account.')
        session.contactChangesDuringSync = []
        try {
            const contacts = await readSavedContacts(session.socket, BAILEYS_LOGGER)
            if (this.shuttingDown || this.sessions.get(accountId) !== session || session.status !== 'connected') {
                throw new Error('WhatsApp disconnected during contact sync. Try again once it reconnects.')
            }
            transaction(() => {
                for (const contact of contacts) upsertContact(accountId, contact)
                for (const contact of session.contactChangesDuringSync) upsertContact(accountId, contact)
            })
            await session.restoringContactAliases
            await this.restoreContactAliases(session)
            updateAccount(accountId, { sync_updated_at: new Date().toISOString() })
            session.autoContactSyncDone = true
            return { contacts: contacts.length }
        } finally {
            session.contactChangesDuringSync = null
        }
    }

    restoreContactAliases(session) {
        if (session.restoringContactAliases) return session.restoringContactAliases
        session.restoringContactAliases = this.loadContactAliases(session).finally(() => {
            session.restoringContactAliases = null
        })
        return session.restoringContactAliases
    }

    async loadContactAliases(session) {
        const { accountId, socket } = session
        const mapping = socket?.signalRepository?.lidMapping
        if (!mapping?.getPNsForLIDs) return
        const ids = listUnmappedContactLids(accountId)
        for (let offset = 0; offset < ids.length; offset += 200) {
            const pairs = await mapping.getPNsForLIDs(ids.slice(offset, offset + 200))
            if (this.shuttingDown || this.sessions.get(accountId) !== session) return
            transaction(() => {
                for (const { lid, pn } of pairs || []) saveContactAlias(accountId, lid, pn)
            })
        }
    }

    async refreshMissingGroupMetadata(session) {
        const accountId = session.accountId
        const socket = session.socket
        if (typeof socket?.groupMetadata !== 'function') return
        const groups = this.listConversations(accountId)
            .filter((chat) => chat.is_group && !chat.group_subject)
            .slice(0, 25)
        for (const group of groups) {
            if (this.sessions.get(accountId) !== session || session.status !== 'connected') return
            try {
                const metadata = await socket.groupMetadata(group.jid)
                if (metadata?.subject) upsertGroup(accountId, metadata)
            } catch {
                console.warn(`Could not refresh group metadata for account ${accountId}.`)
            }
        }
    }

    async processHistory(session, history) {
        const accountId = session.accountId
        if (this.sessions.get(accountId) !== session || this.shuttingDown) return
        transaction(() => {
            for (const { lid, pn } of history.lidPnMappings || []) saveContactAlias(accountId, lid, pn)
            for (const contact of history.contacts || []) upsertContact(accountId, contact, { fromHistory: true })
            for (const chat of history.chats || []) upsertChat(accountId, chat)
            for (const group of history.groups || []) upsertGroup(accountId, group)
            for (const message of history.messages || []) this.saveMessage(accountId, message, 'history')
        })
        if (history.contacts?.length && session.status === 'connected') {
            this.restoreContactAliases(session).catch(() => {
                console.warn('Could not restore cached WhatsApp contact links.')
            })
        }
        if (session.status === 'connected') this.scheduleAutoContactSync(session)
        setSyncState(accountId, {
            status: history.progress === 100 ? 'complete' : 'syncing',
            type: String(history.syncType ?? ''),
            progress: history.progress,
            isLatest: history.isLatest,
            chunk: true,
            requestId: history.peerDataRequestSessionId,
        })
        if (history.messages?.length && !getAccount(accountId)?.pairing_pending) {
            addActivityEvent({accountId,source:'sync',action:'sync.indexed',outcome:'completed',
                details:{count:history.messages.length}})
        }
        if (history.progress === 100) {
            updateActivityByRequestId(accountId, history.peerDataRequestSessionId, 'completed', { progress: 100 })
        }
        const knownMedia = (history.messages || []).filter((message) => this.shouldAutoDownload(accountId, message))
        for (const message of knownMedia) {
            await this.downloadMessageMedia(accountId, message.key.remoteJid, message.key.id, session,
                message.key.participant || '').catch(() => {})
        }
    }

    async processMessages(session, messages, eventType) {
        const accountId = session.accountId
        if (this.sessions.get(accountId) !== session || this.shuttingDown) return
        const candidates = []
        let indexed = 0
        transaction(() => {
            for (const message of messages) {
                const chatJid = message.key?.remoteJid
                if (!chatJid || chatJid === 'status@broadcast' || !message.key?.id) continue
                const autoDownload = this.shouldAutoDownload(accountId, message, eventType === 'notify')
                const waitForMedia = autoDownload && eventType === 'notify' && !message.key.fromMe
                if (this.saveMessage(accountId, message, eventType, waitForMedia)) indexed++
                // The Baileys event buffer folds reactions into the target upsert in the same batch.
                for (const reaction of message.reactions || []) this.saveReaction(session, message.key, reaction)
                if (autoDownload) candidates.push(message.key)
            }
            if (indexed && !getAccount(accountId)?.pairing_pending) {
                addActivityEvent({accountId,source:'sync',action:'message.indexed',outcome:'completed',details:{count:indexed}})
            }
        })
        for (const { remoteJid, id, participant = '' } of candidates) {
            if (this.shuttingDown) break
            try {
                await this.downloadMessageMedia(accountId, remoteJid, id, session, participant || '')
            } catch { /* The download records its failure before the receiver is released. */ }
            if (!this.shuttingDown) this.archive?.settleIncomingMedia?.(accountId, remoteJid, id, participant || '')
        }
    }

    saveReaction(session, target, reaction) {
        const key = reaction?.key
        if (!target?.remoteJid || !target.id || !key?.remoteJid || target.remoteJid === 'status@broadcast') return
        const { accountId } = session
        const senderJid = key.fromMe ? session.socket.user?.id || '__self__'
            : key.participantAlt || key.participant || key.remoteJidAlt || key.remoteJid
        if (!key.fromMe) saveContactAlias(accountId, key.participant || key.remoteJid, senderJid)

        const chatIds = new Set([target.remoteJid,target.remoteJidAlt,key.remoteJidAlt].filter(Boolean))
        let original = getMessage(accountId, target.remoteJid, target.id, target.participant || '')
        if (!original) {
            // A reaction may use the chat's alternate JID or omit the stored group participant.
            const matches = findMessagesById(accountId, target.id).filter(row => chatIds.has(row.chat_jid) ||
                chatIds.has(row.raw?.key?.remoteJidAlt))
            if (matches.length === 1) original = matches[0]
        }
        const chatId = original?.chat_jid || target.remoteJid
        const participant = original?.participant_jid ?? (target.participant || '')
        const text = reaction.text || ''
        const timestamp = Number(reaction.senderTimestampMs) || null
        recordReaction(accountId, chatId, target.id, participant, { senderJid,text,timestamp })
        if (!key.fromMe && (key.id || timestamp)) this.archive?.captureProviderEvent('message.reaction',
            [chatId,target.id,participant,senderJid,key.id || timestamp,text],
            { accountId,chatId,senderId:senderJid,text,type:'reaction',messageRow:original,
                direction:target.fromMe ? 'outbound' : 'inbound',reactionTimestamp:timestamp })
    }

    saveMessage(accountId, message, eventType, waitForMedia = false) {
        const key = message.key || {}
        const chatJid = key.remoteJid
        if (!chatJid || !key.id || chatJid === 'status@broadcast') return false
        const media = extractMediaMetadata(message)
        if (media && waitForMedia) media.status = 'queued'
        const extractedText = extractText(message)
        const text = extractedText?.trim() ? extractedText : null
        const messageType = media?.messageType || messageContentType(message)
        if (!hasMessageContent({ type: messageType, text, media })) {
            saveContactAlias(accountId, chatJid, key.remoteJidAlt)
            return false
        }
        const pushName = key.fromMe ? null : contactLabel(message.pushName)
        if (chatJid && pushName) {
            saveContactAlias(accountId, chatJid, key.remoteJidAlt)
            upsertContact(accountId, { id: chatJid, notify: pushName }, { fromHistory: eventType === 'history' })
        }
        const chat = getChat(accountId, chatJid)
        const isGroup = chatJid?.endsWith('@g.us')
        const chatName = isGroup
            ? chat?.group_metadata?.subject || chat?.name
            : contactLabel(chat?.name) || pushName
        if (chatJid) upsertChat(accountId, { id: chatJid, name: isGroup && chat?.group_metadata?.subject ? chat.group_metadata.subject : chatName })
        const inserted = upsertMessage(accountId, {
            message,
            chatJid,
            messageId: key.id,
            participantJid: key.participant || '',
            rawJson: serializeMessage(message),
            text,
            messageType,
            media,
            eventType,
        })
        if (inserted && !getAccount(accountId)?.pairing_pending && ['notify','sent'].includes(eventType) && isSupportedRecipientJid(chatJid)) {
            const row = getMessage(accountId, chatJid, key.id, key.participant || '')
            if (eventType === 'sent' || key.fromMe) this.archive?.captureSent?.(row)
            else this.archive?.captureIncoming(row, waitForMedia)
        }
        return inserted
    }

    shouldAutoDownload(accountId, message, includeGroupSenders = false) {
        const metadata = extractMediaMetadata(message)
        const key = message.key
        const chatJid = key?.remoteJid
        if (!metadata || !chatJid || chatJid === 'status@broadcast') return false
        if (chatJid.endsWith('@g.us')) {
            return includeGroupSenders && !key.fromMe &&
                isKnownContact(accountId, key.participant, key.participantAlt, message.participant)
        }
        return isKnownContact(accountId, chatJid, key.remoteJidAlt, key.participant, key.participantAlt)
    }

    async downloadMessageMedia(accountId, chatJid, messageId, givenSession = null, participantJid = null) {
        const row = getMessage(accountId, chatJid, messageId, participantJid)
        if (!row || row.deleted_at || !row.raw) throw new Error('Message is unavailable for media download.')
        this.mediaDownloads ??= new Map()
        const key = JSON.stringify([accountId,chatJid,messageId,row.participant_jid])
        if (this.mediaDownloads.has(key)) return this.mediaDownloads.get(key)
        const download = this.downloadStoredMedia(row,givenSession).catch(error => {
            if (row.media_kind) updateMedia(accountId, chatJid, messageId, {
                status: 'failed', error: 'Media download failed; request it again while the account is connected.',
            }, row.participant_jid)
            throw error
        }).finally(() => this.mediaDownloads.delete(key))
        this.mediaDownloads.set(key,download)
        return download
    }

    async downloadStoredMedia(row, givenSession) {
        const { account_id:accountId,chat_jid:chatJid,message_id:messageId } = row
        const meta = extractMediaMetadata(row.raw)
        if (!meta) throw new Error('This message has no downloadable media.')
        if (row.media_status === 'downloaded' && row.media_path) {
            try {
                if ((await stat(resolveStoredMediaPath(row.media_path))).isFile()) return row.media_path
            } catch { /* Retrieve the file again if the cache entry is missing. */ }
        }
        const session = givenSession || this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected') throw new Error('This WhatsApp account is not connected.')
        const saveMedia = (fields) => updateMedia(accountId, chatJid, messageId, fields, row.participant_jid)
        saveMedia({ status: 'downloading' })

        const date = new Date((Number(row.message_timestamp) || Date.now() / 1000) * 1000)
        const yyyy = String(date.getUTCFullYear())
        const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
        const dd = String(date.getUTCDate()).padStart(2, '0')
        const group = chatJid.endsWith('@g.us')
        const chat = getChat(accountId, chatJid)
        const label = group ? (chat?.name || chatJid) : (findContact(accountId, chatJid)[0]?.name || chat?.name || jidPhone(chatJid))
        const folder = group ? 'groups' : 'direct'
        const chatDirectory = `${safeSegment(label)}--${safeSegment(chatJid)}`
        const directory = resolve(MEDIA_DIRECTORY, safeSegment(accountId), folder, chatDirectory, yyyy, mm, dd)
        const mediaRoot = resolve(MEDIA_DIRECTORY) + sep
        if (!directory.startsWith(mediaRoot)) throw new Error('Media directory escaped the configured root.')
        await mkdir(directory, { recursive: true })
        const extension = extensionFor(meta.mimetype)
        const filename = `${safeSegment(messageId)}${row.participant_jid ? '--' + safeSegment(row.participant_jid) : ''}.${extension}`
        const finalPath = join(directory, filename)
        const partialPath = `${finalPath}.part`
        try {
            await access(finalPath)
            const relativePath = storedMediaPath(finalPath)
            saveMedia({ status: 'downloaded', path: relativePath })
            return relativePath
        } catch { /* download below */ }

        try {
            const stream = await downloadMediaMessage(row.raw, 'stream', {}, {
                logger: { info() {}, warn() {}, error() {}, debug() {}, trace() {}, child() { return this } },
                reuploadRequest: session.socket.updateMediaMessage,
            })
            await pipeline(stream, createWriteStream(partialPath, { flags: 'w' }))
            await rename(partialPath, finalPath)
            const relativePath = storedMediaPath(finalPath)
            saveMedia({ status: 'downloaded', path: relativePath })
            return relativePath
        } catch (error) {
            await rm(partialPath, { force: true }).catch(() => {})
            throw error
        }
    }

    async requestOlderHistory(accountId, chatJid, count = 50) {
        const session = this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected') throw new Error('This WhatsApp account is not connected.')
        const oldest = getOldestMessage(accountId, chatJid)
        if (!oldest?.raw?.key || !oldest.message_timestamp) throw new Error('No stored message is available as an older-history cursor for this chat.')
        const boundedCount = Math.min(Math.max(Number(count) || 50, 1), 100)
        setSyncState(accountId, { status: 'syncing', type: String(proto.HistorySync.HistorySyncType.ON_DEMAND) })
        const requestId = await session.socket.fetchMessageHistory(boundedCount, oldest.raw.key, Number(oldest.message_timestamp))
        setSyncState(accountId, { status: 'syncing', type: String(proto.HistorySync.HistorySyncType.ON_DEMAND), requestId })
        return { requestId, count: boundedCount }
    }

    addContact(accountId, input) {
        const name = String(input.name || '').trim()
        const phone = normalizePhone(input.phone)
        if (!name || !/^\d{10,15}$/.test(phone)) throw new Error('Provide a contact name and a valid phone number.')
        const jid = `${phone}@s.whatsapp.net`
        addServiceContact(accountId, { jid, phone, name, isKnown: input.isKnown !== false })
        return getContact(accountId, jid)
    }

    async saveContactToPhone(accountId, input) {
        const session = this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected') throw new Error('Connect this WhatsApp account before saving a contact.')
        const name = String(input.name || '').trim()
        const phone = normalizePhone(input.phone)
        if (!name || !/^\d{10,15}$/.test(phone)) throw new Error('Provide a contact name and a valid phone number.')
        const pnJid = `${phone}@s.whatsapp.net`
        const contact = getContact(accountId, pnJid)
        if (contact?.phone !== phone) {
            const results = await session.socket.onWhatsApp(phone)
            if (!results?.some(result => result.exists && result.jid === pnJid)) {
                throw new Error('WhatsApp could not verify this number. Check the number and country code.')
            }
        }
        const lidJid = contact?.jid.endsWith('@lid') ? contact.jid : undefined
        try {
            await session.socket.addOrEditContact(pnJid, {
                fullName: name, pnJid, lidJid, saveOnPrimaryAddressbook: true,
            })
        } catch {
            // The write can reach WhatsApp even if the local request fails.
        }
        const contacts = await readSavedContacts(session.socket, BAILEYS_LOGGER).catch(() => [])
        const saved = contacts.find(row => (row.phoneNumber === pnJid || row.id === pnJid)
            && row.name === name && row.syncToPhone === true)
        if (!saved) return { status: 'unconfirmed' }
        upsertContact(accountId, saved)
        return { status: 'whatsapp_verified', contact: getContact(accountId, pnJid) }
    }

    updateContact(accountId, input) {
        const jid = String(input.jid || '').trim()
        const contact = getContact(accountId, jid)
        if (!contact) throw new Error('Contact not found in this account.')
        const isKnown = input.isKnown === true || input.isKnown === 'true'
        if (input.name == null) {
            markContactKnown(accountId, contact.jid, isKnown)
        } else {
            const name = String(input.name).trim()
            if (!name) throw new Error('Contact name is required.')
            addServiceContact(accountId, { jid: contact.jid, phone: contact.phone, name, isKnown })
        }
        return getContact(accountId, jid)
    }

    async joinGroup(accountId, invite) {
        const link = typeof invite === 'string' ? invite.trim() : ''
        const code = /^https:\/\/chat\.whatsapp\.com\/([A-Za-z0-9_-]{1,128})\/?(?:\?[^\s#]*)?(?:#[^\s]*)?$/i.exec(link)?.[1]
        if (!code) throw new Error('Provide a valid https://chat.whatsapp.com invite link.')
        const session = this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected' || this.getAccount(accountId)?.pairingPending) {
            throw new Error('Use an exact, connected WhatsApp account ID from accounts.')
        }
        const key = `${accountId}:${code}`
        const inFlight = this.groupJoins.get(key)
        if (inFlight) return inFlight

        const operation = this.acceptGroupInvite(accountId, session, code)
        this.groupJoins.set(key, operation)
        try {
            return await operation
        } finally {
            this.groupJoins.delete(key)
        }
    }

    async acceptGroupInvite(accountId, session, code) {
        const { socket } = session
        let group
        try {
            group = await socket.groupGetInviteInfo(code)
        } catch (error) {
            if (error?.data === 410) throw new Error('WhatsApp says this invite link has been revoked (code 410).')
            if (error?.data === 406) throw new Error('WhatsApp says this invite link is invalid (code 406).')
            if (Number.isInteger(error?.data)) throw new Error(`WhatsApp rejected the invite lookup (code ${error.data}).`)
            throw new Error('WhatsApp could not look up this invite. Check that the link is active and the account is connected.')
        }
        const groupId = group?.id
        if (!groupId || !groupId.endsWith('@g.us') || !isSupportedRecipientJid(groupId)) {
            throw new Error('WhatsApp could not verify the group for this invite.')
        }

        const result = { accountId, groupId, groupName: group.subject || null }
        const groups = await socket.groupFetchAllParticipating().catch(() => {
            throw new Error('WhatsApp could not check whether this account already belongs to the group.')
        })
        if (Object.hasOwn(groups, groupId)) return { ...result, status: 'already_member' }
        if (this.sessions.get(accountId) !== session || session.status !== 'connected' || this.shuttingDown) {
            throw new Error('This WhatsApp account disconnected before the join request.')
        }

        try {
            // groupAcceptInvite only returns the JID from a group response, omitting approval responses.
            const response = await socket.query({
                tag: 'iq', attrs: { to: '@g.us', xmlns: 'w:g2', type: 'set' },
                content: [{ tag: 'invite', attrs: { code } }],
            })
            if (getBinaryNodeChild(response, 'membership_approval_request')?.attrs.jid === groupId) {
                return { ...result, status: 'pending_approval' }
            }
        } catch (error) {
            // Baileys puts WhatsApp's explicit rejection code in error.data.
            const status = error?.data
            if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 408) {
                throw new Error(`WhatsApp rejected the group join (code ${status}).`)
            }
        }
        const updatedGroups = await socket.groupFetchAllParticipating().catch(() => null)
        if (updatedGroups && Object.hasOwn(updatedGroups, groupId)) return { ...result, status: 'joined' }
        return { ...result, status: 'uncertain' }
    }

    async send(accountId, input) {
        const session = this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected') throw new Error('This WhatsApp account is not connected.')
        const target = String(input.target || input.phone || '').trim()
        if (!target) throw new Error('A phone number, contact, or chat ID is required.')
        let jid = target
        if (!target.includes('@')) {
            const matches = findContact(accountId, target)
            if (matches.length === 1) jid = matches[0].jid
            else if (matches.length > 1) throw new Error('Contact name is ambiguous; use its phone number or chat ID.')
            else {
                const phone = normalizePhone(target)
                if (!/^\d{10,15}$/.test(phone)) throw new Error('Unknown contact; provide its phone number.')
                const result = await session.socket.onWhatsApp(phone)
                if (!result?.[0]?.exists) throw new Error('This number is not registered on WhatsApp.')
                jid = result[0].jid || `${phone}@s.whatsapp.net`
            }
        }
        if (!isSupportedRecipientJid(jid)) throw new Error('Unsupported WhatsApp chat address.')
        const command = input.command || 'send'
        const text = String(input.text || '')
        const reaction = input.archiveKind === 'react'
        const original = input.archiveOriginal
        const quoted = input.archiveKind === 'reply' ? original?.raw : undefined
        if (reaction && !original?.raw?.key) throw new Error('The original message is unavailable.')
        if (input.archiveKind === 'reply' && !quoted?.message) throw new Error('The quoted message is unavailable.')
        if ((reaction || quoted) && (original.account_id !== accountId || original.chat_jid !== jid || original.deleted_at)) {
            throw new Error('The source message does not belong to the selected WhatsApp chat.')
        }
        if (reaction && (text.length > 16 || (text && (!/\p{Emoji}/u.test(text) ||
            [...new Intl.Segmenter().segment(text)].length !== 1)))) throw new Error('Provide one reaction emoji.')
        if (command === 'send' && !reaction && (!text.trim() || text.length > 4096)) throw new Error('Message text must contain 1 to 4096 characters.')
        if (!['send', 'image', 'video', 'audio', 'voice'].includes(command)) throw new Error('Unsupported send command.')
        const idempotencyKey = String(input.idempotencyKey || randomUUID())
        const existing = getOutboxByIdempotencyKey(accountId, idempotencyKey)
        if (existing) {
            const expected = input.archiveKind || command
            if (existing.chat_jid !== jid || existing.command !== expected || existing.text !== text) {
                throw new Error('That request ID was already used for a different WhatsApp action.')
            }
            return existing
        }

        let content
        if (reaction) content = { react: { text, key: original.raw.key } }
        else if (command === 'send') content = { text }
        else {
            const filePath = String(input.filePath || '')
            if (!filePath || !isAbsolute(filePath)) throw new Error('Media file path must be absolute.')
            const file = await stat(filePath)
            if (!file.isFile()) throw new Error('Media path is not a file.')
            const media = { url: filePath }
            const extension = extname(filePath).toLowerCase()
            if (command === 'image' && !['.jpg', '.jpeg', '.png', '.webp'].includes(extension)) throw new Error('Unsupported image type.')
            if (command === 'video' && !['.mp4', '.3gp'].includes(extension)) throw new Error('Unsupported video type.')
            if ((command === 'audio' || command === 'voice') && !['.ogg', '.opus', '.mp3', '.m4a', '.aac'].includes(extension)) throw new Error('Unsupported audio type.')
            if (command === 'voice' && !['.ogg', '.opus'].includes(extension)) throw new Error('Voice messages must use OGG/Opus.')
            if (command === 'image') content = { image: media, caption: text || undefined }
            if (command === 'video') content = { video: media, caption: text || undefined }
            if (command === 'audio') content = { audio: media, ptt: false }
            if (command === 'voice') content = { audio: media, ptt: true, mimetype: 'audio/ogg; codecs=opus' }
        }

        const id = randomUUID()
        addOutboxItem({ id, accountId, idempotencyKey, chatJid: jid, command: input.archiveKind || command, text, filePath: input.filePath })
        updateOutboxItem(accountId, id, { status: 'sending' })
        try {
            const sent = await session.socket.sendMessage(jid, content, quoted ? { quoted } : undefined)
            const messageId = sent?.key?.id || null
            const status = messageId ? 'sent' : 'uncertain'
            updateOutboxItem(accountId, id, {
                status,
                providerMessageId: messageId,
                error: messageId ? null : 'WhatsApp returned no message ID; delivery is uncertain and was not retried.',
            })
            if (reaction && messageId) {
                const senderJid = session.socket.user?.id || '__self__'
                const timestamp = Date.now()
                transaction(() => {
                    recordReaction(accountId, original.chat_jid, original.message_id, original.participant_jid,
                        { senderJid, text, timestamp })
                    this.archive?.captureProviderEvent('message.reaction',
                        [original.chat_jid,original.message_id,original.participant_jid,senderJid,messageId,text],
                        { accountId,chatId:original.chat_jid,senderId:senderJid,text,type:'reaction',
                            reactionTimestamp:timestamp,reactionAction:text?'added':'removed',messageRow:original })
                })
            } else if (sent?.key?.remoteJid && sent?.key?.id) {
                this.saveMessage(accountId, sent, 'sent')
            }
            return updateOutboxItem(accountId, id, { status, providerMessageId: messageId })
        } catch (error) {
            updateOutboxItem(accountId, id, {
                status: 'uncertain',
                error: 'Send failed after dispatch began; delivery is uncertain and was not retried.',
            })
            throw new Error('Send outcome is uncertain. Check the outbox before retrying; the service did not retry it.')
        }
    }

    async react(accountId, input) {
        const session = this.sessions.get(accountId)
        if (!session?.socket || session.status !== 'connected') throw new Error('This WhatsApp account is not connected.')
        let chatJid = String(input.chatJid || '').trim()
        const messageId = String(input.messageId || '').trim()
        const emoji = input.emoji
        if (!messageId || messageId.length > 200) throw new Error('A valid stored message ID is required.')
        const emojiSegments = typeof emoji === 'string' && emoji.length
            ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(emoji)] : []
        if (typeof emoji !== 'string' || emoji.length > 16 || /[\u0000-\u001f\u007f]/.test(emoji)
            || (emoji.length > 0 && (emojiSegments.length !== 1 || !/\p{Emoji}/u.test(emoji)))) {
            throw new Error('Provide one emoji reaction, or an empty string to remove your reaction.')
        }
        let row
        if (chatJid) {
            if (!isSupportedRecipientJid(chatJid)) throw new Error('A supported direct-chat or group JID is required.')
            row = getMessage(accountId, chatJid, messageId)
        } else {
            const matches = findMessagesById(accountId, messageId)
            if (matches.length > 1) throw new Error('The message ID occurs in more than one chat; provide --chat to identify it.')
            row = matches[0] || null
            chatJid = row?.chat_jid || ''
        }
        if (!row || row.deleted_at) throw new Error('The target message is unavailable in this account and chat.')
        const storedKey = row.raw?.key
        if (!storedKey?.id || storedKey.id !== messageId || storedKey.remoteJid !== chatJid) {
            throw new Error('The target message has no usable stored WhatsApp key; no reaction was sent.')
        }
        try {
            await session.socket.sendMessage(chatJid, { react: { text: emoji, key: storedKey } })
        } catch {
            throw new Error('Reaction outcome is uncertain. Check WhatsApp before retrying; the service did not retry it.')
        }
        return { status: 'reacted', chat_jid: chatJid, messageId, emoji }
    }

    pairingQr(accountId) {
        return this.sessions.get(accountId)?.qr || null
    }

    async downloadMedia(accountId, chatJid, messageId) {
        const conversation = this.listConversations(accountId).find((chat) =>
            chat.jid === chatJid || chat.chat_jids?.includes(chatJid))
        const candidates = [...new Set([chatJid, ...(conversation?.chat_jids || [])])]
        const message = candidates.map((jid) => getMessage(accountId, jid, messageId)).find(Boolean)
        if (!message) throw new Error('Message is unavailable for media download.')
        return this.downloadMessageMedia(accountId, message.chat_jid, messageId)
    }

    getMediaPath(accountId, chatJid, messageId) {
        const conversation = this.listConversations(accountId).find((chat) =>
            chat.jid === chatJid || chat.chat_jids?.includes(chatJid))
        const candidates = [...new Set([chatJid, ...(conversation?.chat_jids || [])])]
        for (const jid of candidates) {
            const mediaPath = getMessage(accountId, jid, messageId)?.media_path
            if (mediaPath) return mediaPath
        }
        return null
    }

    scheduleReconnect(session) {
        if (session.reconnectTimer || this.shuttingDown) return
        session.reconnectAttempt += 1
        const base = Math.min(1_000 * (2 ** Math.min(session.reconnectAttempt - 1, 6)), MAX_RECONNECT_DELAY_MS)
        const delay = Math.round(base * (0.8 + Math.random() * 0.4))
        session.nextReconnectAt = new Date(Date.now() + delay).toISOString()
        session.reconnectTimer = setTimeout(() => {
            session.reconnectTimer = null
            session.nextReconnectAt = null
            if (this.sessions.get(session.accountId) !== session) return
            this.connectAccount(session.accountId, { force: true })
                .catch((error) => this.reportSocketError(session.accountId, error))
        }, delay)
    }

    reportSocketError(accountId, error) {
        if (this.shuttingDown) return
        const message = String(error?.message || 'Unknown service error')
            .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
            .replace(/(token|secret|password|mediaKey|auth)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
            .replace(/[A-Za-z0-9+/=_-]{80,}/g, '[redacted value]')
            .slice(0, 500)
        updateAccount(accountId, { last_error: message })
        console.error(`WhatsApp account ${accountId} error: ${message}`)
    }

    async shutdown() {
        this.shuttingDown = true
        const sessions = [...this.sessions.values()]
        this.sessions.clear()
        await Promise.allSettled(sessions.map(async (session) => {
            if (session.reconnectTimer) clearTimeout(session.reconnectTimer)
            await session.socket?.end(new Error('WhatsApp service shutting down.'))
        }))
    }
}
