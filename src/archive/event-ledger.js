import { db, getAccount, getChat, getContact, getMessage } from '../storage/store.js'
import { messageRef } from './search.js'
import { CONSOLE_URL } from '../local-address.js'

export const whatsappEvents = Object.freeze(['message.received', 'message.sent', 'message.edited', 'message.reaction', 'message.deleted'])

db.exec(`CREATE TABLE IF NOT EXISTS archive_event_payloads (
    event_id TEXT PRIMARY KEY REFERENCES archive_events(id) ON DELETE CASCADE,
    payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_run_receiver_names (
    run_id TEXT PRIMARY KEY REFERENCES archive_runs(id) ON DELETE CASCADE,
    receiver_name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_pending_event_media (
    event_id TEXT PRIMARY KEY REFERENCES archive_events(id) ON DELETE CASCADE,
    message_ref TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS archive_events_account_time ON archive_events(account_id, created_at, id);
CREATE INDEX IF NOT EXISTS archive_events_kind_time ON archive_events(kind, created_at, id)`)

const isoMillis = (value) => value == null || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > 8.64e15
    ? null : new Date(Number(value)).toISOString()
const isoSeconds = (value) => value ? isoMillis(Number(value) * 1000) : null
function attachmentUrl(ref) {
    const url = new URL('/api/dashboard/media', CONSOLE_URL)
    url.searchParams.set('ref', ref)
    return url.href
}

export function attachmentSnapshot(row) {
    if (!row?.media_kind || row.deleted_at) return []
    const ref = messageRef(row)
    return [{ type: row.media_kind, mimeType: row.media_mimetype || null,
        caption: row.media_caption || null, status: row.media_status || null, url: attachmentUrl(ref), ref }]
}

export function readEventPayload(json) {
    const payload = JSON.parse(json)
    for (const attachment of payload?.data?.message?.attachments ?? []) {
        if (attachment?.ref) attachment.url = attachmentUrl(attachment.ref)
    }
    return payload
}

function senderIdentity(accountId, jid, fallback = null) {
    if (!jid) return fallback ? { id: null, name: fallback } : null
    const contact = getContact(accountId, jid)
    return { id: jid, name: contact?.name || contact?.notify || fallback }
}

export function accountSenderId(accountId) {
    const digits = String(getAccount(accountId)?.phone || '').replace(/\D/g,'')
    return digits ? digits + '@s.whatsapp.net' : null
}

export function messageSnapshot(accountId, row, fallback = {}) {
    const account = getAccount(accountId)
    const fromMe = row ? Boolean(row.from_me) : fallback.direction === 'outbound'
    const chatId = row?.chat_jid || fallback.chatId || null
    const storedChat = chatId ? getChat(accountId, chatId) : null
    const contact = chatId ? getContact(accountId, chatId) : null
    const group = chatId?.endsWith('@g.us')
    const chat = chatId ? { id: chatId,
        name: storedChat?.group_metadata?.subject || storedChat?.name || contact?.name || contact?.notify || null,
        type: group ? 'group' : 'direct' } : null
    const sender = fromMe
        ? { id: accountSenderId(accountId), name: account?.name || null }
        : senderIdentity(accountId, row?.sender_jid || fallback.senderId, row?.sender_name)
    const id = row?.message_id || fallback.messageId || null
    const reactions = id && chatId ? db.prepare(`SELECT reaction_jid, reaction_text, reaction_timestamp
        FROM message_reactions WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?
        ORDER BY updated_at, reaction_jid`).all(accountId, chatId, id, row?.participant_jid || fallback.participant || '') : []
    const rawMessage = row?.raw?.message
    const context = rawMessage && Object.values(rawMessage).find(node => node?.contextInfo?.stanzaId)?.contextInfo
    return {
        id, ref: row ? messageRef(row) : null, chat, sender,
        text: row ? (row.text ?? row.media_caption ?? null) : fallback.text ?? null,
        reactions: reactions.map(reaction => ({ emoji: reaction.reaction_text,
            sender: senderIdentity(accountId, reaction.reaction_jid), occurredAt: isoMillis(reaction.reaction_timestamp) })),
        attachments: attachmentSnapshot(row),
        sentAt: isoSeconds(row?.message_timestamp || fallback.sentAt),
        direction: row || fallback.direction ? (fromMe ? 'outbound' : 'inbound') : null,
        replyTo: context?.stanzaId || null,
        deliveryStatus: row?.delivery_status || null,
        deleted: Boolean(row?.deleted_at || fallback.deleted),
    }
}

export function buildEventPayload(id, kind, data, createdAt, identity = []) {
    const [chatId, messageId, participant] = Array.isArray(identity) ? identity : []
    const row = data.messageRow || (typeof chatId === 'string' && typeof messageId === 'string'
        ? getMessage(data.accountId, chatId, messageId, typeof participant === 'string' ? participant : '') : null)
    const account = getAccount(data.accountId)
    const message = messageSnapshot(data.accountId, row, {
        ...data, messageId, participant, deleted: kind === 'message.deleted',
    })
    const payload = {
        schemaVersion: 1, eventId: id, eventType: kind, occurredAt: isoMillis(createdAt),
        account: { id: data.accountId, name: account?.name || null },
        data: { message },
    }
    if (kind === 'message.reaction') payload.data.reaction = {
        emoji: data.text || data.previousEmoji || null,
        action: data.reactionAction || (data.text ? 'added' : 'removed'),
        sender: senderIdentity(data.accountId, data.senderId),
        occurredAt: isoMillis(data.reactionTimestamp),
    }
    if (kind === 'message.edited') payload.data.edit = { previousText: data.previousText ?? null }
    if (kind === 'message.deleted') payload.data.deletion = { scope: data.deletionScope || null }
    return payload
}

export function storeEventPayload(eventId, payload) {
    db.prepare('INSERT INTO archive_event_payloads(event_id,payload) VALUES(?,?)')
        .run(eventId, JSON.stringify(payload))
}

export function storeReceiverName(runId, name) {
    db.prepare('INSERT INTO archive_run_receiver_names(run_id,receiver_name) VALUES(?,?)').run(runId,name)
}

function results(eventId) {
    return db.prepare(`SELECT r.id,r.rule_id,COALESCE(n.receiver_name,
            json_extract(rule.config,'$.name'),r.rule_id) AS name,r.status,r.error,r.started_at AS startedAt,
            r.finished_at AS finishedAt,r.exit_code AS exitCode,r.attempt
        FROM archive_runs r JOIN archive_rules rule ON rule.id=r.rule_id
        LEFT JOIN archive_run_receiver_names n ON n.run_id=r.id WHERE r.event_id=? ORDER BY r.created_at,r.rowid`)
        .all(eventId)
}

function present(row, includePayload = false) {
    if (!row) return null
    const snapshot = row.payload ? readEventPayload(row.payload) : null
    const message = snapshot?.data?.message || null
    return {
        id: row.id, kind: row.kind, accountId: row.account_id, accountName: row.account_name,
        createdAt: row.created_at,
        context: message?.chat?.name || message?.chat?.id || '',
        text: message?.text?.slice(0, 240) || '',
        results: results(row.id),
        ...(includePayload ? { payload: snapshot } : {}),
    }
}

export function listWhatsAppEvents({ accountId = '', event = '', limit = 50, before = null } = {}) {
    if (event && !whatsappEvents.includes(event)) throw new Error('Select a supported WhatsApp event.')
    const count = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 50)))
    const cursor = typeof before === 'string' && /^\d{1,16}:[a-z0-9-]+$/i.test(before)
        ? [Number(before.split(':')[0]), before.split(':')[1]] : null
    const where = [`e.kind IN (${whatsappEvents.map(() => '?').join(',')})`]
    const binds = [...whatsappEvents]
    if (accountId) { where.push('e.account_id=?'); binds.push(accountId) }
    if (event) { where.push('e.kind=?'); binds.push(event) }
    if (cursor) { where.push('(e.created_at,e.id)<(?,?)'); binds.push(...cursor) }
    const rows = db.prepare(`SELECT e.*, a.name AS account_name,p.payload FROM archive_events e
        JOIN accounts a ON a.id=e.account_id LEFT JOIN archive_event_payloads p ON p.event_id=e.id
        WHERE ${where.join(' AND ')} ORDER BY e.created_at DESC,e.id DESC LIMIT ?`).all(...binds,count + 1)
    const page = rows.slice(0,count)
    const tail = page.at(-1)
    return { events: page.map(row => present(row)), nextCursor: rows.length > count && tail ? tail.created_at + ':' + tail.id : null }
}

export function getWhatsAppEvent(id) {
    return present(db.prepare(`SELECT e.*,a.name AS account_name,p.payload FROM archive_events e
        JOIN accounts a ON a.id=e.account_id LEFT JOIN archive_event_payloads p ON p.event_id=e.id WHERE e.id=?`).get(id), true)
}
