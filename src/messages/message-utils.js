import { BufferJSON, extractMessageContent, getContentType, normalizeMessageContent } from '@whiskeysockets/baileys'

const controlTypes = [
    'protocolMessage', 'reactionMessage', 'encReactionMessage', 'pollUpdateMessage',
    'senderKeyDistributionMessage', 'fastRatchetKeySenderKeyDistributionMessage',
    'messageContextInfo', 'keepInChatMessage', 'placeholderMessage',
]
const textTypes = ['conversation', 'extendedTextMessage']
const sqlList = values => values.map(value => `'${value}'`).join(', ')

export function messageContentType(message) {
    return getContentType(normalizeMessageContent(message?.message)) || null
}

export const hasMessageText = value => typeof value === 'string' && value.trim().length > 0

export function hasMessageContent({ type, text, media }) {
    return !controlTypes.includes(type) && Boolean(media || hasMessageText(text) || (type && !textTypes.includes(type)))
}

// A deleted message remains a real conversation entry even after its payload is removed.
export function visibleMessageSql(alias) {
    const col = name => alias ? `${alias}.${name}` : name
    return `(${col('deleted_at')} IS NOT NULL OR (
        COALESCE(${col('message_type')}, '') NOT IN (${sqlList(controlTypes)})
        AND (${col('media_kind')} IS NOT NULL OR COALESCE(${col('message_type')}, '') NOT IN ('', ${sqlList(textTypes)})
            OR message_has_text(${col('text')}))
    ))`
}

export function messageTypeLabel(type) {
    if (!type || textTypes.includes(type) || controlTypes.includes(type)) return null
    const label = type.replace(/Message.*$/, '').replace(/([a-z])([A-Z])/g, '$1 $2')
    return label ? label[0].toUpperCase() + label.slice(1) : 'Message'
}


export function serializeMessage(value) {
    return JSON.stringify(value, (key, item) => {
        if (typeof item === 'bigint') return item.toString()
        return BufferJSON.replacer(key, item)
    })
}


export function extractText(message) {
    const content = extractMessageContent(message?.message)
    const walk = (value) => {
        if (!value || typeof value !== 'object') return null
        if (typeof value.conversation === 'string') return value.conversation
        if (typeof value.text === 'string') return value.text
        if (typeof value.caption === 'string') return value.caption
        for (const nested of Object.values(value)) {
            const found = walk(nested)
            if (found !== null) return found
        }
        return null
    }
    return walk(content)
}


export function extractMediaMetadata(message) {
    if (!message?.message) return null
    const content = extractMessageContent(message?.message)
    const type = getContentType(content)
    if (!type) return null
    const mediaMessage = content[type]
    if (!mediaMessage) return null
    const mediaTypes = new Map([
        ['imageMessage', 'image'], ['videoMessage', 'video'],
        ['audioMessage', mediaMessage.ptt ? 'voice' : 'audio'],
        ['documentMessage', 'document'], ['stickerMessage', 'sticker'],
    ])
    const kind = mediaTypes.get(type)
    if (!kind) return null
    return {
        kind,
        messageType: type,
        mimetype: mediaMessage.mimetype || null,
        caption: mediaMessage.caption || mediaMessage.fileName || null,
        fileName: mediaMessage.fileName || null,
        seconds: mediaMessage.seconds || null,
        status: 'deferred',
    }
}


export function publicMessage(row) {
    if (!row) return null
    const { raw_json, raw, ...safe } = row
    return safe
}
