import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import QRCode from 'qrcode'
import { contactLabel, db, markContactKnown } from '../storage/store.js'
import { messageContext, resolveMessage, searchArchive } from '../archive/search.js'
import * as automation from '../archive/automation.js'
import { hasMessageText, messageTypeLabel, visibleMessageSql } from '../messages/message-utils.js'

const assetTypes = new Map([
    ['index.html', 'text/html; charset=utf-8'],
    ['icons.js', 'text/javascript; charset=utf-8'],
    ['api.js', 'text/javascript; charset=utf-8'],
    ['workspace.js', 'text/javascript; charset=utf-8'],
    ['dashboard.js', 'text/javascript; charset=utf-8'],
    ['dashboard.css', 'text/css; charset=utf-8'],
    ['LUCIDE-LICENSE.txt', 'text/plain; charset=utf-8'],
])

const lifetime = 10 * 60 * 1000
const iso = (value) => Number(value) > 0 ? new Date(Number(value) * 1000).toISOString() : null
const titleCase = (value) => String(value || '').replaceAll('_', ' ').replace(/^./, (letter) => letter.toUpperCase())
const nonEmpty = (value, max) => typeof value === 'string' && value.trim() && value.length <= max
function phoneLabel(jid) {
    const digits = /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(jid || '')?.[1]
    return digits ? '+' + digits : null
}
const operationNames = {
    'account.add': 'Account linked', 'account.delete': 'Account deleted', 'account.reconnect': 'Reconnect requested',
    'account.sync': 'Contacts synced', 'account.disconnect': 'WhatsApp disconnected',
    'contact.add': 'Contact added', 'contact.media': 'Contact media handling updated', 'message.send': 'Send completed',
    'message.react': 'Message reaction sent', history: 'Older history requested', 'media.download': 'Media loaded',
    'outbox.cancel': 'Queued send cancelled', 'outbox.delete': 'Outbox record deleted', 'sync.indexed': 'History indexed',
    'message.indexed': 'Message indexed', 'receiver.save': 'Receiver saved', 'receiver.toggle': 'Receiver status changed',
    'receiver.retry': 'Receiver retry requested',
}

function visibleAccount(manager, id) {
    const account = typeof id === 'string' && manager.getAccount(id)
    if (!account || account.pairingPending) throw new Error('WhatsApp account not found.')
    return account
}

function searchAccountMessages({ accountId, chatId, ...filters }) {
    const aliases = accountId && chatId ? db.prepare(`SELECT lid_jid AS jid FROM contact_lid_aliases
        WHERE account_id=? AND phone_jid=? UNION SELECT phone_jid FROM contact_lid_aliases WHERE account_id=? AND lid_jid=?`)
        .all(accountId, chatId, accountId, chatId).map(row => row.jid) : []
    const chatIds = chatId ? [...new Set([chatId, ...aliases])].slice(0, 50) : undefined
    return searchArchive({ ...filters, accountId, chatIds })
}

function accountMessages(accountId, chatId, query, cursor, senderId) {
    const page = searchAccountMessages({ accountId, chatId, senderId, query, cursor, limit:50 })
    return { messages: page.messages.map(dashboardMessage), nextCursor: page.nextCursor }
}

function dashboardMessage(message) {
    const row = resolveMessage(message.ref)
    const reactions = db.prepare(`SELECT r.reaction_jid, r.reaction_text, COALESCE(c.name,c.notify,r.reaction_jid) AS sender,
        (c.phone IS NOT NULL AND c.phone=a.phone) OR substr(r.reaction_jid,1,instr(r.reaction_jid,'@')-1)=a.phone AS own
        FROM message_reactions r JOIN accounts a ON a.id=r.account_id LEFT JOIN contacts c ON c.account_id=r.account_id AND c.jid=r.reaction_jid
        WHERE r.account_id=? AND r.chat_jid=? AND r.message_id=? AND r.participant_jid=? ORDER BY r.updated_at`)
        .all(row.account_id,row.chat_jid,row.message_id,row.participant_jid)
    return {
        id: row.message_id, ref: message.ref, account: message.accountId,
        chat: contactLabel(message.chatName) || phoneLabel(row.chat_jid) || 'Unknown contact',
        chatId: row.chat_jid, sender: row.from_me ? 'You' : message.senderName || phoneLabel(message.senderId) || 'Unknown sender',
        senderId: message.senderId, fromMe: Boolean(row.from_me), participant: row.participant_jid,
        timestamp: iso(row.message_timestamp) || row.captured_at,
        text: (hasMessageText(row.text) ? row.text : row.media_caption) ||
            (!row.media_kind ? messageTypeLabel(row.message_type) : '') || '',
        attachment: row.media_kind ? row.media_caption || titleCase(row.media_kind) : null,
        media: row.media_kind, mediaStatus: row.media_status, hasMedia: Boolean(row.media_kind),
        reactions: reactions.map(r => ({senderId:r.reaction_jid,sender:r.own || r.reaction_jid === '__self__' ? 'You' : r.sender,emoji:r.reaction_text})),
    }
}

function contacts(manager, accountId, query = '') {
    const history = db.prepare(`WITH contact_chats AS (
        SELECT @jid AS jid UNION SELECT @canonicalJid UNION SELECT lid_jid FROM contact_lid_aliases
        WHERE account_id = @accountId AND phone_jid = @canonicalJid
    )
    SELECT
        (SELECT coalesce(CASE WHEN message_has_text(m.text) THEN m.text END,
            m.media_caption,m.media_kind,message_type_label(m.message_type)) FROM messages m
            WHERE m.account_id = @accountId AND m.chat_jid IN contact_chats AND m.deleted_at IS NULL
            AND ${visibleMessageSql('m')} ORDER BY m.message_timestamp DESC LIMIT 1) AS last_message,
        (SELECT max(m.message_timestamp) FROM messages m WHERE m.account_id = @accountId
            AND m.chat_jid IN contact_chats AND m.deleted_at IS NULL AND m.from_me=0
            AND ${visibleMessageSql('m')}) AS last_received,
        (SELECT max(m.message_timestamp) FROM messages m WHERE m.account_id = @accountId
            AND m.chat_jid IN contact_chats AND m.deleted_at IS NULL AND m.from_me=1
            AND ${visibleMessageSql('m')}) AS last_sent`)
    return manager.listContacts(accountId,query).map(c => {
        const canonicalJid = c.phone ? `${c.phone}@s.whatsapp.net` : c.jid
        const stats = history.get({accountId,jid:c.jid,canonicalJid})
        return { id:c.jid, account:accountId, name:c.name || c.notify || c.verified_name || c.phone || 'Unknown contact',
            phone:c.phone || '', mediaHandling:c.is_known ? 'Always Download' : 'Download on Request',
            lastMessage:stats.last_message, lastReceived:iso(stats.last_received), lastSent:iso(stats.last_sent) }
    })
}

function chats(manager, accountId, query = '') {
    return manager.listConversations(accountId,query).map(chat => ({
        id: chat.jid, account: accountId, name: chat.display_name || chat.name || chat.jid,
        type: chat.is_group ? 'Group' : 'Direct', members: [], unreadCount: chat.unread_count,
        messageCount: chat.message_count, lastMessage: chat.last_message_preview, lastAt: iso(chat.last_message_at),
    }))
}

function outbox(manager, accounts) {
    const delivery = db.prepare('SELECT delivery_status FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND from_me=1')
    return accounts.flatMap(account => manager.listOutbox(account.id,100).map(row => {
        const prefix = row.idempotency_key?.split(':')[0]
        const source = ({ dashboard:'Console', mcp:'MCP client', proposal:'Automation' })[prefix] || 'CLI / API'
        const delivered = row.status === 'sent' && row.provider_message_id &&
            Number(delivery.get(account.id,row.chat_jid,row.provider_message_id)?.delivery_status) >= 3
        return { id:row.id, account:account.id, chat:row.chat_jid, chatId:row.chat_jid, text:row.text || '',
            source, status:delivered ? 'Delivered' : titleCase(row.status), timestamp:row.created_at,
            time:row.created_at, messageId:row.provider_message_id, error:row.error }
    })).sort((a,b) => b.timestamp.localeCompare(a.timestamp)).slice(0,100)
}

function recentActivity(manager, names) {
    return manager.listActivity({ limit:100 }).items
        .filter(row => !row.account_id || names.has(row.account_id))
        .map(row => ({ id:row.id, account:row.account_id || '', event:operationNames[row.action] || row.action.replaceAll('.', ' '),
            details:row.action === 'account.disconnect'
                ? [row.details?.statusCode, row.details?.reason].filter(value => value != null).join(' · ')
                : row.chat_jid || row.details?.requestId || row.error_code || '',
            source:titleCase(row.source),
            status:titleCase(row.outcome), time:row.created_at, timestamp:row.created_at }))
}

function receiverSnapshot() {
    const receivers = automation.listReceivers?.() || []
    const events = automation.listWhatsAppEvents?.({ limit:100 }) || []
    const runs = db.prepare(`SELECT id,rule_id,event_id,status,created_at,finished_at,started_at,error
        FROM archive_runs ORDER BY created_at DESC LIMIT 100`).all().map(row => ({
        ...row, eventId:row.event_id, receiverId:row.rule_id, timestamp:new Date(row.created_at).toISOString(),
        status:titleCase(row.status), time:new Date(row.created_at).toISOString(),
        duration:row.finished_at && row.started_at ? ((row.finished_at-row.started_at)/1000).toFixed(1)+' s' : '',
    }))
    return { receivers, events:Array.isArray(events) ? events : events.events || events.items || [], runs }
}

export function registerDashboard(app, manager, { config, sameSecret, sameOriginMutation, serveMedia, requireToken }) {
    const pairings = new Map()
    const assets = new URL('../web/', import.meta.url)
    function trackPairing(id) {
        clearTimeout(pairings.get(id))
        const timeout = setTimeout(async () => {
            pairings.delete(id)
            await manager.cancelPendingPair(id).catch(() => {})
        },lifetime)
        timeout.unref()
        pairings.set(id,timeout)
    }
    async function asset(context,path) {
        const type = assetTypes.get(path)
        if (!type) return context.notFound()
        context.header('Content-Type',type)
        context.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        try { return context.body(await readFile(new URL(path,assets))) }
        catch (error) { if (error.code === 'ENOENT') return context.notFound(); throw error }
    }
    app.get('/', context => asset(context,'index.html'))
    app.get('/dashboard/assets/:file', context => asset(context,context.req.param('file')))
    app.get('/api/dashboard/bootstrap', context => {
        const accounts = manager.listAccounts().map(account => ({
            ...account, lastSync:account.syncUpdatedAt, contactSyncAvailable:true,
            unreadCount:db.prepare(`SELECT COALESCE(SUM(MAX(unread_count,0)),0) AS n FROM chats
                WHERE account_id=? AND jid <> 'status@broadcast'`).get(account.id).n,
        }))
        const names = new Set(accounts.map(a => a.id))
        return context.json({ csrf:config.formToken, accounts,
            chats:accounts.flatMap(a => chats(manager,a.id)), contacts:accounts.flatMap(a => contacts(manager,a.id)), messages:[],
            outbox:outbox(manager,accounts),activity:recentActivity(manager,names),...receiverSnapshot() })
    })
    app.get('/api/dashboard/chats', context => {
        const accountId = context.req.query('accountId')
        if (accountId) visibleAccount(manager,accountId)
        return context.json({ chats:(accountId ? [accountId] : manager.listAccounts().map(a => a.id))
            .flatMap(id => chats(manager,id,(context.req.query('q') || '').slice(0,256))) })
    })
    app.get('/api/dashboard/contacts', context => {
        const accountId = context.req.query('accountId')
        if (accountId) visibleAccount(manager,accountId)
        return context.json({ contacts:(accountId ? [accountId] : manager.listAccounts().map(a => a.id))
            .flatMap(id => contacts(manager,id,(context.req.query('q') || '').slice(0,256))) })
    })
    for (const route of ['messages','search']) app.get('/api/dashboard/' + route, context => {
        const { accountId, chatId, q, cursor, senderId } = context.req.query()
        if (accountId) visibleAccount(manager,accountId)
        if (chatId && !accountId) throw new Error('Choose an account before filtering by conversation.')
        return context.json(accountMessages(accountId,chatId,q?.slice(0,256),cursor,senderId))
    })
    app.get('/api/dashboard/context', context => {
        const ref = context.req.query('ref')
        const row = resolveMessage(ref)
        visibleAccount(manager,row.account_id)
        const page = messageContext(ref)
        return context.json({ messages:[...page.before,page.message,...page.after].map(dashboardMessage),nextCursor:null })
    })
    app.get('/api/dashboard/members', async context => {
        const { accountId,chatId } = context.req.query()
        visibleAccount(manager,accountId)
        if (!chatId?.endsWith('@g.us')) throw new Error('Choose a WhatsApp group.')
        const rows = await manager.listGroupParticipants(accountId,chatId)
        return context.json({ members:rows.map(row => ({id:row.participant_jid,name:row.display_name || row.participant_jid,role:row.role})) })
    })
    app.get('/api/dashboard/media', context => {
        const row = resolveMessage(context.req.query('ref'))
        visibleAccount(manager,row.account_id)
        return row.media_path ? serveMedia(context,row.media_path) : context.notFound()
    })
    const pairingStatus = async context => {
        const id = context.req.param('id')
        const account = manager.getAccount(id)
        if (!account || !pairings.has(id)) return context.json({ error:'Pairing expired or cancelled.' },404)
        const code = account.connected ? null : manager.pairingQr(id)
        const qr = code ? await QRCode.toDataURL(code,{errorCorrectionLevel:'M',width:240,margin:3}) : null
        return context.json({ id, connected:account.connected, status:account.status, qr, qrDataUrl:qr,error:account.lastError })
    }
    app.get('/api/dashboard/pair/:id', pairingStatus)
    app.get('/api/dashboard/pairing/:id', pairingStatus)
    app.get('/api/v1/local/pair/:id', context => {
        const denied = requireToken(context,config.manageToken)
        if (denied) return denied
        const id = context.req.param('id')
        const account = manager.getAccount(id)
        if (!account || !pairings.has(id)) return context.json({error:'Pairing expired or cancelled.'},404)
        return context.json({id,name:account.name,status:account.status,connected:account.connected,qrAvailable:account.qrAvailable})
    })
    for (const collection of ['chats','contacts','messages','receivers']) {
        app.get('/api/v1/local/'+collection, context => {
            const denied = requireToken(context,config.readToken)
            if (denied) return denied
            const { accountId, chatId, cursor, senderId, direction, media, since, until, before, type } = context.req.query()
            if (accountId || collection !== 'receivers') visibleAccount(manager,accountId)
            const limit = Number(context.req.query('limit') ?? 100)
            if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Choose a limit from 1 to 100.')
            const query = (context.req.query('q') || '').slice(0,256)
            if (collection === 'messages') {
                if (!chatId) throw new Error('Choose a conversation.')
                if ((since && !/^\d+$/.test(since)) || (until && !/^\d+$/.test(until))) throw new Error('Use Unix seconds for message dates.')
                return context.json(searchAccountMessages({accountId,chatId,query,cursor,senderId,direction,media,
                    since,until,before,beforeChatId:chatId,limit}))
            }
            const offset = Number(cursor ?? 0)
            if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid list cursor.')
            let rows
            switch (collection) {
                case 'chats':
                    if (type && !['direct','group'].includes(type)) throw new Error('Choose direct or group.')
                    rows = manager.listConversations(accountId,query,{limit:-1})
                        .filter(chat => !type || Boolean(chat.is_group) === (type === 'group'))
                        .slice(offset,offset + limit + 1)
                        .map(chat => ({id:chat.jid,name:chat.display_name,type:chat.is_group?'group':'direct',
                            lastMessage:chat.last_message_preview,lastAt:iso(chat.last_message_at),messageCount:chat.message_count}))
                    break
                case 'contacts':
                    rows = manager.listContacts(accountId,query,{limit:limit + 1,offset})
                        .map(contact => ({id:contact.jid,name:contact.name || contact.notify || contact.verified_name,
                            phone:contact.phone,known:Boolean(contact.is_known)}))
                    break
                default:
                    rows = automation.listReceivers(accountId).slice(offset,offset + limit + 1)
            }
            const nextCursor = rows.length > limit ? String(offset + limit) : null
            return context.json({[collection]:rows.slice(0,limit),nextCursor})
        })
    }
    app.get('/api/dashboard/events/:id', context => {
        const event = automation.getWhatsAppEvent?.(context.req.param('id'))
        return event ? context.json(event) : context.notFound()
    })
    app.get('/api/dashboard/runs/:id', context => {
        const attempt = db.prepare(`SELECT a.output,a.diagnostics FROM archive_runs r
            JOIN archive_attempts a ON a.run_id=r.id AND a.number=r.attempt WHERE r.id=?`).get(context.req.param('id'))
        return context.json(attempt || {output:null,diagnostics:null})
    })
    async function performAction(context, input, source) {
        const aliases = { 'pair-start':'pair.start','pair-cancel':'pair.cancel','contact.add':'contact.save','contact.media':'contact.save',
            'message.media':'media.download','run.retry':'receiver.retry' }
        let action = aliases[input.action] || input.action
        const { id,accountId,chatId,ref } = input
        let result
        let relatedId
        if (action === 'pair.start') {
            if (!nonEmpty(input.name,80)) throw new Error('Enter an account name.')
            if (manager.listAccounts().some(account => account.name.toLowerCase() === input.name.trim().toLowerCase())) {
                throw new Error('An account already uses that name. Use its pairing action or choose a different name.')
            }
            for (const pendingId of pairings.keys()) {
                if (manager.getAccount(pendingId)?.pairingPending) throw new Error('Finish or cancel the current account pairing first.')
            }
            const account = manager.addAccount(input.name.trim(),{pending:true})
            trackPairing(account.id)
            return context.json({id:account.id},202)
        }
        if (action === 'pair.resume') {
            const account = visibleAccount(manager,accountId)
            if (account.connected) throw new Error('This WhatsApp account is already connected.')
            if (input.repair === true && account.needsPairing) {
                await manager.repairAccount(account.id)
                manager.recordActivity({accountId:account.id,source:'ui',action:'account.repair',outcome:'accepted'})
            } else if (!account.qrAvailable) throw new Error('This account has no active pairing code.')
            trackPairing(account.id)
            return context.json({id:account.id},202)
        }
        if (action === 'pair.cancel') {
            if (pairings.has(id)) {
                clearTimeout(pairings.get(id))
                pairings.delete(id)
                await manager.cancelPendingPair(id)
            }
            return context.json({ok:true})
        }
        if (action === 'receiver.save') {
            const receiver = input.receiver || input
            visibleAccount(manager,receiver.accountId || receiver.account)
            result = automation.saveReceiver(receiver.id || id,{...receiver,accountId:receiver.accountId || receiver.account})
        } else if (action === 'receiver.toggle') {
            result = automation.setReceiverEnabled(id,input.enabled === true)
        } else if (action === 'receiver.retry') {
            result = automation.retryReceiverRun?.(id)
            if (result === undefined) throw new Error('This run is not eligible for a retry.')
        } else {
            const message = ref ? resolveMessage(ref) : null
            const effectiveAccount = accountId || message?.account_id
            const account = visibleAccount(manager,effectiveAccount)
            if (message && message.account_id !== effectiveAccount) throw new Error('Message belongs to a different account.')
            switch (action) {
                case 'account.reconnect': result = await manager.reconnect(account.id); break
                case 'account.sync': result = await manager.syncContacts(account.id); break
                case 'account.delete':
                    result = await manager.deleteAccount(account.id)
                    break
                case 'contact.save': {
                    const jid = input.contactId || id
                    const known = input.mediaHandling === 'Always Download'
                    if (jid) {
                        if (!db.prepare('SELECT 1 FROM contacts WHERE account_id=? AND jid=?').get(account.id,jid)) throw new Error('Contact not found.')
                        markContactKnown(account.id,jid,known)
                        action = 'contact.media'
                    } else {
                        result = manager.addContact(account.id,{name:input.name,phone:input.phone,isKnown:known})
                        action = 'contact.add'
                    }
                    break
                }
                case 'message.send': {
                    if (!nonEmpty(input.text,4096)) throw new Error('Enter a WhatsApp message.')
                    const quote = input.replyRef ? resolveMessage(input.replyRef) : null
                    const sameChat = quote && (quote.chat_jid === chatId || db.prepare(`SELECT 1 FROM contact_lid_aliases
                        WHERE account_id=? AND ((lid_jid=? AND phone_jid=?) OR (phone_jid=? AND lid_jid=?))`)
                        .get(account.id,quote.chat_jid,chatId,quote.chat_jid,chatId))
                    if (quote && (quote.account_id !== account.id || !sameChat)) throw new Error('The quoted message must belong to the selected conversation.')
                    result = await manager.send(account.id,{target:quote?.chat_jid || chatId,text:input.text,
                        archiveKind:quote ? 'reply' : undefined,archiveOriginal:quote,
                        idempotencyKey:'dashboard:' + (nonEmpty(input.requestId,128) ? input.requestId : randomUUID())})
                    break
                }
                case 'message.react': {
                    const emoji = input.emoji
                    if (!message || typeof emoji !== 'string' || emoji.length > 16 ||
                        (emoji && (!/\p{Emoji}/u.test(emoji) || [...new Intl.Segmenter().segment(emoji)].length !== 1))) {
                        throw new Error('Select one reaction emoji.')
                    }
                    result = await manager.send(account.id,{target:message.chat_jid,text:emoji,archiveKind:'react',archiveOriginal:message,
                        idempotencyKey:'dashboard:' + (nonEmpty(input.requestId,128) ? input.requestId : randomUUID())})
                    break
                }
                case 'message.history':
                    result = await manager.requestOlderHistory(account.id,chatId,50)
                    action = 'history'
                    relatedId = result.requestId
                    break
                case 'media.download':
                    if (!message) throw new Error('Choose a message with an attachment.')
                    await manager.downloadMessageMedia(account.id,message.chat_jid,message.message_id,null,message.participant_jid)
                    result = {url:'/api/dashboard/media?' + new URLSearchParams({ref})}
                    break
                case 'outbox.cancel':
                case 'outbox.delete': {
                    const cancellable = action === 'outbox.cancel'
                    const changed = cancellable ? db.prepare(`UPDATE outbox SET status='cancelled',updated_at=?
                        WHERE account_id=? AND id=? AND status='queued'`).run(new Date().toISOString(),account.id,id)
                        : db.prepare("DELETE FROM outbox WHERE account_id=? AND id=? AND status IN ('queued','uncertain','failed','cancelled')").run(account.id,id)
                    if (!changed.changes) throw new Error('That outbox entry is no longer eligible for this action.')
                    break
                }
                default: return context.json({error:'Unknown dashboard action.'},400)
            }
        }
        manager.recordActivity({ accountId:accountId || input.receiver?.accountId || null, source, action, chatJid:chatId || null,
            outcome:result?.status === 'uncertain' ? 'uncertain' : action === 'history' ? 'accepted' : 'completed',
            relatedId, details:{providerMessageId:result?.provider_message_id,count:result?.contacts} })
        return context.json({ ok:true,result })
    }
    app.post('/api/dashboard/action', async context => {
        const csrf = context.req.header('x-dashboard-csrf') || context.req.header('x-whatsapp-csrf')
        if (!sameOriginMutation(context) || !sameSecret(csrf,config.formToken)) return context.json({ error:'Forbidden.' },403)
        return performAction(context,await context.req.json(),'ui')
    })
    app.post('/api/v1/local/action', async context => {
        const denied = requireToken(context,config.manageToken)
        if (denied) return denied
        const input = await context.req.json()
        if (!['pair.start','pair.cancel','account.sync','receiver.save','receiver.toggle','media.download'].includes(input?.action)) {
            return context.json({error:'Unknown local action.'},400)
        }
        return performAction(context,input,'api')
    })
}
