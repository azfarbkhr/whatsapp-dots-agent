import { randomUUID } from 'node:crypto'
import { db } from '../storage/store.js'
import { resolveMessage } from './search.js'

export const proposalLifetime = 24 * 60 * 60 * 1000
export const validChat = (chat) => typeof chat === 'string' && /^\d+(?:[:-]\d+)?@(s\.whatsapp\.net|lid|g\.us)$/.test(chat)

export function propose(input, { runId, actor }) {
    const { kind, ref, requestId, content } = input
    if (!['reply', 'send', 'react'].includes(kind) || typeof requestId !== 'string'
        || !requestId.trim() || requestId.length > 120) throw new Error('Provide an action and a stable request ID.')
    const row = kind !== 'send' ? resolveMessage(ref) : null
    const accountId = row?.account_id ?? input.accountId
    const chatId = row?.chat_jid ?? input.chatId
    if (!validChat(chatId)) {
        throw new Error('Recipient is outside the authorized scope.')
    }
    if (kind === 'react') {
        if (typeof content !== 'string' || content.length > 16 || /[\u0000-\u001f\u007f]/.test(content)
            || (content && (!/\p{Emoji}/u.test(content) || [...new Intl.Segmenter().segment(content)].length !== 1))) {
            throw new Error('Provide one emoji or an empty string to remove a reaction.')
        }
    } else if (typeof content !== 'string' || !content.trim() || content.length > 4096) {
        throw new Error('Enter 1 to 4096 characters of message text.')
    }
    const existing = db.prepare('SELECT * FROM archive_proposals WHERE actor=? AND request_key=?').get(actor, requestId)
    const targetRef = row ? ref : null
    if (existing) {
        if (existing.kind !== kind || existing.account_id !== accountId || existing.chat_jid !== chatId
            || existing.message_ref !== targetRef || existing.content !== content) throw new Error('Request ID already used.')
        return proposalStatus(existing)
    }
    const id = randomUUID()
    db.prepare(`INSERT INTO archive_proposals VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,NULL)`)
        .run(id, actor, requestId, null, runId ?? null, accountId, chatId, targetRef, kind, content, Date.now())
    return { id, status: 'pending' }
}

function proposalStatus(row) {
    return { id: row.id, status: row.status, providerMessageId: row.provider_id }
}

export async function decideProposal(manager, id, approve) {
    const row = db.prepare("SELECT * FROM archive_proposals WHERE id=? AND status='pending' AND created_at>?")
        .get(id, Date.now() - proposalLifetime)
    if (!row) throw new Error('This proposal is no longer pending.')
    if (!approve) {
        db.prepare("UPDATE archive_proposals SET status='rejected' WHERE id=?").run(id)
        return
    }
    const original = row.message_ref ? resolveMessage(row.message_ref) : null
    if (!manager.getAccount(row.account_id)?.connected) throw new Error('The account must be connected before approving.')
    db.prepare("UPDATE archive_proposals SET status='dispatching' WHERE id=?").run(id)
    try {
        const result = await manager.send(row.account_id, { target: row.chat_jid, text: row.content,
            idempotencyKey: 'proposal:' + id, archiveKind: row.kind, archiveOriginal: original })
        db.prepare('UPDATE archive_proposals SET status=?,provider_id=? WHERE id=?')
            .run(result.status, result.provider_message_id ?? null, id)
    } catch {
        db.prepare("UPDATE archive_proposals SET status='uncertain' WHERE id=?").run(id)
    }
}
