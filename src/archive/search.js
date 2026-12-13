import { archiveFts, db, getMessage } from '../storage/store.js'
import { hasMessageContent, visibleMessageSql } from '../messages/message-utils.js'

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function decode(value, length) {
    try {
        const fields = JSON.parse(Buffer.from(String(value), 'base64url').toString())
        if (Array.isArray(fields) && fields.length === length && fields.every((item) =>
            typeof item === 'string' || Number.isSafeInteger(item))) return fields
    } catch { /* invalid reference */ }
    throw new Error('Invalid archive reference or cursor.')
}

export const messageRef = (row) => encode([row.account_id, row.chat_jid, row.message_id, row.participant_jid])

export function resolveMessage(ref, grant) {
    const [accountId, chat, id, participant] = decode(ref, 4)
    if (grant && (grant.account_id !== accountId || (grant.chat_jid && grant.chat_jid !== chat))) {
        throw new Error('Message is unavailable.')
    }
    const row = getMessage(accountId, chat, id, participant)
    if (!row || row.deleted_at || !hasMessageContent({ type: row.message_type, text: row.text, media: row.media_kind })) {
        throw new Error('Message is unavailable.')
    }
    return row
}

export function publicMessage(row) {
    const { display_sender_jid = row.sender_jid, display_sender_name = row.sender_name } = row
    return {
        ref: messageRef(row), accountId: row.account_id, accountName: row.account_name,
        chatId: row.chat_jid, chatName: row.chat_name, senderId: display_sender_jid,
        senderName: display_sender_name, sentAt: row.message_timestamp, fromMe: Boolean(row.from_me),
        text: row.text, caption: row.media_caption, type: row.message_type, media: row.media_kind,
        mediaStatus: row.media_status,
    }
}

// Older group messages may have the participant in the envelope and the group JID in sender_jid.
const senderAddress = `CASE WHEN c.is_group=1 AND m.from_me=0 THEN
    COALESCE(NULLIF(m.sender_jid,m.chat_jid), NULLIF(m.participant_jid,''),
        json_extract(m.raw_json,'$.participant'), json_extract(m.raw_json,'$.key.participantAlt'))
    ELSE m.sender_jid END`
const canonicalSender = `COALESCE(sender_alias.phone_jid, contact_phone_jid(${senderAddress}),
    CASE WHEN c.is_group=1 AND m.from_me=0 THEN contact_phone_jid(json_extract(m.raw_json,'$.key.participantAlt')) END,
    contact_lid_jid(${senderAddress}))`

export const archiveJoins = `FROM messages m JOIN accounts a ON a.id=m.account_id
    JOIN chats c ON c.account_id=m.account_id AND c.jid=m.chat_jid
    LEFT JOIN contact_lid_aliases alias ON alias.account_id=m.account_id AND alias.lid_jid=contact_lid_jid(m.chat_jid)
    LEFT JOIN resolved_contacts d ON d.account_id=m.account_id AND d.canonical_jid=COALESCE(alias.phone_jid, contact_phone_jid(m.chat_jid), contact_lid_jid(m.chat_jid))
    LEFT JOIN contact_lid_aliases sender_alias ON sender_alias.account_id=m.account_id AND sender_alias.lid_jid=contact_lid_jid(${senderAddress})
    LEFT JOIN resolved_contacts sender_contact ON sender_contact.account_id=m.account_id AND sender_contact.canonical_jid=${canonicalSender}`

export function searchFilter(input, grant) {
    const where = ['m.deleted_at IS NULL', visibleMessageSql('m'), 'a.is_active=1', 'a.pairing_pending=0']
    const params = []
    const add = (clause, value) => {
        if (value !== undefined && value !== null && value !== '') {
            where.push(clause)
            params.push(value)
        }
    }
    add('m.account_id=?', grant?.account_id)
    add('m.chat_jid=?', grant?.chat_jid)
    add('m.account_id=?', input.accountId)
    add('m.chat_jid=?', input.chatId)
    if (Array.isArray(input.chatIds) && input.chatIds.length) {
        const chats = input.chatIds.slice(0, 50)
        where.push(`m.chat_jid IN (${chats.map(() => '?').join(',')})`)
        params.push(...chats)
    }
    if (input.senderId) {
        where.push(`((${senderAddress})=? OR ${canonicalSender}=?)`)
        params.push(input.senderId,input.senderId)
    }
    add('m.media_kind=?', input.media)
    add('m.message_timestamp>=?', input.since == null || input.since === '' ? null : Number(input.since))
    add('m.message_timestamp<=?', input.until == null || input.until === '' ? null : Number(input.until))
    add('m.from_me=?', input.direction === 'in' ? 0 : input.direction === 'out' ? 1 : null)
    if (input.query?.trim()) {
        const query = input.query.trim().slice(0, 256)
        const needle = '%' + query.replace(/[\\%_]/g, '\\$&') + '%'
        const columns = ['c.name', 'd.name', 'd.phone', 'm.chat_jid', 'sender_contact.name', 'm.sender_name', 'm.sender_jid']
        const words = query.match(/[\p{L}\p{N}\p{M}]+/gu)
        const indexed = !input.literal && words && archiveFts
            && db.prepare('SELECT done FROM archive_index_progress').get().done
        if (!indexed) columns.push('m.text', 'm.media_caption')
        const matches = columns.map((column) => `${column} LIKE ? ESCAPE '\\'`)
        params.push(...columns.map(() => needle))
        if (indexed) {
            matches.push('m.rowid IN (SELECT rowid FROM archive_fts WHERE archive_fts MATCH ?)')
            params.push(words.map((word) => '"' + word + '"').join(' AND '))
        }
        where.push('(' + matches.join(' OR ') + ')')
    }
    return { where, params }
}

const sort = ['COALESCE(m.message_timestamp,0)', 'm.account_id', 'm.chat_jid', 'm.message_id', 'm.participant_jid']
const key = (row) => [row.message_timestamp ?? 0, row.account_id, row.chat_jid, row.message_id, row.participant_jid]
const names = `a.name AS account_name,
    CASE WHEN c.is_group=1 THEN COALESCE(contact_label(json_extract(c.group_metadata_json,'$.subject')),
        contact_label(c.name),'Group conversation') ELSE COALESCE(d.name,d.notify,d.verified_name,c.name,m.chat_jid) END AS chat_name,
    ${senderAddress} AS display_sender_jid,
    CASE WHEN m.from_me=1 THEN m.sender_name ELSE COALESCE(sender_contact.name,sender_contact.notify,
        sender_contact.verified_name,contact_label(m.sender_name)) END AS display_sender_name`

export function searchArchive(input = {}, grant) {
    const { where, params } = searchFilter(input, grant)
    if (input.before) {
        const row = resolveMessage(input.before, { account_id: input.accountId, chat_jid: input.beforeChatId })
        where.push(`(m.message_timestamp,m.rowid) < (?,(SELECT rowid FROM messages
            WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=?))`)
        params.push(row.message_timestamp, row.account_id, row.chat_jid, row.message_id, row.participant_jid)
    }
    const order = input.before ? ['m.message_timestamp','m.rowid'] : sort
    if (input.cursor) {
        where.push(`(${order.join(',')}) < (${order.map(() => '?').join(',')})`)
        params.push(...decode(input.cursor, order.length))
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.limit) || 30)))
    const rows = db.prepare(`SELECT m.*, m.rowid AS archive_rowid, ${names} ${archiveJoins} WHERE ${where.join(' AND ')}
        ORDER BY ${order.map((column) => column + ' DESC').join(',')} LIMIT ?`).all(...params, limit + 1)
    const more = rows.length > limit
    if (more) rows.pop()
    const last = rows.at(-1)
    return { messages: rows.map(publicMessage), nextCursor: more
        ? encode(input.before ? [last.message_timestamp,last.archive_rowid] : key(last)) : null }
}

export function messageContext(ref, grant) {
    const row = resolveMessage(ref, grant)
    const around = (operator, direction) => db.prepare(`SELECT m.*, ${names} ${archiveJoins}
        WHERE m.account_id=? AND m.chat_jid=? AND m.deleted_at IS NULL
        AND ${visibleMessageSql('m')}
        AND (${sort.slice(0,1)},m.message_id,m.participant_jid) ${operator} (?,?,?)
        ORDER BY ${[sort[0], 'm.message_id', 'm.participant_jid'].map((column) => column + ' ' + direction).join(',')}
        LIMIT 15`).all(row.account_id, row.chat_jid, row.message_timestamp ?? 0, row.message_id, row.participant_jid)
    return { message: publicMessage(around('=', 'ASC')[0] || row), before: around('<', 'DESC').reverse().map(publicMessage),
        after: around('>', 'ASC').map(publicMessage) }
}

export function searchChats(input = {}, grant) {
    const clauses = ['c.jid>?']
    const binds = [input.cursor || '']
    for (const [column,value] of [['c.account_id',grant?.account_id],['c.jid',grant?.chat_jid],
        ['c.account_id',input.accountId],['c.jid',input.chatId]]) {
        if (value) {
            clauses.push(column+'=?')
            binds.push(value)
        }
    }
    if (input.query?.trim()) {
        const query = input.query.trim().slice(0,256)
        const columns = ['c.name','d.name','d.phone','c.jid']
        clauses.push('(' + columns.map((column) => `instr(lower(COALESCE(${column},'')),lower(?))>0`).join(' OR ') + ')')
        binds.push(...columns.map(() => query))
    }
    const limit = Math.max(1,Math.min(100,Math.trunc(Number(input.limit) || 30)))
    const rows = db.prepare(`SELECT c.account_id AS accountId,a.name AS accountName,c.jid,
            COALESCE(d.name,d.notify,d.verified_name,c.name,c.jid) AS name
        FROM chats c JOIN accounts a ON a.id=c.account_id
        LEFT JOIN contact_lid_aliases alias ON alias.account_id=c.account_id AND alias.lid_jid=contact_lid_jid(c.jid)
        LEFT JOIN resolved_contacts d ON d.account_id=c.account_id AND d.canonical_jid=COALESCE(alias.phone_jid,contact_phone_jid(c.jid),contact_lid_jid(c.jid))
        WHERE ${clauses.join(' AND ')} ORDER BY c.jid,c.account_id LIMIT ?`).all(...binds,limit+1)
    const more = rows.length > limit
    if (more) rows.pop()
    return { chats:rows,nextCursor:more && grant ? rows.at(-1).jid : null }
}

export function indexArchiveBatch() {
    if (!archiveFts) return
    const progress = db.prepare('SELECT * FROM archive_index_progress').get()
    if (progress.done) return
    db.transaction(() => {
        const page = db.prepare('SELECT rowid, text, media_caption, deleted_at FROM messages WHERE rowid>? ORDER BY rowid LIMIT 500')
            .all(progress.cursor)
        const insert = db.prepare('INSERT OR REPLACE INTO archive_fts(rowid,text,caption) VALUES(?,?,?)')
        for (const row of page) if (!row.deleted_at) insert.run(row.rowid, row.text, row.media_caption)
        db.prepare('UPDATE archive_index_progress SET cursor=?, done=?').run(page.at(-1)?.rowid ?? progress.cursor, Number(page.length < 500))
    })()
}
