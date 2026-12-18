import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { html } from 'hono/html'
import QRCode from 'qrcode'

import { getOutboxByIdempotencyKey, secureDirectory, secureFile } from '../storage/store.js'
import { CONTROL_HOST, CONTROL_PORT } from '../local-address.js'
import { registerArchiveRoutes } from '../archive/routes.js'
import { registerDashboard } from './dashboard.js'
import { CONTROL_DIRECTORY, DATABASE_FILE, MEDIA_DIRECTORY, resolveStoredMediaPath } from '../storage/paths.js'


const CONTROL_FILE = fileURLToPath(new URL('../../.control/control.json', import.meta.url))
const MAX_REQUEST_BYTES = 64 * 1024
const MEDIA_COMMANDS = new Set(['image', 'video', 'audio', 'voice'])
const MEDIA_TYPES = new Map([
    ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'],
    ['.webp', 'image/webp'], ['.mp4', 'video/mp4'], ['.3gp', 'video/3gpp'],
    ['.ogg', 'audio/ogg; codecs=opus'], ['.opus', 'audio/ogg; codecs=opus'],
    ['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'],
    ['.pdf', 'application/pdf'],
])


async function loadOrCreateControlConfig() {
    await mkdir(CONTROL_DIRECTORY, { recursive: true })
    await secureDirectory(CONTROL_DIRECTORY)
    if (existsSync(CONTROL_FILE)) await secureFile(CONTROL_FILE)
    let saved = {}
    try {
        saved = JSON.parse(await readFile(CONTROL_FILE, 'utf8'))
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    }
    const config = {
        host: CONTROL_HOST,
        port: CONTROL_PORT,
        readToken: typeof saved.readToken === 'string' && saved.readToken.length >= 32
            ? saved.readToken : randomBytes(32).toString('hex'),
        sendToken: typeof saved.sendToken === 'string' && saved.sendToken.length >= 32
            ? saved.sendToken
            : randomBytes(32).toString('hex'),
        manageToken: typeof saved.manageToken === 'string' && saved.manageToken.length >= 32
            ? saved.manageToken : randomBytes(32).toString('hex'),
        formToken: typeof saved.formToken === 'string' && saved.formToken.length >= 32
            ? saved.formToken : randomBytes(32).toString('hex'),
    }
    await writeFile(CONTROL_FILE, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 })
    await secureFile(CONTROL_FILE)
    return config
}


function sendJson(context, payload, status = 200) {
    return context.json(payload, status)
}


function sameSecret(value, expected) {
    if (typeof value !== 'string' || Buffer.byteLength(value) !== Buffer.byteLength(expected)) return false
    return timingSafeEqual(Buffer.from(value), Buffer.from(expected))
}


function bearer(context) {
    const value = context.req.header('authorization') || ''
    return value.startsWith('Bearer ') ? value.slice(7) : ''
}


function requireToken(context, expected) {
    if (!sameSecret(bearer(context), expected)) {
        context.header('WWW-Authenticate', 'Bearer')
        return sendJson(context, { ok: false, error: 'Unauthorized.' }, 401)
    }
    return null
}


function localHostMiddleware(context, next) {
    const host = String(context.req.header('host') || '').toLowerCase().replace(/:\d+$/, '')
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
        return context.text('Not found.', 404)
    }
    context.header('Cache-Control', 'no-store')
    context.header('X-Content-Type-Options', 'nosniff')
    context.header('Referrer-Policy', 'no-referrer')
    context.header('X-Frame-Options', 'DENY')
    return next()
}


function sameOriginMutation(context) {
    const origin = context.req.header('origin')
    const fetchSite = context.req.header('sec-fetch-site')
    let requestOrigin
    try {
        requestOrigin = new URL(context.req.url).origin.toLowerCase()
    } catch {
        return false
    }
    if (fetchSite === 'cross-site') return false
    if (origin) {
        try {
            const parsedOrigin = new URL(origin)
            return parsedOrigin.protocol === 'http:' && parsedOrigin.origin.toLowerCase() === requestOrigin
        } catch {
            return false
        }
    }
    if (fetchSite === 'same-origin') return true
    const referer = context.req.header('referer')
    if (referer) {
        try {
            return new URL(referer).origin.toLowerCase() === requestOrigin
        } catch {
            return false
        }
    }
    return false
}


async function authorizeUiMutation(context, config) {
    const referer = context.req.header('referer')
    if (referer) {
        try {
            const refererOrigin = new URL(referer).origin.toLowerCase()
            const requestOrigin = new URL(context.req.url).origin.toLowerCase()
            if (refererOrigin !== requestOrigin) return false
        } catch {
            return false
        }
    }
    const fetchSite = context.req.header('sec-fetch-site')
    if (fetchSite === 'cross-site') return false
    if (sameOriginMutation(context)) return true
    const form = await context.req.parseBody()
    if (!sameSecret(typeof form._csrf === 'string' ? form._csrf : '', config.formToken)) return false
    context.set('uiForm', form)
    return true
}


async function uiForm(context) {
    return context.get('uiForm') || context.req.parseBody()
}


function csrfField(config) {
    return html`<input type="hidden" name="_csrf" value="${config.formToken}">`
}


function escapeQuery(value) {
    return String(value || '').slice(0, 120)
}


function toPublicMessage(row) {
    return {
        accountId: row.account_id,
        chatJid: row.chat_jid,
        messageId: row.message_id,
        participantJid: row.participant_jid,
        senderJid: row.sender_jid,
        senderName: row.sender_name,
        fromMe: Boolean(row.from_me),
        messageType: row.message_type,
        text: row.deleted_at ? '[message deleted]' : row.text,
        timestamp: row.message_timestamp,
        capturedAt: row.captured_at,
        eventType: row.event_type,
        deliveryStatus: row.delivery_status,
        deletedAt: row.deleted_at,
        media: row.media_kind && !row.deleted_at ? {
            kind: row.media_kind,
            mimetype: row.media_mimetype,
            caption: row.media_caption,
            status: row.media_status,
            path: row.media_path,
            error: row.media_error,
        } : null,
    }
}


function accountStatusMarkup(account, config) {
    const status = account?.status || 'disconnected'
    const sync = account?.syncStatus || 'not_started'
    const progress = account?.syncProgress === null || account?.syncProgress === undefined
        ? 'Progress not reported' : `${Math.round(account.syncProgress)}%`
    const connected = status === 'connected'
    const syncing = ['started', 'in_progress', 'active'].includes(sync)
    return html`<section class="status status-compact"><strong class="status-name" role="button" tabindex="0" aria-haspopup="dialog" aria-controls="rename-account-dialog" data-rename-trigger title="Double-click or press Enter to rename">${account?.name || 'WhatsApp service'}</strong>
        <span class="status-item"><svg class="status-icon ${connected ? 'is-good' : 'is-muted'}" aria-hidden="true" viewBox="0 0 20 20"><path d="${connected ? 'M4 10.5 8 14l8-8' : 'M10 3v7m0 4h.01M3.5 16.5h13L10 3.5z'}"/></svg><span>${status.replaceAll('_', ' ')}</span></span>
        <span class="status-item"><svg class="status-icon ${syncing ? 'is-good' : 'is-muted'}" aria-hidden="true" viewBox="0 0 20 20"><path d="M3.5 9a6.5 6.5 0 0 1 11-4.6L16 6m.5-2.5V6H14M16.5 11a6.5 6.5 0 0 1-11 4.6L4 14m-.5 2.5V14H6"/></svg><span>History ${sync.replaceAll('_', ' ')} · ${progress}</span></span>
        <div class="status-actions">
            <form method="post" action="/ui/accounts/${account.id}/reconnect">${csrfField(config)}<button class="icon-button secondary" aria-label="Reconnect account" title="Reconnect account"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M16 8a6.2 6.2 0 0 0-10.5-3L4 6.5m0-3v3h3m-3 5a6.2 6.2 0 0 0 10.5 3L16 13.5m0 3v-3h-3"/></svg></button></form>
            ${account?.needsPairing ? html`<form method="post" action="/ui/accounts/${account.id}/repair">${csrfField(config)}<button class="icon-button secondary" aria-label="Pair account again" title="Pair account again"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M10 3v14M3 10h14"/></svg></button></form>` : html``}
        </div>
        ${account?.lastError ? html`<p class="error">${account.lastError}</p>` : html``}
        </section>`
}


function conversationMarkup(accountId, conversations, selectedJid, query) {
    return html`<div class="search"><label class="sr-only" for="conversation-search">Search chats or messages</label>
        <input id="conversation-search" name="q" value="${query}" placeholder="Search chats or messages"
        hx-get="/ui/accounts/${accountId}/conversations" hx-trigger="input changed delay:300ms, search"
        hx-target="#conversation-list" hx-include="this"></div>
        <div id="conversation-list">${conversationRows(accountId, conversations, selectedJid)}</div>`
}


function conversationRows(accountId, conversations, selectedJid) {
    return conversations.map((chat) => html`
            <a class="conversation ${chat.jid === selectedJid ? 'selected' : ''}"
                href="/accounts/${accountId}?chat=${encodeURIComponent(chat.jid)}">
                <span class="chat-name">${chat.display_name || chat.jid}</span>
                <small>${chat.is_group ? 'Group' : 'Direct'} · ${chat.message_count} messages</small>
                <span class="preview">${chat.last_message_preview || ''}</span>
            </a>`)
}


function messagesMarkup(accountId, chatJid, messages, config) {
    if (!chatJid) return html`<div class="empty"><strong>Your conversations</strong>
        <span>Choose a chat to read its message history.</span></div>`
    return html`<div id="message-list" class="message-list">${messageRows(accountId, chatJid, messages, config)}</div>`
}


function messageRows(accountId, chatJid, messages, config) {
    return messages.map((message) => html`
        <article class="message ${message.from_me ? 'mine' : ''}">
            <header>${message.from_me ? 'You' : message.sender_display_name || message.sender_name || message.sender_jid || 'Contact'}
                <time>${message.message_timestamp ? new Date(message.message_timestamp * 1000).toLocaleString() : message.captured_at}</time>
            </header>
            <p>${message.deleted_at ? '[message deleted]' : message.text || ''}</p>
            ${message.media_kind && !message.deleted_at ? html`<div class="media">
                <span>${message.media_kind} · ${message.media_status}</span>
                ${message.media_status === 'downloaded'
                    ? html`<a href="/ui/accounts/${accountId}/media?chat=${encodeURIComponent(message.chat_jid)}&message=${encodeURIComponent(message.message_id)}">Open media</a>`
                    : html`<form method="post" action="/ui/accounts/${accountId}/media">
                        ${csrfField(config)}
                        <input type="hidden" name="chatJid" value="${message.chat_jid}">
                        <input type="hidden" name="messageId" value="${message.message_id}">
                        <button>Download media</button></form>`}
            </div>` : html``}
        </article>`)
}


function accountRenameDialog(account, config) {
    return html`<dialog id="rename-account-dialog" class="modal" aria-labelledby="rename-account-title">
        <div class="dialog-head"><h2 id="rename-account-title">Rename account</h2>
            <form method="dialog"><button type="submit" class="secondary">Close</button></form></div>
        <div class="dialog-body"><form method="post" action="/ui/accounts/${account.id}/rename">
            ${csrfField(config)}
            <label>Account name<input name="name" value="${account.name}" maxlength="80" autocomplete="off" required></label>
            <button class="secondary">Save</button></form></div></dialog>`
}


function pairingDialog(account, dialogId, autoOpen) {
    return html`<dialog id="${dialogId}" class="modal pairing-modal" aria-labelledby="${dialogId}-title"
        data-pairing-url="/ui/accounts/${account.id}/qr"${autoOpen ? ' data-auto-open' : ''}>
        <div class="dialog-head"><h2 id="${dialogId}-title">Link your WhatsApp</h2>
            <form method="dialog"><button class="secondary" autofocus>Close</button></form>
        </div>
        <div class="dialog-body">
            <p class="pairing-account">${account.name}</p>
            <p class="pairing-instructions">On your phone, open WhatsApp and go to <strong>Linked Devices → Link a Device</strong>. Scan the code below.</p>
            <div class="pairing-preview" data-pairing-preview>
                <p role="status">Getting your QR code…</p>
            </div>
        </div>
    </dialog>`
}


function layout(title, body, account = null, config = null) {
    return html`<!doctype html><html lang="en"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
        <script src="/assets/htmx.min.js" defer></script>
        <style>
        :root{color-scheme:light;--ink:#242b29;--muted:#5c6661;--canvas:#f4f4f0;--surface:#fff;--line:#d9ddd7;--brand:#36594c;--brand-strong:#29483d;--brand-soft:#edf1ec;--danger:#873b3b;--danger-soft:#f7f2ef;--warning:#715b31;--warning-soft:#f5f1e8;font-family:Inter,"Segoe UI",Arial,sans-serif;color:var(--ink);background:var(--canvas);font-size:16px;line-height:1.5}
        *{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--canvas)}
        a{color:#36594c;text-underline-offset:3px}a:hover{color:#243f35}
        :focus-visible{outline:2px solid #647b70;outline-offset:3px;border-radius:3px}
        .top{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:50px;padding:7px clamp(18px,4vw,48px);background:#292f2d;color:#f7f7f4}
        .top a{color:inherit;text-decoration:none;font-weight:650;letter-spacing:.01em}.workspace-nav{display:flex;gap:8px;overflow-x:auto;margin:6px 0 10px;padding:1px 0 4px;border-bottom:1px solid var(--line)}.workspace-nav a{display:inline-flex;align-items:center;min-height:40px;padding:7px 12px;border-radius:5px;color:var(--muted);text-decoration:none;white-space:nowrap}.workspace-nav a:hover{background:#e9ede8;color:var(--ink)}.workspace-nav a[aria-current=page]{background:var(--brand-soft);color:var(--brand-strong);font-weight:700}
        .top-account-status{min-width:0;margin-left:auto}.status-compact{display:flex;align-items:center;gap:6px 14px;flex-wrap:wrap;padding:0;margin:0;border:0;border-radius:0;background:transparent}.status-compact .status-name{color:#fff;font-size:14px;white-space:nowrap}.status-compact .status-item{color:#d2d8d3;font-size:13px;white-space:nowrap}.status-compact .status-icon.is-good{color:#a8d1b6}.status-compact .status-icon.is-muted{color:#c0c7c2}.status-compact .status-actions{margin-left:2px}.status-compact .error{flex-basis:100%;margin:0}
        .data-list{display:grid;gap:10px}.data-row{display:grid;grid-template-columns:3rem minmax(150px,1.2fr) minmax(130px,1fr) minmax(120px,.8fr) minmax(140px,1fr);align-items:center;gap:12px;padding:13px 15px;background:var(--surface);border:1px solid var(--line);border-radius:6px;overflow-wrap:anywhere}.data-row-head{color:var(--muted);font-size:13px;font-weight:650;background:transparent;border:0;padding:2px 15px}.event-title{font-weight:650}.event-meta{color:var(--muted);font-size:13px}.filters{display:flex;align-items:end;gap:10px;flex-wrap:wrap;margin:18px 0}.filters label{min-width:130px;flex:1}.filters input,.filters select{margin-bottom:0}.pager{display:flex;justify-content:space-between;gap:10px;margin-top:16px}.pager a{display:inline-flex;align-items:center;min-height:40px;padding:7px 12px;border:1px solid #c4cbc5;border-radius:5px;color:#39443e;text-decoration:none}.status-uncertain,.status-failed{background:#f6efed;border-color:#eaded9;color:var(--danger)}.status-sent,.status-completed{background:var(--brand-soft);border-color:#d6ded5;color:var(--brand)}.status-accepted,.status-partial,.status-queued,.status-sending{background:var(--warning-soft);border-color:#e7e0d2;color:var(--warning)}
        .wrap{width:min(100% - 40px,1480px);margin:0 auto;padding:18px 0 32px}
        .page-intro{margin-bottom:24px}.page-intro h1{font-size:clamp(26px,3vw,34px);line-height:1.15;letter-spacing:-.025em;margin:0 0 8px}.page-intro p{color:var(--muted);margin:0;max-width:68ch}
        .panel,.status,.account-card{background:var(--surface);border:1px solid var(--line);border-radius:8px}
        .panel{padding:18px;min-width:0}.panel h2{font-size:16px;line-height:1.3;margin:0 0 12px;letter-spacing:-.01em}
        .panel-head,.dialog-head{display:flex;align-items:center;justify-content:space-between;gap:14px}.panel-head h2,.dialog-head h2{margin:0}
        .status{display:flex;gap:8px 14px;align-items:center;flex-wrap:wrap;padding:14px 16px;margin-bottom:12px}.top-account-status .status-compact{padding:0;margin:0;border:0;border-radius:0;background:transparent}.status-name{font-size:16px}.status-name[role=button]{cursor:pointer;text-underline-offset:3px}.status-name[role=button]:hover{text-decoration:underline;text-decoration-style:dotted}.status-item{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:14px}.status-icon{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.status-icon.is-good{color:var(--brand)}.status-icon.is-muted{color:#778079}.status-actions{display:flex;align-items:center;gap:6px;margin-left:auto}.status-actions form{margin:0}.icon-button{width:36px;min-width:36px;height:36px;min-height:36px;padding:8px}.icon-button svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
        .status .error{flex-basis:100%}.pill{display:inline-flex;align-items:center;min-height:24px;padding:2px 8px;border:1px solid #dfe3dd;border-radius:4px;background:#f1f2ef;color:#48514c;font-size:12px;font-weight:600;text-transform:capitalize}
        .pill.connected{background:var(--brand-soft);border-color:#d6ded5;color:#36594c}.pill.pairing,.pill.authenticating{background:var(--warning-soft);border-color:#e7e0d2;color:var(--warning)}.pill.disconnected,.pill.logged_out{background:#f6efed;border-color:#eaded9;color:var(--danger)}
        .error{color:var(--danger);background:var(--danger-soft);border-left:3px solid #a46c64;border-radius:3px;padding:8px 11px;margin:8px 0;width:100%;overflow-wrap:anywhere}
        .account-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:14px}
        .account-card{padding:18px}.account-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px}.account-card-head>a{font-size:18px;font-weight:700}.account-card-status{display:flex;align-items:center;gap:8px}.account-card-status form{margin:0}.account-meta{margin:8px 0 0;color:var(--muted);font-size:14px}.account-meta strong{color:var(--ink)}
        .account-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:14px}.account-actions form{margin:0}
        label{display:block;font-weight:600;font-size:14px}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
        input,textarea,select{display:block;width:100%;min-height:40px;padding:8px 10px;margin:6px 0 12px;border:1px solid #c9cfca;border-radius:5px;background:#fff;color:var(--ink);font:inherit}
        input::placeholder,textarea::placeholder{color:#707973;opacity:1}input:focus,textarea:focus,select:focus{border-color:#647b70}
        input[type=checkbox]{display:inline-block;width:18px;height:18px;min-height:0;margin:0 8px 0 0;vertical-align:middle;accent-color:var(--brand)}
        button{display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:6px 11px;border:1px solid var(--brand);border-radius:5px;background:var(--brand);color:#fff;cursor:pointer;font:inherit;font-size:14px;font-weight:600;transition:background-color .16s ease,border-color .16s ease}
        button:hover{background:var(--brand-strong);border-color:var(--brand-strong)}button.secondary{background:#fff;color:#39443e;border-color:#c4cbc5}button.secondary:hover{background:#f3f4f1;border-color:#929d94}
        .dialog-trigger{font-size:13px;min-height:34px;padding:5px 9px}.add-account-button{flex:0 0 auto;width:max-content;min-width:max-content;min-height:40px;padding:9px 18px;gap:8px;white-space:nowrap}.add-account-button svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}.account-grid{margin-top:18px}.dashboard-actions{display:flex;justify-content:flex-end;margin-bottom:14px}
        .columns{display:grid;grid-template-columns:minmax(270px,310px) minmax(0,1fr);gap:14px;align-items:start}.section{margin-top:12px}
        .search input{margin:0 0 10px}.conversation{display:block;color:inherit;text-decoration:none;padding:11px;border:1px solid transparent;border-bottom-color:var(--line);border-radius:4px;transition:background-color .16s ease,border-color .16s ease}
        .conversation:hover{background:#f5f6f3;color:inherit}.conversation.selected{background:#eef1ed;border-color:#dfe4dd}.chat-name{display:block;font-weight:600;overflow-wrap:anywhere}.conversation small{display:block;color:var(--muted);margin-top:2px}.preview{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted);font-size:14px;margin-top:4px}
        .message-list{height:min(62vh,720px);min-height:340px;overflow:auto;display:flex;flex-direction:column;justify-content:flex-start;gap:9px;padding:14px;background:#f5f5f2;border:1px solid var(--line);border-radius:6px;scrollbar-gutter:stable}
        .message{flex:0 0 auto;max-width:min(82%,620px);align-self:flex-start;background:#fff;border:1px solid #e0e2dd;padding:9px 11px;border-radius:7px;overflow-wrap:anywhere}
        .message.mine{align-self:flex-end;background:#eef1ed;border-color:#dce2da}.message header{font-size:13px;font-weight:600;display:flex;gap:12px;justify-content:space-between;flex-wrap:wrap}.message time{font-size:12px;font-weight:400;color:var(--muted)}.message p{margin:6px 0 0;line-height:1.5;white-space:pre-wrap}
        .media{font-size:13px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:8px}.media form{margin:0}.compose{display:flex;align-items:flex-end;gap:10px;margin-top:12px}.compose textarea{min-height:52px;max-height:180px;resize:vertical;margin:0}.compose button{flex:0 0 auto;min-width:86px}
        .empty{min-height:220px;padding:28px;display:flex;flex-direction:column;justify-content:center;gap:6px;color:var(--muted);text-align:center;border:1px dashed #ccd1cb;border-radius:6px;background:#f8f8f5}.empty strong{color:var(--ink);font-size:16px}
        .section h2{font-size:16px;margin:0 0 8px}.muted{color:var(--muted);font-size:14px}.qr{display:block;width:min(260px,100%);height:auto;aspect-ratio:1;background:#fff;border-radius:4px}
        .contact-table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:8px;background:var(--surface)}.contact-table{width:100%;border-collapse:collapse;text-align:left}.contact-table th{padding:11px 14px;background:#f1f3ef;color:#48514c;font-size:13px;font-weight:700;border-bottom:1px solid var(--line);white-space:nowrap}.contact-table td{padding:10px 14px;border-bottom:1px solid #e8ebe6;vertical-align:middle}.contact-table tbody tr:last-child td{border-bottom:0}.contact-table tbody tr:hover{background:#fafbf9}.contact-identity{min-width:190px}.contact-name{display:block;font-weight:650;cursor:text}.contact-name:hover{text-decoration:underline;text-decoration-style:dotted;text-underline-offset:3px}.contact-phone,.contact-subtle{display:block;color:var(--muted);font-size:13px}.contact-name-input{max-width:280px;margin:0}.contact-name-input[hidden]{display:none}.contact-policy{min-width:190px}.contact-policy select{min-width:175px;margin:0}.contact-row-actions{display:flex;align-items:center;gap:6px;min-width:104px}.contact-row-actions form{margin:0}.contact-row-actions .icon-button[hidden]{display:none}
        .chat-wrap{height:calc(100dvh - 50px);min-height:0;display:flex;flex-direction:column;overflow:hidden;padding-top:4px;padding-bottom:8px}.chat-wrap>.workspace-nav{flex:0 0 auto}.chat-wrap>.columns{flex:1 1 auto;min-height:0;margin-top:4px;align-items:stretch}.chat-wrap .columns>.panel{display:flex;flex-direction:column;min-height:0;overflow:hidden}.chat-wrap .columns>aside.panel{padding:14px 12px}.chat-wrap .columns>aside.panel>.panel-head{flex:0 0 auto}.chat-wrap #conversation-list{min-height:0;flex:1;overflow:auto}.chat-wrap .search{flex:0 0 auto}.chat-panel{gap:8px}.chat-heading{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:38px}.chat-heading h2{min-width:0;margin:0;overflow-wrap:anywhere}.chat-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}.chat-actions form{margin:0}.chat-wrap #message-search{flex:0 0 auto;margin:0}.chat-wrap .message-list{height:auto;min-height:0;flex:1 1 auto}.chat-wrap .compose{flex:0 0 auto;margin-top:2px}.group-members{width:min(760px,calc(100% - 32px))}.group-member-list{display:grid;gap:0}.group-member-head,.group-member{display:grid;grid-template-columns:3rem minmax(160px,1.2fr) minmax(100px,.6fr) minmax(190px,1fr);gap:14px;align-items:center}.group-member-head{padding:2px 4px 8px;color:var(--muted);font-size:13px;font-weight:700}.group-member{padding:10px 4px;border-bottom:1px solid var(--line)}.group-member:last-child{border-bottom:0}.group-member-name{font-weight:650;overflow-wrap:anywhere}.group-member-meta{font-size:13px;color:var(--muted)}.group-member-empty{padding:18px;color:var(--muted);text-align:center}
        .modal{width:min(680px,calc(100% - 32px));max-width:none;max-height:min(86vh,820px);padding:0;border:1px solid #d4d9d3;border-radius:8px;background:var(--surface);color:var(--ink);box-shadow:0 24px 64px rgb(24 31 28 / 22%);overflow:auto}
        .modal::backdrop{background:rgb(25 31 28 / 42%);backdrop-filter:blur(2px)}.dialog-head{position:sticky;top:0;padding:17px 20px;border-bottom:1px solid var(--line);background:var(--surface);z-index:1}.dialog-head h2{font-size:18px}.dialog-body{padding:18px 20px}.dialog-body form{margin:0}.dialog-body .contact-edit{padding:11px 0;border-bottom:1px solid var(--line)}.contact-list-title{font-size:14px;margin:22px 0 4px}
        .pairing-modal{width:min(440px,calc(100% - 32px))}
        .pairing-modal input:not([type=hidden]){border-color:#89958e}
        .pairing-account{margin:0 0 4px;font-weight:700;overflow-wrap:anywhere}
        .pairing-instructions{margin:0 0 16px;color:var(--muted);font-size:14px}
        .pairing-preview{display:grid;place-items:center;min-height:260px;text-align:center;background:var(--brand-soft);border-radius:6px;padding:12px}
        .pairing-preview p{margin:0}
        .pairing-preview a{display:inline-flex;align-items:center;min-height:40px;margin-top:8px}
        .pairing-modal .next-button{display:flex;width:fit-content;margin-left:auto;min-width:82px}
        @media(max-width:760px){.wrap{width:min(100% - 28px,640px);padding:16px 0 24px}.top{padding:7px 16px;flex-wrap:wrap}.top-account-status{width:100%;margin-left:0}.status-compact{gap:6px 12px}.workspace-nav{margin:4px 0 8px}.workspace-nav a{min-height:44px}.page-intro{margin-bottom:16px}.panel{padding:16px}.columns{grid-template-columns:minmax(0,1fr)}.chat-wrap{height:auto;min-height:calc(100dvh - 50px);overflow:visible;padding-bottom:14px}.chat-wrap .columns>.panel{min-height:0;overflow:visible}.chat-wrap #conversation-list{max-height:38vh;flex:0 1 auto}.chat-wrap .message-list{height:48vh;min-height:260px;flex:auto;padding:12px}.message{max-width:92%}.compose{align-items:stretch}.compose button{min-width:74px;padding:8px 11px}button{min-height:44px;padding:8px 12px}.dialog-trigger{min-height:44px}.icon-button{width:44px;min-width:44px;height:44px;min-height:44px}.add-account-button{min-height:44px;padding:10px 18px}.status-actions{margin-left:0}.data-row{grid-template-columns:2.5rem 1fr 1fr}.data-row-head{display:none}.filters label{min-width:calc(50% - 10px)}.group-member-head,.group-member{grid-template-columns:2.5rem minmax(120px,1fr) minmax(80px,.6fr);gap:8px}.group-member-head span:last-child{grid-column:1/-1}.group-member-last-message{grid-column:1/-1}}
        @media(max-width:420px){.wrap{width:calc(100% - 24px)}.account-card-head{align-items:flex-start;flex-direction:column;gap:6px}.compose{flex-direction:row}.compose button{width:auto}.status{padding:13px}.contact-table{min-width:720px}.group-member-head,.group-member{grid-template-columns:2rem 1fr}.group-member .pill,.group-member-last-message{grid-column:2}}
        @media(prefers-reduced-motion:reduce){*,*::before,*::after{scroll-behavior:auto!important;transition-duration:.01ms!important;animation-duration:.01ms!important;animation-iteration-count:1!important}}
        </style></head><body><header class="top"><a href="/">WhatsApp Dots Agent</a><a href="/archive">Archive</a><a href="/automation">Automations</a><a href="/integrations">Draft approvals</a>
            ${account ? html`<div id="account-status" class="top-account-status" aria-live="polite" hx-get="/ui/accounts/${account.id}/status" hx-trigger="load, every 5s" hx-swap="innerHTML">${accountStatusMarkup(account, config)}</div>` : html``}</header>${body}${account ? accountRenameDialog(account, config) : html``}
        <script>
        function openDialog(dialog) {
            if (!dialog || dialog.open) return;
            dialog.showModal();
            if (!dialog.dataset.pairingUrl) return;

            const preview = dialog.querySelector('[data-pairing-preview]');
            const waiting = preview.innerHTML;
            const controller = new AbortController();
            let lastMarkup;

            dialog.addEventListener('close', () => {
                controller.abort();
                if (preview.querySelector('[data-pairing-connected]')) window.location.reload();
                preview.innerHTML = waiting;
            }, { once: true });

            async function refreshPairing() {
                if (!dialog.open || controller.signal.aborted) return;
                try {
                    const response = await fetch(dialog.dataset.pairingUrl, {
                        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
                    });
                    if (!response.ok) throw new Error('Pairing status unavailable');
                    const markup = await response.text();
                    if (!dialog.open || controller.signal.aborted) return;
                    if (markup !== lastMarkup) {
                        preview.innerHTML = markup;
                        const instructions = dialog.querySelector('.pairing-instructions');
                        instructions.hidden = Boolean(preview.querySelector('[data-pairing-terminal]'));
                        lastMarkup = markup;
                    }
                    if (preview.querySelector('[data-pairing-terminal]')) return;
                } catch {
                    if (!dialog.open || controller.signal.aborted) return;
                    const message = '<p role="status">Could not load pairing status. Retrying…</p>';
                    if (message !== lastMarkup) preview.innerHTML = message;
                    lastMarkup = message;
                }
                setTimeout(refreshPairing, 2000);
            }
            dialog.querySelector('.pairing-instructions').hidden = false;
            refreshPairing();
        }
        const messageList = document.getElementById('message-list');
        if (messageList) {
            const showLatest = () => { messageList.scrollTop = messageList.scrollHeight; };
            showLatest();
            document.body.addEventListener('htmx:afterSwap', (event) => {
                if (event.detail.target === messageList) showLatest();
            });
        }
        const autoPairing = document.querySelector('[data-auto-open]');
        if (autoPairing) {
            openDialog(autoPairing);
            history.replaceState(null, '', '/');
        }
        const setContactEdit=(display,input,editing)=>{if(!display||!input)return;display.hidden=editing;input.hidden=!editing;input.readOnly=!editing;if(editing)input.focus()};
        document.addEventListener('click',event=>{const trigger=event.target.closest('[data-open-dialog]');if(trigger){openDialog(document.getElementById(trigger.dataset.openDialog));return}const edit=event.target.closest('[data-edit-contact]');if(edit){const row=edit.closest('tr');setContactEdit(row?.querySelector('[data-contact-name]'),row?.querySelector('[data-contact-name-input]'),true);edit.setAttribute('hidden','');row?.querySelector('[data-cancel-contact]')?.removeAttribute('hidden');return}const cancel=event.target.closest('[data-cancel-contact]');if(cancel){const row=cancel.closest('tr');const input=row?.querySelector('[data-contact-name-input]');if(input)input.value=input.defaultValue;setContactEdit(row?.querySelector('[data-contact-name]'),input,false);row?.querySelector('[data-edit-contact]')?.removeAttribute('hidden');cancel.setAttribute('hidden','')}});
        document.addEventListener('dblclick',event=>{if(event.target.closest('[data-rename-trigger]'))document.getElementById('rename-account-dialog')?.showModal()});
        document.addEventListener('dblclick',event=>{const display=event.target.closest('[data-contact-name]');if(display){const row=display.closest('tr');setContactEdit(display,row?.querySelector('[data-contact-name-input]'),true);row?.querySelector('[data-edit-contact]')?.setAttribute('hidden','');row?.querySelector('[data-cancel-contact]')?.removeAttribute('hidden')}});
        document.addEventListener('keydown',event=>{const trigger=event.target.closest('[data-rename-trigger]');if(trigger&&(event.key==='Enter'||event.key===' ')){event.preventDefault();document.getElementById('rename-account-dialog')?.showModal();return}const display=event.target.closest('[data-contact-name]');if(display&&(event.key==='Enter'||event.key===' ')){event.preventDefault();const row=display.closest('tr');setContactEdit(display,row?.querySelector('[data-contact-name-input]'),true);row?.querySelector('[data-edit-contact]')?.setAttribute('hidden','');row?.querySelector('[data-cancel-contact]')?.removeAttribute('hidden')}})
        </script>
        </body></html>`
}


function workspaceNavigation(accountId, active) {
    return html`<nav class="workspace-nav" aria-label="Account workspace">
        <a href="/accounts/${accountId}" aria-current="${active === 'chats' ? 'page' : 'false'}">Chats</a>
        <a href="/accounts/${accountId}/contacts" aria-current="${active === 'contacts' ? 'page' : 'false'}">Contacts</a>
        <a href="/accounts/${accountId}/outbox" aria-current="${active === 'outbox' ? 'page' : 'false'}">Send outbox</a>
        <a href="/activity?account=${encodeURIComponent(accountId)}" aria-current="${active === 'activity' ? 'page' : 'false'}">Activity</a>
    </nav>`
}


function uiActivityAction(path) {
    if (path === '/ui/accounts') return 'account.add'
    if (path.endsWith('/reconnect')) return 'account.reconnect'
    if (path.endsWith('/repair')) return 'account.repair'
    if (path.endsWith('/rename')) return 'account.rename'
    if (path.endsWith('/contacts/update')) return 'contact.update'
    if (path.endsWith('/contacts')) return 'contact.add'
    if (path.endsWith('/send')) return 'send'
        if (path.endsWith('/history')) return 'history'
    if (path.endsWith('/media')) return 'media'
    return null
}


function apiActivityAction(method, path) {
    if (path === '/status') return 'service.status'
    if (path === '/send') return 'send'
    if (path === '/api/v1/status') return 'service.status'
    if (path === '/api/v1/accounts') return 'service.accounts'
    if (path.endsWith('/conversations')) return 'conversations'
    if (path.endsWith('/messages')) return method === 'GET' ? 'read' : null
    if (path.endsWith('/contacts')) return method === 'GET' ? 'contacts' : 'contact.add'
    if (path.endsWith('/groups/join')) return method === 'POST' ? 'group.join' : null
    if (path.includes('/groups/')) return 'members'
    if (path.endsWith('/outbox')) return 'outbox'
    if (path.endsWith('/export')) return 'export'
    if (path.includes('/media/') && path.endsWith('/download')) return 'media'
    if (path.includes('/media/')) return 'media'
    if (path.endsWith('/name')) return 'account.rename'
    if (path.endsWith('/reconnect')) return 'account.reconnect'
    if (path.endsWith('/repair')) return 'account.repair'
    if (path.endsWith('/forget-auth')) return 'account.forget-auth'
    if (method === 'DELETE' && /^\/api\/v1\/accounts\/[^/]+$/.test(path)) return 'account.delete'
    if (path.endsWith('/react')) return 'react'
    if (path.endsWith('/send')) return 'send'
    if (path.endsWith('/history')) return 'history'
    return null
}


function addRequestActivity(manager, event) {
    try { manager.recordActivity(event) } catch (error) {
        console.error(`WhatsApp activity record could not be saved (${error?.code || 'storage_error'}).`)
    }
}


function activityActionLabel(action) {
    return ({
        'account.add': 'Add account', 'account.delete': 'Delete account', 'account.forget-auth': 'Remove account authentication',
        'account.reconnect': 'Reconnect account', 'account.rename': 'Rename account', 'account.disconnect': 'WhatsApp disconnected', 'account.repair': 'Pair account again',
        'contact.add': 'Add contact', 'contact.update': 'Update contact', conversations: 'View conversations',
        contacts: 'View contacts', export: 'Export messages', history: 'Request older history', members: 'View group members',
        'group.join': 'Join group',
        media: 'Retrieve media', outbox: 'View send outbox',
        read: 'Read messages', react: 'React to message', send: 'Send message', 'service.accounts': 'List accounts', 'service.start': 'Start service',
        'service.status': 'Check service status', 'command.invalid': 'Invalid command',
    })[action] || action.replaceAll('.', ' ').replaceAll('-', ' ')
}


function activityTargetLabel(event, labels) {
    if (!event.chat_jid || !event.account_id) return '—'
    return labels.get(event.account_id)?.get(event.chat_jid) || event.chat_jid
}


function activityOutcomeLabel(outcome) {
    return ({ completed: 'Completed', accepted: 'Accepted', sent: 'Sent', failed: 'Failed',
        partial: 'Partial', uncertain: 'Uncertain' })[outcome] || outcome
}


export function createApp(manager, config, shutdown) {
    const app = new Hono()
    app.use('*', localHostMiddleware)
    app.use('/api/*', bodyLimit({ maxSize: MAX_REQUEST_BYTES }))
    registerDashboard(app,manager,{ config,sameSecret,sameOriginMutation,serveMedia,requireToken })
    registerArchiveRoutes(app, manager, { config, layout, csrfField, authorizeUiMutation, uiForm, requireToken })
    app.use('/ui/*', bodyLimit({ maxSize: MAX_REQUEST_BYTES }))
    app.use('/api/v1/*', async (context, next) => {
        const url = new URL(context.req.url)
        if (url.pathname === '/api/v1/activity' || context.req.header('X-WhatsApp-Activity-Operation')) return next()
        const startedAt = Date.now()
        await next()
        const action = apiActivityAction(context.req.method, url.pathname)
        if (!action) return
        let details = {}
        let outcome = context.res.status >= 400 ? 'failed'
            : context.res.status === 202 && ['history','account.reconnect','account.repair'].includes(action) ? 'accepted' : 'completed'
        let relatedId = null
        let activityChatJid = url.searchParams.get('chat') || null
        try {
            const result = await context.res.clone().json()
            if (Number.isFinite(result.count)) details.count = result.count
            if (action === 'send' && typeof result.error === 'string' && /send outcome is uncertain/i.test(result.error)) outcome = 'uncertain'
            if (typeof result.status === 'string' && ['sent', 'uncertain', 'accepted', 'failed'].includes(result.status)) {
                outcome = result.status
            } else if (action === 'history' && context.res.status < 400) outcome = 'accepted'
            relatedId = result.requestId || result.provider_message_id || result.messageId || null
            if (result.requestId) details.requestId = result.requestId
            if (result.provider_message_id) details.providerMessageId = result.provider_message_id
            if (result.messageId) details.messageId = result.messageId
            if (typeof result.chat_jid === 'string') activityChatJid = result.chat_jid
            if (action === 'group.join' && typeof result.groupId === 'string') {
                activityChatJid = result.groupId
                details.status = result.status
                if (result.status === 'pending_approval') outcome = 'accepted'
            }
        } catch { /* Non-JSON routes still get a status-only activity entry. */ }
        const accountId = url.pathname.match(/\/api\/v1\/accounts\/([^/]+)/)?.[1]
        addRequestActivity(manager, {
            id: randomUUID(), source: 'api', action, accountId: accountId ? decodeURIComponent(accountId) : null,
            chatJid: activityChatJid, outcome, relatedId,
            durationMs: Date.now() - startedAt, details,
            errorCode: outcome === 'uncertain' ? (action === 'group.join' ? 'join_uncertain' : 'send_uncertain')
                : outcome === 'failed' ? `http_${context.res.status}` : null,
        })
    })
    app.use('/ui/*', async (context, next) => {
        if (context.req.method !== 'POST') return next()
        const path = new URL(context.req.url).pathname
        const action = uiActivityAction(path)
        if (!action) return next()
        const startedAt = Date.now()
        let form
        try { form = await context.req.raw.clone().formData() } catch { form = new FormData() }
        await next()
        const accountId = path.match(/^\/ui\/accounts\/([^/]+)/)?.[1]
            || context.get('addedAccountId')
            || null
        const chatJid = form.get('chatJid')
        const details = {}
        const messageId = form.get('messageId')
        if (typeof messageId === 'string' && messageId.length <= 200) details.messageId = messageId
        let outcome = context.res.status >= 400 ? 'failed'
            : ['history', 'account.reconnect', 'account.repair', 'account.add'].includes(action) ? 'accepted' : 'completed'
        if (action === 'send' && context.res.status >= 400 && accountId) {
            const uncertain = manager.listOutbox(accountId, 10).some((item) => item.chat_jid === chatJid && item.status === 'uncertain')
            if (uncertain) outcome = 'uncertain'
        }
        addRequestActivity(manager, {
            id: randomUUID(), source: 'ui', action, accountId,
            chatJid: typeof chatJid === 'string' && chatJid.includes('@') ? chatJid.slice(0, 160) : null,
            outcome,
            durationMs: Date.now() - startedAt, details,
            errorCode: context.res.status >= 400 ? `http_${context.res.status}` : null,
        })
    })

    app.get('/assets/htmx.min.js', async (context) => {
        const asset = fileURLToPath(new URL('../../node_modules/htmx.org/dist/htmx.min.js', import.meta.url))
        const content = await readFile(asset)
        context.header('Content-Type', 'text/javascript; charset=utf-8')
        return context.body(content)
    })

    app.get('/legacy', (context) => {
        const accounts = manager.listAccounts()
        const pairingAccountId = context.req.query('pair')
        return context.html(layout('WhatsApp accounts', html`<main class="wrap">
            <header class="dashboard-actions"><button type="button" class="dialog-trigger add-account-button" data-open-dialog="add-account-dialog" aria-haspopup="dialog">
                <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M10 3v14M3 10h14"/></svg><span>Add account</span></button></header>
            <dialog id="add-account-dialog" class="modal pairing-modal" aria-labelledby="add-account-title">
                <div class="dialog-head"><h2 id="add-account-title">Add account</h2>
                    <form method="dialog"><button type="submit" class="secondary">Close</button></form></div>
                <div class="dialog-body"><form method="post" action="/ui/accounts">
                    ${csrfField(config)}
                    <label>Account name<input name="name" maxlength="80" pattern=".*\\S.*" placeholder="e.g. Personal" autocomplete="off" autofocus required></label>
                    <button class="next-button">Next</button></form></div>
            </dialog>
            <h1>WhatsApp accounts</h1><div class="account-grid">${accounts.map((account) => {
                const autoPair = account.id === pairingAccountId
                const canPair = !account.connected && !account.needsPairing
                    && (autoPair || !account.lastConnectedAt || account.qrAvailable || account.status === 'authenticating')
                const dialogId = 'pair-account-' + account.id
                return html`<section class="account-card">
                    <div class="account-card-head"><a href="/accounts/${account.id}">${account.name}</a>
                        <div class="account-card-status"><span class="pill ${account.status}">${account.status.replaceAll('_', ' ')}</span>
                        ${account.status !== 'connected' && !account.needsPairing ? html`<form method="post" action="/ui/accounts/${account.id}/reconnect">${csrfField(config)}<button class="icon-button secondary" aria-label="Reconnect account" title="Reconnect account"><svg aria-hidden="true" viewBox="0 0 20 20"><path d="M16 8a6.2 6.2 0 0 0-10.5-3L4 6.5m0-3v3h3m-3 5a6.2 6.2 0 0 0 10.5 3L16 13.5m0 3v-3h-3"/></svg></button></form>` : html``}</div></div>
                    <p class="account-meta"><strong>${account.phone || 'Phone not linked yet'}</strong>
                        <span aria-hidden="true"> · </span>History sync: ${account.syncStatus.replaceAll('_', ' ')}</p>
                    ${account.lastError ? html`<p class="error">${account.lastError}</p>` : html``}
                    ${canPair ? html`<div class="account-actions"><button type="button" class="secondary" data-open-dialog="${dialogId}" aria-controls="${dialogId}" aria-haspopup="dialog">Show pairing code</button></div>` : html``}
                    ${account.needsPairing ? html`<div class="account-actions"><form method="post" action="/ui/accounts/${account.id}/repair">
                            ${csrfField(config)}
                            <button>Re-pair</button></form></div>` : html``}
                    ${autoPair || canPair ? pairingDialog(account, dialogId, autoPair) : html``}
                </section>`
            })}</div>
        </main>`))
    })

    app.get('/activity', (context) => {
        const accounts = manager.listAccounts()
        const allowedSources = new Set(['cli', 'helper', 'ui', 'api', 'service'])
        const allowedOutcomes = new Set(['completed', 'accepted', 'sent', 'failed', 'partial', 'uncertain'])
        const accountId = String(context.req.query('account') || '')
        const source = String(context.req.query('source') || '')
        const action = String(context.req.query('action') || '')
        const outcome = String(context.req.query('outcome') || '')
        const since = String(context.req.query('since') || '')
        const until = String(context.req.query('until') || '')
        const page = Math.min(Math.max(Number(context.req.query('page')) || 1, 1), 2001)
        const pageSize = 50
        const validDate = (value) => {
            if (!value) return true
            if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
            const parsed = new Date(`${value}T00:00:00.000Z`)
            return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
        }
        const filters = {
            accountId: accounts.some((account) => account.id === accountId) ? accountId : null,
            source: allowedSources.has(source) ? source : null,
            action: action && /^[a-z.-]{1,48}$/.test(action) ? action : null,
            outcome: allowedOutcomes.has(outcome) ? outcome : null,
            since: validDate(since) ? (since ? `${since}T00:00:00.000Z` : null) : null,
            until: validDate(until) ? (until ? new Date(Date.parse(`${until}T00:00:00.000Z`) + 86_400_000).toISOString() : null) : null,
            limit: pageSize,
            offset: (page - 1) * pageSize,
        }
        const { items, total } = manager.listActivity(filters)
        const labels = new Map()
        for (const account of accounts) {
            const names = new Map()
            for (const contact of manager.listContacts(account.id)) names.set(contact.jid, contact.name || contact.notify || contact.phone)
            for (const chat of manager.listConversations(account.id)) {
                if (!chat.display_name) continue
                for (const chatJid of chat.chat_jids || [chat.jid]) names.set(chatJid, chat.display_name)
            }
            labels.set(account.id, names)
        }
        const query = new URLSearchParams()
        if (filters.accountId) query.set('account', filters.accountId)
        if (filters.source) query.set('source', filters.source)
        if (filters.action) query.set('action', filters.action)
        if (filters.outcome) query.set('outcome', filters.outcome)
        if (validDate(since) && since) query.set('since', since)
        if (validDate(until) && until) query.set('until', until)
        const pageHref = (nextPage) => {
            const params = new URLSearchParams(query)
            params.set('page', String(nextPage))
            return `/activity?${params.toString()}`
        }
        const selectedAccount = filters.accountId ? accounts.find((account) => account.id === filters.accountId) : null
        return context.html(layout('Activity · WhatsApp', html`<main class="wrap">
            ${filters.accountId ? workspaceNavigation(filters.accountId, 'activity') : html``}
            <form class="filters" method="get" action="/activity">
                <label>Account<select name="account"><option value="">All accounts</option>
                    ${accounts.map((account) => html`<option value="${account.id}"${filters.accountId === account.id ? ' selected' : ''}>${account.name}</option>`)}</select></label>
                <label>Source<select name="source"><option value="">All sources</option>
                    ${['cli', 'helper', 'ui', 'api', 'service'].map((item) => html`<option value="${item}"${filters.source === item ? ' selected' : ''}>${item === 'ui' ? 'Operator UI' : item === 'api' ? 'API' : item === 'helper' ? 'Agent helper' : 'CLI'}</option>`)}</select></label>
                <label>Action<select name="action"><option value="">All actions</option>
                    ${['send','history','read','export','media','contacts','contact.add','contact.update','contact.invalid','conversations','members','outbox','account.add','account.rename','account.reconnect','account.repair','account.forget-auth','account.delete','service.status','service.accounts','command.invalid'].map((item) => html`<option value="${item}"${filters.action === item ? ' selected' : ''}>${activityActionLabel(item)}</option>`)}</select></label>
                <label>Outcome<select name="outcome"><option value="">All outcomes</option>
                    ${['completed','accepted','sent','failed','partial','uncertain'].map((item) => html`<option value="${item}"${filters.outcome === item ? ' selected' : ''}>${activityOutcomeLabel(item)}</option>`)}</select></label>
                <label>From<input type="date" name="since" value="${validDate(since) ? since : ''}"></label>
                <label>Through<input type="date" name="until" value="${validDate(until) ? until : ''}"></label>
                <button class="secondary">Filter</button>
            </form>
            <div class="data-row data-row-head" aria-hidden="true"><span>#</span><span>Action and time</span><span>Account and target</span><span>Source</span><span>Outcome</span></div>
            <div class="data-list" aria-live="polite">${items.length ? items.map((event, index) => html`<article class="data-row">
                <span>${filters.offset + index + 1}</span>
                <span><strong class="event-title">${activityActionLabel(event.action)}</strong><small class="event-meta"><br>${new Date(event.created_at).toLocaleString()}</small></span>
                <span><strong>${accounts.find((account) => account.id === event.account_id)?.name || (event.account_id ? 'Deleted account' : 'Service')}</strong><small class="event-meta"><br>${activityTargetLabel(event, labels)}</small></span>
                <span>${event.source === 'ui' ? 'Operator UI' : event.source === 'helper' ? 'Agent helper' : event.source === 'api' ? 'API' : 'CLI'}</span>
                <span><span class="pill status-${event.outcome}">${activityOutcomeLabel(event.outcome)}</span></span>
            </article>`) : html`<div class="empty"><strong>No activity found</strong><span>Try changing the filters, or run a WhatsApp command.</span></div>`}</div>
            <nav class="pager" aria-label="Activity pages">${page > 1 ? html`<a class="secondary" href="${pageHref(page - 1)}">Previous</a>` : html`<span></span>`}
                ${items.length === pageSize && page * pageSize < total ? html`<a class="secondary" href="${pageHref(page + 1)}">Next</a>` : html`<span></span>`}</nav>
            <p class="event-meta">${total ? `Showing ${filters.offset + 1}–${filters.offset + items.length} of ${total}` : 'No matching events'}</p>
        </main>`, selectedAccount, config))
    })

    app.get('/accounts/:accountId', async (context) => {
        const { accountId } = context.req.param()
        const account = manager.getAccount(accountId)
        if (!account) return context.notFound()
        const query = escapeQuery(context.req.query('q'))
        const requestedJid = context.req.query('chat') || ''
        const conversations = manager.listConversations(accountId, query)
        const allConversations = query ? manager.listConversations(accountId) : conversations
        const selectedChat = requestedJid ? allConversations.find((chat) =>
            chat.jid === requestedJid || chat.chat_jids?.includes(requestedJid)) : null
        const selectedJid = selectedChat?.jid || requestedJid
        const messages = selectedJid ? manager.listMessages(accountId, selectedJid, { limit: 200 }) : []
        const groupParticipants = selectedChat?.is_group ? await manager.listGroupParticipants(accountId, selectedJid) : []
        return context.html(layout(`${account.name} · WhatsApp`, html`<main class="wrap chat-wrap">
            ${workspaceNavigation(accountId, 'chats')}
            <div class="columns section">
                <aside class="panel"><div class="panel-head"><h2>Conversations</h2></div>
                    ${conversationMarkup(accountId, conversations, selectedJid, query)}
                </aside>
                <section class="panel chat-panel">
                    <header class="chat-heading"><h2>${selectedChat?.display_name || selectedJid || 'Messages'}</h2>
                    ${selectedJid ? html`<div class="chat-actions"><form method="post" action="/ui/accounts/${accountId}/history">
                        ${csrfField(config)}<input type="hidden" name="chatJid" value="${selectedJid}">
                        <button class="icon-button secondary" aria-label="Load 50 older messages" title="Load 50 older messages">
                            <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M10 3v10m0 0 4-4m-4 4-4-4M4 16h12"/></svg></button></form>
                        ${selectedChat?.is_group ? html`<button type="button" class="icon-button secondary" data-open-dialog="group-members-dialog" aria-label="View group members" title="View group members">
                            <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="7" cy="7" r="3"/><path d="M2 17v-1a5 5 0 0 1 10 0v1m2-12a3 3 0 0 1 0 6m1 1a4 4 0 0 1 3 4v1"/></svg></button>` : html``}
                    </div>` : html``}</header>
                    ${selectedJid ? html`<label class="sr-only" for="message-search">Search messages in this chat</label>
                        <input id="message-search" name="q" placeholder="Search messages in this chat"
                        hx-get="/ui/accounts/${accountId}/messages?chat=${encodeURIComponent(selectedJid)}"
                        hx-trigger="input changed delay:300ms, search" hx-target="#message-list" hx-include="this">` : html``}
                    ${messagesMarkup(accountId, selectedJid, messages, config)}
                    ${selectedJid ? html`<form class="compose" method="post" action="/ui/accounts/${accountId}/send">
                        ${csrfField(config)}
                        <input type="hidden" name="chatJid" value="${selectedJid}">
                        <label class="sr-only" for="message-compose">Write a message</label>
                        <textarea id="message-compose" name="text" maxlength="4096" placeholder="Write a message" required></textarea>
                        <button>Send</button></form>` : html``}
                </section>
            </div>
            ${selectedChat?.is_group ? html`<dialog id="group-members-dialog" class="modal group-members" aria-labelledby="group-members-title">
                <div class="dialog-head"><h2 id="group-members-title">${selectedChat.display_name} · members</h2>
                    <form method="dialog"><button type="submit" class="icon-button secondary" aria-label="Close group members" title="Close">
                        <svg aria-hidden="true" viewBox="0 0 20 20"><path d="m4 4 12 12M16 4 4 16"/></svg></button></form></div>
                <div class="dialog-body"><div class="group-member-list">
                    ${groupParticipants.map((member, index) => html`<article class="group-member">
                        <span>${index + 1}</span>
                        <strong class="group-member-name">${member.display_name || 'Name unavailable'}</strong>
                        <span class="pill">${member.role === 'superadmin' ? 'Group owner' : member.role === 'admin' ? 'Admin' : 'Member'}</span>
                        <span class="group-member-meta group-member-last-message">${member.last_message_at
                            ? html`Last message <time datetime="${new Date(Number(member.last_message_at) * 1000).toISOString()}">${new Date(Number(member.last_message_at) * 1000).toLocaleString()}</time>`
                            : 'No message recorded'}</span>
                    </article>`)}
                    ${groupParticipants.length ? html`` : html`<p class="group-member-empty">No group members are available yet.</p>`}
                </div></div></dialog>` : html``}
        </main>`, account, config))
    })

    app.get('/accounts/:accountId/contacts', (context) => {
        const accountId = context.req.param('accountId')
        const account = manager.getAccount(accountId)
        if (!account) return context.notFound()
        const query = escapeQuery(context.req.query('q'))
        const contacts = manager.listContacts(accountId, query)
        return context.html(layout(`Contacts · ${account.name}`, html`<main class="wrap">
            ${workspaceNavigation(accountId, 'contacts')}
            <section class="panel section"><h2>Add contact</h2><form method="post" action="/ui/accounts/${accountId}/contacts">
                ${csrfField(config)}
                <div class="filters"><label>Contact name<input name="name" autocomplete="name" required></label>
                    <label>Phone number<input name="phone" type="tel" autocomplete="tel" required></label>
                    <label><span>Media handling</span><select name="known"><option value="false" selected>Unknown · download on request</option><option value="true">Known · download media automatically</option></select></label>
                    <button>Add contact</button></div></form></section>
            <form class="filters" method="get" action="/accounts/${accountId}/contacts">
                <label>Search contacts<input name="q" value="${query}" autocomplete="off"></label><button class="secondary">Search</button>
            </form>
            ${contacts.length ? html`<div class="contact-table-wrap"><table class="contact-table"><thead><tr>
                <th scope="col">#</th><th scope="col">Contact</th><th scope="col">Phone</th><th scope="col">Media handling</th><th scope="col">Verified name</th><th scope="col">Actions</th>
            </tr></thead><tbody>${contacts.map((contact, index) => {
                const formId = `contact-edit-${index}`
                const displayName = contact.name || contact.notify || contact.phone || 'Unknown contact'
                return html`<tr>
                    <td>${index + 1}</td><td class="contact-identity"><strong class="contact-name" data-contact-name tabindex="0" role="button" aria-label="Edit ${displayName}; double-click or press Enter">${displayName}</strong>
                        <label class="sr-only" for="${formId}-name">Contact name</label>
                        <input id="${formId}-name" class="contact-name-input" data-contact-name-input form="${formId}" name="name" value="${contact.name || contact.notify || displayName}" readonly hidden required>
                        <small class="contact-subtle">${contact.is_known ? 'Known contact' : 'Unknown contact'}</small></td>
                    <td>${contact.phone || 'No phone number'}<small class="contact-phone">${contact.is_known ? 'Saved service contact' : 'Identifier only'}</small></td>
                    <td class="contact-policy"><label class="sr-only" for="${formId}-known">Media handling for ${displayName}</label>
                        <select id="${formId}-known" form="${formId}" name="isKnown">
                            <option value="true"${Boolean(contact.is_known) ? ' selected' : ''}>Known · download automatically</option>
                            <option value="false"${!contact.is_known ? ' selected' : ''}>Unknown · download on request</option>
                        </select></td>
                    <td>${contact.verified_name || '—'}</td>
                    <td><div class="contact-row-actions"><form id="${formId}" method="post" action="/ui/accounts/${accountId}/contacts/update">
                        ${csrfField(config)}<input type="hidden" name="jid" value="${contact.jid}">
                        <button type="button" class="icon-button secondary" data-edit-contact aria-label="Edit ${displayName}" title="Edit contact">
                            <svg aria-hidden="true" viewBox="0 0 20 20"><path d="m13 4 3 3M4 16l3-.7L16 6a2.1 2.1 0 0 0-3-3L4 12z"/></svg></button>
                        <button type="button" class="icon-button secondary" data-cancel-contact hidden aria-label="Cancel editing ${displayName}" title="Cancel edit">
                            <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M5 5l10 10M15 5 5 15"/></svg></button>
                        <button type="submit" class="icon-button" data-save-contact aria-label="Save ${displayName}" title="Save contact">
                            <svg aria-hidden="true" viewBox="0 0 20 20"><path d="m4 10 4 4 8-8"/></svg></button>
                    </form></div></td>
                </tr>`
            })}</tbody></table></div>` : html`<div class="empty"><strong>No contacts found</strong><span>Add a service contact or adjust the search.</span></div>`}
        </main>`, account, config))
    })

    app.get('/accounts/:accountId/outbox', (context) => {
        const accountId = context.req.param('accountId')
        const account = manager.getAccount(accountId)
        if (!account) return context.notFound()
        const page = Math.min(Math.max(Number(context.req.query('page')) || 1, 1), 2001)
        const pageSize = 50
        const outbox = manager.listOutbox(accountId, pageSize + 1, (page - 1) * pageSize)
        const hasNext = outbox.length > pageSize
        const rows = outbox.slice(0, pageSize)
        const names = new Map()
        for (const contact of manager.listContacts(accountId)) names.set(contact.jid, contact.name || contact.notify || contact.phone)
        for (const chat of manager.listConversations(accountId)) {
            if (!chat.display_name) continue
            for (const chatJid of chat.chat_jids || [chat.jid]) names.set(chatJid, chat.display_name)
        }
        return context.html(layout(`Send outbox · ${account.name}`, html`<main class="wrap">
            ${workspaceNavigation(accountId, 'outbox')}
            <div class="data-row data-row-head" aria-hidden="true"><span>#</span><span>Recipient</span><span>Type and time</span><span>Provider reference</span><span>Outcome</span></div>
            <div class="data-list">${rows.length ? rows.map((item, index) => html`<article class="data-row">
                <span>${(page - 1) * pageSize + index + 1}</span>
                <span><strong class="event-title">${names.get(item.chat_jid) || item.chat_jid}</strong><small class="event-meta"><br>${item.chat_jid}</small></span>
                <span>${item.command}<small class="event-meta"><br>Created ${new Date(item.created_at).toLocaleString()}</small></span>
                <span class="event-meta">${item.provider_message_id || 'No provider message ID'}</span>
                <span><span class="pill status-${item.status}">${item.status}</span><small class="event-meta"><br>Updated ${new Date(item.updated_at).toLocaleString()}</small></span>
            </article>`) : html`<div class="empty"><strong>No outgoing messages yet</strong><span>Messages sent from Chats or the CLI will appear here.</span></div>`}</div>
            <nav class="pager" aria-label="Send outbox pages">${page > 1 ? html`<a class="secondary" href="/accounts/${accountId}/outbox?page=${page - 1}">Previous</a>` : html`<span></span>`}
                ${hasNext ? html`<a class="secondary" href="/accounts/${accountId}/outbox?page=${page + 1}">Next</a>` : html`<span></span>`}</nav>
        </main>`, account, config))
    })

    app.get('/ui/accounts/:accountId/status', (context) => {
        const account = manager.getAccount(context.req.param('accountId'))
        if (!account) return context.notFound()
        return context.html(accountStatusMarkup(account, config))
    })

    app.get('/ui/accounts/:accountId/conversations', (context) => {
        const accountId = context.req.param('accountId')
        const query = escapeQuery(context.req.query('q'))
        const selectedJid = context.req.query('chat') || ''
        return context.html(html`${conversationRows(accountId, manager.listConversations(accountId, query), selectedJid)}`)
    })

    app.get('/ui/accounts/:accountId/messages', (context) => {
        const accountId = context.req.param('accountId')
        const chatJid = context.req.query('chat') || ''
        if (!chatJid) return context.text('')
        const messages = manager.listMessages(accountId, chatJid, {
            query: escapeQuery(context.req.query('q')),
            limit: 200,
        })
        return context.html(html`${messageRows(accountId, chatJid, messages, config)}`)
    })

    app.get('/ui/accounts/:accountId/export', (context) => {
        const rows = manager.exportMessages(context.req.param('accountId'), {
            chatJid: context.req.query('chat') || null,
            since: context.req.query('since') ? Number(context.req.query('since')) : null,
            limit: context.req.query('limit'),
        })
        context.header('Content-Type', 'application/x-ndjson; charset=utf-8')
        return context.body(rows.map((row) => JSON.stringify(toPublicMessage(row))).join('\n') + (rows.length ? '\n' : ''))
    })

    app.get('/ui/accounts/:accountId/qr', async (context) => {
        const accountId = context.req.param('accountId')
        const account = manager.getAccount(accountId)
        if (!account) return context.notFound()
        if (account.connected) return context.html(html`<div data-pairing-terminal data-pairing-connected>
            <p role="status"><strong>Connected</strong></p>
            <a href="/accounts/${accountId}">Open chats</a>
        </div>`)
        if (account.needsPairing) return context.html(html`<div data-pairing-terminal>
            <p role="status">${account.lastError || 'This account needs to be paired again.'}</p>
            <form method="post" action="/ui/accounts/${accountId}/repair">
                ${csrfField(config)}<button>Pair again</button>
            </form>
        </div>`)
        const qr = manager.pairingQr(accountId)
        if (!qr) {
            const message = account.lastError ? 'Waiting for WhatsApp to reconnect…' : 'Getting your QR code…'
            return context.html(html`<p role="status">${message}</p>`)
        }
        const dataUrl = await QRCode.toDataURL(qr, { errorCorrectionLevel: 'M', margin: 4, width: 260 })
        return context.html(html`<img class="qr" width="260" height="260" alt="WhatsApp pairing QR code" src="${dataUrl}">`)
    })

    app.get('/ui/accounts/:accountId/media', async (context) => {
        const accountId = context.req.param('accountId')
        const chatJid = context.req.query('chat')
        const messageId = context.req.query('message')
        const mediaPath = manager.getMediaPath(accountId, chatJid, messageId)
        if (!mediaPath) return context.notFound()
        return serveMedia(context, mediaPath)
    })

    app.post('/ui/accounts', async (context) => {
        const authorized = await authorizeUiMutation(context, config)
        const form = authorized ? await uiForm(context) : null
        if (!form || !sameSecret(form._csrf, config.formToken)) {
            return context.html(layout('Reopen WhatsApp setup', html`<main class="wrap">
                <section class="panel">
                    <h1>Reopen WhatsApp setup</h1>
                    <p>Open the current console and choose Add account again.</p>
                    <p><a href="/">Open the WhatsApp console</a></p>
                </section>
            </main>`), 403)
        }
        const account = manager.addAccount(String(form.name || 'WhatsApp account'))
        context.set('addedAccountId', account.id)
        return context.redirect(`/legacy?pair=${encodeURIComponent(account.id)}`, 303)
    })
    app.post('/ui/accounts/:accountId/reconnect', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        await manager.reconnect(context.req.param('accountId'))
        return context.redirect(`/accounts/${context.req.param('accountId')}`, 303)
    })
    app.post('/ui/accounts/:accountId/rename', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        manager.renameAccount(context.req.param('accountId'), form.name)
        return context.redirect(`/accounts/${context.req.param('accountId')}`, 303)
    })
    app.post('/ui/accounts/:accountId/repair', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const account = await manager.repairAccount(context.req.param('accountId'))
        return context.redirect(`/?pair=${encodeURIComponent(account.id)}`, 303)
    })
    app.post('/ui/accounts/:accountId/contacts', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        manager.addContact(context.req.param('accountId'), {
            name: form.name, phone: form.phone, isKnown: form.known === 'on' || form.known === 'true',
        })
        return context.redirect(`/accounts/${context.req.param('accountId')}/contacts`, 303)
    })
    app.post('/ui/accounts/:accountId/contacts/update', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        manager.updateContact(context.req.param('accountId'), {
            jid: form.jid, name: form.name, isKnown: form.isKnown,
        })
        return context.redirect(`/accounts/${context.req.param('accountId')}/contacts`, 303)
    })
    app.post('/ui/accounts/:accountId/send', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        await manager.send(context.req.param('accountId'), {
            target: form.chatJid, text: form.text, command: 'send', idempotencyKey: randomUUID(),
        })
        return context.redirect(`/accounts/${context.req.param('accountId')}?chat=${encodeURIComponent(String(form.chatJid || ''))}`, 303)
    })
    app.post('/ui/accounts/:accountId/history', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        await manager.requestOlderHistory(context.req.param('accountId'), String(form.chatJid || ''), 50)
        return context.redirect(`/accounts/${context.req.param('accountId')}?chat=${encodeURIComponent(String(form.chatJid || ''))}`, 303)
    })
    app.post('/ui/accounts/:accountId/media', async (context) => {
        if (!await authorizeUiMutation(context, config)) return context.text('Forbidden.', 403)
        const form = await uiForm(context)
        await manager.downloadMedia(context.req.param('accountId'), String(form.chatJid || ''), String(form.messageId || ''))
        return context.redirect(`/accounts/${context.req.param('accountId')}?chat=${encodeURIComponent(String(form.chatJid || ''))}`, 303)
    })

    app.get('/api/v1/activity', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.query('account') || null
        if (accountId && !manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        const source = context.req.query('source') || null
        const action = context.req.query('action') || null
        const outcome = context.req.query('outcome') || null
        if (source && !['cli', 'helper', 'ui', 'api', 'service'].includes(source)) return sendJson(context, { ok: false, error: 'Invalid activity source.' }, 400)
        if (outcome && !['completed', 'accepted', 'sent', 'failed', 'partial', 'uncertain'].includes(outcome)) return sendJson(context, { ok: false, error: 'Invalid activity outcome.' }, 400)
        const since = context.req.query('since') || null
        const until = context.req.query('until') || null
        const dateValid = (value) => !value || (/^\d{4}-\d{2}-\d{2}(?:T.*Z)?$/.test(value)
            && Number.isFinite(Date.parse(value.length === 10 ? `${value}T00:00:00.000Z` : value)))
        if (!dateValid(since) || !dateValid(until)) return sendJson(context, { ok: false, error: 'Activity dates must use YYYY-MM-DD or UTC ISO format.' }, 400)
        const page = Math.min(Math.max(Number(context.req.query('page')) || 1, 1), 2001)
        const result = manager.listActivity({
            accountId, source, action, outcome,
            since: since && since.length === 10 ? `${since}T00:00:00.000Z` : since,
            until: until && until.length === 10 ? new Date(Date.parse(`${until}T00:00:00.000Z`) + 86_400_000).toISOString() : until,
            limit: context.req.query('limit') || 50,
            offset: (page - 1) * Math.min(Math.max(Number(context.req.query('limit')) || 50, 1), 100),
        })
        return sendJson(context, { ok: true, ...result, page })
    })
    app.post('/api/v1/activity', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const body = await context.req.json()
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(context, { ok: false, error: 'Activity event is invalid.' }, 400)
        const actions = new Set([
            'service.start', 'service.status', 'service.accounts', 'conversations', 'contacts', 'members',
            'read', 'history', 'media', 'export', 'outbox', 'send', 'contact.add', 'contact.update',
            'account.add', 'account.rename', 'account.reconnect', 'account.repair', 'account.forget-auth',
            'account.delete', 'command.invalid', 'contact.invalid',
        ])
        const sources = new Set(['cli', 'helper'])
        const outcomes = new Set(['completed', 'accepted', 'sent', 'failed', 'uncertain'])
        if (!actions.has(body.action) || !sources.has(body.source) || !outcomes.has(body.outcome)) {
            return sendJson(context, { ok: false, error: 'Activity event is invalid.' }, 400)
        }
        manager.recordActivity({
            id: /^[0-9a-f-]{36}$/i.test(body.id || '') ? body.id : randomUUID(),
            accountId: body.action === 'account.delete' ? null : (typeof body.accountId === 'string' ? body.accountId : null),
            source: body.source,
            action: body.action,
            chatJid: typeof body.chatJid === 'string' && body.chatJid.includes('@') ? body.chatJid.slice(0, 160) : null,
            outcome: body.outcome,
            relatedId: typeof body.relatedId === 'string' ? body.relatedId.slice(0, 200) : null,
            durationMs: Number.isFinite(body.durationMs) ? body.durationMs : null,
            details: body.details,
            errorCode: typeof body.errorCode === 'string' && /^[a-z0-9_-]{1,64}$/i.test(body.errorCode) ? body.errorCode : null,
        })
        return sendJson(context, { ok: true }, 201)
    })

    if (shutdown) app.post('/api/v1/service/stop', context => {
        const denied = requireToken(context,config.manageToken)
        if (denied) return denied
        context.header('Connection','close')
        setImmediate(shutdown)
        return sendJson(context,{ok:true,status:'stopping'},202)
    })
    app.get('/api/v1/status', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accounts = manager.listAccounts()
        return sendJson(context, { ok: true, listenerConnected: accounts.some((account) => account.connected), accounts,
            storage: { database: DATABASE_FILE, attachments: MEDIA_DIRECTORY } })
    })
    app.get('/api/v1/accounts', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accounts = manager.listAccounts()
        return sendJson(context, { ok: true, count: accounts.length, accounts })
    })
    app.get('/api/v1/accounts/:accountId/conversations', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.param('accountId')
        if (!manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        return sendJson(context, { ok: true, conversations: manager.listConversations(accountId, escapeQuery(context.req.query('q'))) })
    })
    app.get('/api/v1/accounts/:accountId/messages', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.param('accountId')
        const chatJid = context.req.query('chat') || ''
        if (!manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        if (!chatJid) return sendJson(context, { ok: false, error: 'chat query parameter is required.' }, 400)
        const messages = manager.listMessages(accountId, chatJid, {
            query: escapeQuery(context.req.query('q')),
            before: context.req.query('before') ? Number(context.req.query('before')) : null,
            limit: Number(context.req.query('limit') || 100),
        })
        return sendJson(context, { ok: true, count: messages.length, messages: messages.map(toPublicMessage) })
    })
    app.get('/api/v1/accounts/:accountId/contacts', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.param('accountId')
        if (!manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        const contacts = manager.listContacts(accountId, escapeQuery(context.req.query('q')))
        return sendJson(context, { ok: true, count: contacts.length, contacts })
    })
    app.get('/api/v1/accounts/:accountId/groups/:groupJid/participants', async (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.param('accountId')
        const groupJid = context.req.param('groupJid')
        if (!manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        if (!groupJid.endsWith('@g.us')) return sendJson(context, { ok: false, error: 'A group JID is required.' }, 400)
        return sendJson(context, { ok: true, participants: await manager.listGroupParticipants(accountId, groupJid) })
    })
    app.get('/api/v1/accounts/:accountId/outbox', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const accountId = context.req.param('accountId')
        const requestId = context.req.query('requestId')
        if (requestId) {
            const entry = getOutboxByIdempotencyKey(accountId, 'cli:' + requestId)
            return sendJson(context, { ok: true, outbox: entry ? [entry] : [] })
        }
        return sendJson(context, { ok: true, outbox: manager.listOutbox(accountId, context.req.query('limit'), context.req.query('offset')) })
    })
    app.get('/api/v1/accounts/:accountId/export', (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const rows = manager.exportMessages(context.req.param('accountId'), {
            chatJid: context.req.query('chat') || null,
            since: context.req.query('since') ? Number(context.req.query('since')) : null,
            limit: context.req.query('limit'),
        })
        context.header('Content-Type', 'application/x-ndjson; charset=utf-8')
        return context.body(rows.map((row) => JSON.stringify(toPublicMessage(row))).join('\n') + (rows.length ? '\n' : ''))
    })
    app.post('/api/v1/accounts/:accountId/media/:messageId/download', async (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const body = await context.req.json()
        const path = await manager.downloadMedia(context.req.param('accountId'), String(body.chatJid || ''), context.req.param('messageId'))
        return sendJson(context, { ok: true, path })
    })
    app.get('/api/v1/accounts/:accountId/media/:messageId', async (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const chatJid = context.req.query('chat') || ''
        const mediaPath = manager.getMediaPath(context.req.param('accountId'), chatJid, context.req.param('messageId'))
        if (!mediaPath) return context.notFound()
        return serveMedia(context, mediaPath)
    })
    app.post('/api/v1/accounts/:accountId/contacts', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const body = await context.req.json()
        const accountId = context.req.param('accountId')
        if (!manager.getAccount(accountId)) return sendJson(context, { ok: false, error: 'Account not found.' }, 404)
        if (body.syncToPhone === true) {
            const result = await manager.saveContactToPhone(accountId, body)
            return sendJson(context, { ok: true, ...result }, result.status === 'whatsapp_verified' ? 200 : 202)
        }
        return sendJson(context, { ok: true, status: 'local_saved', contact: manager.addContact(accountId, body) }, 201)
    })
    app.patch('/api/v1/accounts/:accountId/name', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const body = await context.req.json()
        const account = manager.renameAccount(context.req.param('accountId'), body.name)
        return sendJson(context, { ok: true, account })
    })
    app.post('/api/v1/accounts/:accountId/reconnect', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const account = await manager.reconnect(context.req.param('accountId'))
        return sendJson(context, { ok: true, account }, 202)
    })
    app.post('/api/v1/accounts/:accountId/repair', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const account = await manager.repairAccount(context.req.param('accountId'))
        return sendJson(context, { ok: true, account }, 202)
    })
    app.post('/api/v1/accounts/:accountId/forget-auth', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const result = await manager.forgetAuthentication(context.req.param('accountId'))
        return sendJson(context, { ok: true, ...result })
    })
    app.delete('/api/v1/accounts/:accountId', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const result = await manager.deleteAccount(context.req.param('accountId'))
        return sendJson(context, { ok: true, ...result })
    })
    app.post('/api/v1/accounts/:accountId/groups/join', async (context) => {
        const denied = requireToken(context, config.manageToken)
        if (denied) return denied
        const body = await context.req.json()
        const result = await manager.joinGroup(context.req.param('accountId'), body?.invite)
        return sendJson(context, { ok: true, ...result },
            ['pending_approval', 'uncertain'].includes(result.status) ? 202 : 200)
    })
    app.post('/api/v1/accounts/:accountId/send', async (context) => {
        const denied = requireToken(context, config.sendToken)
        if (denied) return denied
        const body = await context.req.json()
        const result = await manager.send(context.req.param('accountId'), {
            target: body.target || body.phone,
            command: body.command || 'send',
            text: body.text,
            filePath: body.file || body.filePath,
            idempotencyKey: body.idempotencyKey,
        })
        return sendJson(context, { ok: true, ...result }, result.status === 'sent' ? 200 : 202)
    })
    app.post('/api/v1/accounts/:accountId/react', async (context) => {
        const denied = requireToken(context, config.sendToken)
        if (denied) return denied
        const body = await context.req.json()
        const result = await manager.react(context.req.param('accountId'), {
            chatJid: body.chatJid,
            messageId: body.messageId,
            emoji: body.emoji,
        })
        return sendJson(context, { ok: true, ...result })
    })
    app.post('/api/v1/accounts/:accountId/history', async (context) => {
        const denied = requireToken(context, config.readToken)
        if (denied) return denied
        const body = await context.req.json()
        const request = await manager.requestOlderHistory(context.req.param('accountId'), String(body.chatJid || ''), body.count)
        return sendJson(context, { ok: true, ...request }, 202)
    })

    app.onError((error, context) => {
        const safeMessage = String(error?.message || 'Unexpected service error')
            .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
            .replace(/(token|secret|password|mediaKey|auth)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
            .replace(/[A-Za-z0-9+/=_-]{80,}/g, '[redacted value]')
            .replace(/[A-Za-z]:\\[^\s]+/g, '[local path]')
            .slice(0, 300)
        console.error(`WhatsApp web request failed: ${context.req.method} ${context.req.path} (${error?.name || 'Error'}).`)
        if (context.req.path.startsWith('/api/')) return sendJson(context, { ok: false, error: safeMessage }, 400)
        return context.text(safeMessage, 400)
    })
    return app
}


async function serveMedia(context, relativePath) {
    const path = resolveStoredMediaPath(relativePath)
    const file = await stat(path)
    if (!file.isFile()) return context.notFound()
    const contentType = MEDIA_TYPES.get(extname(path).toLowerCase()) || 'application/octet-stream'
    context.header('Content-Type', contentType)
    context.header('Content-Length', String(file.size))
    context.header('Content-Disposition', `inline; filename="${path.split(/[\\/]/).pop().replace(/[^a-zA-Z0-9._-]/g, '_')}"`)
    return context.body(Readable.toWeb(createReadStream(path)))
}


export async function startControlServer(manager, server, shutdown) {
    if (!server?.listening || server.address()?.port !== CONTROL_PORT) {
        throw new Error('The WhatsApp control port must be claimed before initializing the service.')
    }
    const config = await loadOrCreateControlConfig()
    const app = createApp(manager, config, shutdown)
    server.removeAllListeners('request')
    server.on('request', getRequestListener(app.fetch))
    console.log(`WhatsApp Hono console listening on ${CONTROL_HOST}:${CONTROL_PORT}`)
    return server
}
