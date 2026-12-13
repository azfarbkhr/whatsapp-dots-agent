import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { DATA_DIRECTORY, SERVICE_DIRECTORY, db, getMessage, updateMedia } from '../storage/store.js'
import { messageRef, resolveMessage } from './search.js'
import { propose, validChat } from './access.js'
import { accountSenderId, attachmentSnapshot, buildEventPayload, readEventPayload, storeEventPayload, storeReceiverName, whatsappEvents } from './event-ledger.js'
import { parseReceiverCommand } from './receiver-command.js'

export { getWhatsAppEvent, listWhatsAppEvents, whatsappEvents } from './event-ledger.js'

const maxQueue = 1000
const receiverTimeoutSeconds = 60 * 60
const allowedFields = ['messageRef', 'text', 'sentAt', 'accountId', 'chatId', 'senderId', 'type', 'status']
const events = ['message.received','message.edited','message.reaction','message.deleted','account.connection','history.completed']
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fileVariable = '{{event.file}}'
const variableDirectoryPrefix = 'receiver-event-'

function validateReceiver(value) {
    if (!value || typeof value !== 'object') throw new Error('Enter receiver settings.')
    const name = typeof value.name === 'string' ? value.name.trim() : ''
    if (!name || name.length > 80) throw new Error('Enter a receiver name of up to 80 characters.')
    const accountId = value.accountId
    if (typeof accountId !== 'string'
        || !db.prepare('SELECT 1 FROM accounts WHERE id=? AND is_active=1 AND pairing_pending=0').get(accountId)) {
        throw new Error('Select a linked WhatsApp account.')
    }
    if (!Array.isArray(value.events) || !value.events.length || value.events.some(event => !whatsappEvents.includes(event))) {
        throw new Error('Select at least one supported WhatsApp event.')
    }
    const prefix = value.prefix ?? ''
    if (typeof prefix !== 'string' || prefix.length > 200) throw new Error('Use a message prefix of up to 200 characters.')
    function addresses(items = []) {
        if (!Array.isArray(items) || items.length > 100 || items.some(item => !validChat(item))) {
            throw new Error('Select up to 100 exact WhatsApp addresses per filter.')
        }
        return [...new Set(items)]
    }
    const command = parseReceiverCommand(value.command)
    return {
        format: 'receiver-v1', name, events: [...new Set(value.events)],
        match: { accountId, chatIds: addresses(value.chatIds), senderIds: addresses(value.senderIds), prefix,
            maxAgeSeconds: 300 },
        command: { ...command, line: value.command.trim(), timeoutSeconds: receiverTimeoutSeconds },
        result: 'status', retry: 'manual', inputTemplate: null, diagnostics: true,
    }
}

export function validateRule(value) {
    const { event, match, command, fields, instructions = '', result = 'status', retry = 'manual',
        inputTemplate = null } = value
    if (!events.includes(event) || !match?.accountId
        || !db.prepare('SELECT 1 FROM accounts WHERE id=?').get(match.accountId)) throw new Error('Select a valid event and account.')
    if (event.startsWith('message.') && (!validChat(match.chatId) || (event !== 'message.deleted' && !validChat(match.senderId)))) {
        throw new Error('Message rules require an exact chat ID. Incoming messages, edits and reactions also require a trusted sender ID.')
    }
    if (event !== 'message.received' && result === 'draft_reply') throw new Error('Draft replies require an incoming message.')
    if (typeof command?.executable !== 'string' || !isAbsolute(command.executable)
        || !Array.isArray(command.args) || command.args.length > 64
        || command.args.some((arg) => typeof arg !== 'string' || arg.length > 4000)) {
        throw new Error('Supply an absolute executable path and a fixed argument array.')
    }
    if (!Array.isArray(fields) || fields.some((field) => !allowedFields.includes(field))
        || typeof instructions !== 'string' || instructions.length > 8000
        || (inputTemplate !== null && (typeof inputTemplate !== 'string' || inputTemplate.length > 8000))
        || !['status', 'draft_reply'].includes(result) || !['manual', 'idempotent'].includes(retry)) {
        throw new Error('Invalid rule fields, instructions, input template, output mode or retry policy.')
    }
    for (const key of ['prefix', 'type', 'status']) {
        if (match[key] !== undefined && (typeof match[key] !== 'string' || match[key].length > 200)) {
            throw new Error('Invalid rule filter.')
        }
    }
    return { event, match: { ...match, maxAgeSeconds: Math.min(86400, Math.max(5, Number(match.maxAgeSeconds) || 300)) },
        command: { executable: command.executable, args: command.args,
            timeoutSeconds: Math.min(600, Math.max(1, Number(command.timeoutSeconds) || 90)) },
        fields, instructions, result, retry, inputTemplate, diagnostics:value.diagnostics === true }
}

export function saveRule(id, value) {
    return writeRule(id, validateRule(value))
}

function writeRule(id, config, keepEnabled = false) {
    if (id) {
        return db.transaction(() => {
            const result = db.prepare(`UPDATE archive_rules SET account_id=?, version=version+1,
                enabled=CASE WHEN ? THEN enabled ELSE 0 END, config=? WHERE id=?`)
                .run(config.match.accountId, Number(keepEnabled), JSON.stringify(config), id)
            if (!result.changes) throw new Error('Rule unavailable.')
            db.prepare(`UPDATE archive_runs SET status='cancelled', finished_at=?, payload=NULL
                WHERE rule_id=? AND status IN ('queued','retry')`).run(Date.now(), id)
            return id
        })()
    }
    id = randomUUID()
    db.prepare('INSERT INTO archive_rules VALUES(?,?,1,0,?)').run(id, config.match.accountId, JSON.stringify(config))
    return id
}

export function saveReceiver(id, value) {
    return getReceiver(writeRule(id, validateReceiver(value), true))
}

export function setReceiverEnabled(id, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Specify whether the receiver should be enabled.')
    db.transaction(() => {
        if (!db.prepare('UPDATE archive_rules SET enabled=? WHERE id=?').run(Number(enabled), id).changes) {
            throw new Error('Receiver unavailable.')
        }
        if (!enabled) db.prepare(`UPDATE archive_runs SET status='cancelled',finished_at=?,payload=NULL
            WHERE rule_id=? AND status IN ('queued','retry')`).run(Date.now(),id)
    })()
    return getReceiver(id)
}

function presentReceiver(row) {
    if (!row) return null
    const config = JSON.parse(row.config)
    const match = config.match
    const events = (config.events || [config.event]).filter(event => whatsappEvents.includes(event))
    const lastRun = db.prepare(`SELECT id,status,finished_at AS finishedAt, created_at AS createdAt
        FROM archive_runs WHERE rule_id=? ORDER BY rowid DESC LIMIT 1`).get(row.id) || null
    const fixedArgs = [config.command?.executable, ...(config.command?.args || [])]
    const command = config.command?.line || fixedArgs.filter(Boolean).map(arg => /[\s'"]/.test(arg)
        ? '"' + arg.replace(/\\*"/g, quoted => '\\'.repeat(quoted.length * 2 - 1) + '"').replace(/\\+$/, suffix => suffix + suffix) + '"'
        : arg).join(' ')
    return { id: row.id, name: config.name || 'Command receiver', accountId: row.account_id, accountName: row.account_name,
        enabled: Boolean(row.enabled), version: row.version, events, command,
        chatIds: match.chatIds || (match.chatId ? [match.chatId] : []),
        senderIds: match.senderIds || (match.senderId ? [match.senderId] : []), prefix: match.prefix || '', lastRun,
        status:lastRun?.status || null,lastRunAt:lastRun?.finishedAt || lastRun?.createdAt || null }
}

export function getReceiver(id) {
    return presentReceiver(db.prepare(`SELECT r.*,a.name AS account_name FROM archive_rules r
        JOIN accounts a ON a.id=r.account_id WHERE r.id=?`).get(id))
}

export function listReceivers(accountId = null) {
    return db.prepare(`SELECT r.*,a.name AS account_name FROM archive_rules r JOIN accounts a ON a.id=r.account_id
        WHERE (? IS NULL OR r.account_id=?) ORDER BY r.rowid DESC`).all(accountId,accountId)
        .map(presentReceiver).filter(rule => rule.events.length)
}

export function retryReceiverRun(id) {
    return db.transaction(() => {
        const row = db.prepare(`SELECT r.*,rule.enabled,rule.version AS current_version
            FROM archive_runs r JOIN archive_rules rule ON rule.id=r.rule_id WHERE r.id=?`).get(id)
        if (!row || row.status !== 'failed' || !row.payload || !row.enabled || row.version !== row.current_version) {
            throw new Error('Only a failed run for the current enabled receiver can be retried.')
        }
        const payload = JSON.parse(row.payload)
        payload.expiresAt = Date.now() + 300_000
        db.prepare(`UPDATE archive_runs SET status='queued',error=NULL,retry_at=NULL,finished_at=NULL,payload=? WHERE id=?`)
            .run(JSON.stringify(payload),id)
        return { id,status:'queued' }
    })()
}

export function matchRule(config, event, eventData, now = Date.now()) {
    const { match } = config
    if (!(config.events || [config.event]).includes(event) || match.accountId !== eventData.accountId) return false
    if (match.chatIds?.length && !matchesAnyAddress(match.accountId,match.chatIds,eventData.chatId)) return false
    if (match.senderIds?.length && !matchesAnyAddress(match.accountId,match.senderIds,eventData.senderId)) return false
    return ['chatId', 'senderId', 'type', 'status'].every((key) => !config.match[key] || config.match[key] === eventData[key])
        && (!config.match.prefix || eventData.text?.startsWith(config.match.prefix))
        && (event !== 'message.received' || Boolean(eventData.sentAt
            && now - eventData.sentAt * 1000 <= config.match.maxAgeSeconds * 1000))
}

function matchesAnyAddress(accountId, choices, actual) {
    if (!actual) return false
    const base = (address) => address.replace(/:\d+(?=@)/,'')
    const canonical = (address) => db.prepare('SELECT phone_jid FROM contact_lid_aliases WHERE account_id=? AND lid_jid=?')
        .get(accountId,address)?.phone_jid || address
    if (choices.includes(actual)) return true
    const target = canonical(base(actual))
    return choices.some(choice => canonical(base(choice)) === target)
}

function capture(id, event, data, identity) {
    return db.transaction(() => captureInTransaction(id,event,data,identity))()
}

function captureInTransaction(id, event, data, identity) {
    const now = Date.now()
    if (!db.prepare('INSERT OR IGNORE INTO archive_events VALUES(?,?,?,?)').run(id, data.accountId, event, now).changes) return
    const eventData = whatsappEvents.includes(event) ? buildEventPayload(id,event,data,now,identity) : null
    if (eventData) storeEventPayload(id,eventData)
    if (data.waitForMedia) db.prepare('INSERT INTO archive_pending_event_media VALUES(?,?)').run(id,data.messageRef)
    for (const rule of db.prepare('SELECT * FROM archive_rules WHERE enabled=1 AND account_id=?').all(data.accountId)) {
        const config = JSON.parse(rule.config)
        if (!matchRule(config, event, data, now)) continue
        const overLimit = db.prepare("SELECT count(*) AS n FROM archive_runs WHERE status IN ('queued','retry')").get().n >= maxQueue
            || db.prepare('SELECT count(*) AS n FROM archive_runs WHERE rule_id=? AND created_at>?').get(rule.id, now - 60_000).n >= 30
        const payload = { data: Object.fromEntries((config.fields || []).filter((key) => data[key] !== undefined).map((key) => [key, data[key]])),
            ref: data.messageRef, kind: event,
            expiresAt: (event === 'message.received' ? data.sentAt * 1000 : now) + config.match.maxAgeSeconds * 1000 }
        const runId = randomUUID()
        db.prepare('INSERT INTO archive_runs(id,event_id,rule_id,version,status,created_at,payload,error) VALUES(?,?,?,?,?,?,?,?)')
            .run(runId, id, rule.id, rule.version, overLimit ? 'expired' : 'queued', now,
                overLimit ? null : JSON.stringify(payload), overLimit ? 'Queue or rule rate limit exceeded.' : null)
        storeReceiverName(runId,config.name || 'Command receiver')
    }
}

export function captureIncoming(row, waitForMedia = false) {
    captureMessage('message.received',row,waitForMedia)
}

export function captureSent(row) {
    captureMessage('message.sent',row)
}

function captureMessage(kind,row,waitForMedia = false) {
    if (!row) return
    const ref = messageRef(row)
    const senderId = kind === 'message.sent' ? accountSenderId(row.account_id) : row.sender_jid
    capture(digest([kind, ref]), kind, { messageRef: ref, messageRow: row, waitForMedia,
        accountId: row.account_id, chatId: row.chat_jid, senderId, sentAt: row.message_timestamp,
        text: row.text, type: row.message_type })
}

function settleEventMedia(eventId, row) {
    db.transaction(() => {
        if (!db.prepare('DELETE FROM archive_pending_event_media WHERE event_id=?').run(eventId).changes) return
        if (row && !row.deleted_at && ['queued','downloading','deferred'].includes(row.media_status)) {
            const error = 'Automatic attachment download did not complete.'
            updateMedia(row.account_id,row.chat_jid,row.message_id,{ status:'failed',error },row.participant_jid)
            row.media_status = 'failed'
        }
        db.prepare(`UPDATE archive_event_payloads SET payload=json_set(payload,'$.data.message.attachments',json(?))
            WHERE event_id=?`).run(JSON.stringify(attachmentSnapshot(row)),eventId)
    })()
}

export function settleIncomingMedia(accountId, chatId, id, participant) {
    const ref = messageRef({ account_id:accountId,chat_jid:chatId,message_id:id,participant_jid:participant })
    const eventId = digest(['message.received',ref])
    if (db.prepare('SELECT 1 FROM archive_pending_event_media WHERE event_id=?').get(eventId)) {
        settleEventMedia(eventId,getMessage(accountId,chatId,id,participant))
    }
}

export function recoverPendingEventMedia() {
    for (const pending of db.prepare('SELECT * FROM archive_pending_event_media').all()) {
        let row
        try { row = resolveMessage(pending.message_ref) } catch { /* The message was deleted. */ }
        settleEventMedia(pending.event_id,row)
    }
}

export function captureConnection(accountId, status) {
    const latest = db.prepare("SELECT kind FROM archive_events WHERE account_id=? AND kind LIKE 'connection:%' ORDER BY rowid DESC LIMIT 1").get(accountId)
    if (latest?.kind === 'connection:' + status) return
    const id = randomUUID()
    capture(id, 'account.connection', { accountId, status })
    db.prepare('UPDATE archive_events SET kind=? WHERE id=?').run('connection:' + status, id)
}

export function captureProviderEvent(kind, identity, data) {
    capture(digest([kind,data.accountId,identity]),kind,data,identity)
}

async function runReceiver(config, envelope, signal) {
    if (!config.command.args.some(arg => arg.includes(fileVariable))) return runCommand(config,envelope,signal)
    let directory, file
    try {
        directory = await mkdtemp(join(DATA_DIRECTORY,variableDirectoryPrefix))
        file = join(directory,'event.json')
        await writeFile(file,JSON.stringify(envelope,null,2) + '\n',{ flag:'wx',mode:0o600 })
        const args = config.command.args.map(arg => arg.replaceAll(fileVariable,file))
        return await runCommand({ ...config, command:{...config.command,args} },envelope,signal)
    } catch {
        return { status:'failed', error:'Could not prepare the event payload file.' }
    } finally {
        if (file) await unlink(file).catch(() => {})
        if (directory) await rmdir(directory).catch(() => {})
    }
}

export async function cleanReceiverFiles(now = Date.now()) {
    const entries = await readdir(DATA_DIRECTORY,{ withFileTypes:true })
    for (const entry of entries) {
        if (!entry.isDirectory() || !/^receiver-event-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
        const path = join(DATA_DIRECTORY,entry.name)
        const info = await stat(path).catch(() => null)
        if (!info || now - info.mtimeMs < 86_400_000) continue
        await unlink(join(path,'event.json')).catch(() => {})
        await rmdir(path).catch(() => {})
    }
}

function runCommand(config, envelope, signal) {
    return new Promise((resolve) => {
        let output = ''
        let stderr = ''
        let size = 0
        let stopped = null
        let child
        const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'USERPROFILE', 'HOME',
            'APPDATA', 'LOCALAPPDATA'].filter((key) => process.env[key]).map((key) => [key, process.env[key]]))
        try {
            child = spawn(config.command.executable, config.command.args, {
                cwd: config.format === 'receiver-v1' ? SERVICE_DIRECTORY : dirname(config.command.executable),
                env, shell: false, windowsHide: true,
                detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
            })
        } catch {
            resolve({ status: 'failed', error: 'Executable could not be started.' })
            return
        }
        function stop(reason) {
            if (stopped) return
            stopped = reason
            child.stdout.destroy()
            child.stderr.destroy()
            if (!child.pid) return
            if (process.platform === 'win32') {
                const killer = spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
                    ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
                killer.on('error', () => child.kill())
                killer.on('exit', (code) => { if (code !== 0) child.kill() })
            } else {
                try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
            }
        }
        const abort = () => stop('Interrupted during shutdown.')
        const timeoutSeconds = config.format === 'receiver-v1' ? receiverTimeoutSeconds : config.command.timeoutSeconds
        const timer = setTimeout(() => stop('Command timed out.'), timeoutSeconds * 1000)
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
            size += Buffer.byteLength(chunk)
            if (size > 65_536) stop('Command output exceeded 64 KiB.')
            else output += chunk
        })
        child.stderr.setEncoding('utf8').on('data', (chunk) => {
            if (config.diagnostics && stderr.length < 2048) stderr += chunk.slice(0,2048-stderr.length)
        })
        child.stdin.on('error', () => {})
        child.on('error', (error) => {
            if (!child.pid) {
                clearTimeout(timer)
                signal?.removeEventListener('abort', abort)
                resolve({ status: ['EAGAIN', 'EBUSY', 'ETXTBSY'].includes(error.code) ? 'retry' : 'failed',
                    error: 'Executable could not be started.' })
            }
        })
        child.on('close', (code) => {
            clearTimeout(timer)
            signal?.removeEventListener('abort', abort)
            resolve({ status: stopped ? 'uncertain' : (code === 0 ? 'succeeded' : 'failed'),
                error: stopped || (code === 0 ? null : 'Command returned a nonzero exit status.'), code, output,
                diagnostics:stderr.replace(/\bBearer\s+[^\s]+/gi,'Bearer [redacted]')
                    .replace(/(token|secret|password|apikey|api_key)\s*[:=]\s*[^\s,]+/gi,'$1=[redacted]') || null })
        })
        const input = config.inputTemplate === null ? JSON.stringify(envelope) + '\n'
            : config.inputTemplate.replace(/\{\{(\w+)\}\}/g, (_, key) =>
                String(key === 'instructions' ? envelope.instructions : envelope.data[key] ?? ''))
        child.stdin.end(input, 'utf8')
    })
}

export async function processRun(signal) {
    const now = Date.now()
    const row = db.prepare(`SELECT r.*, rules.config FROM archive_runs r JOIN archive_rules rules ON rules.id=r.rule_id
        WHERE rules.enabled=1 AND rules.version=r.version AND r.status IN ('queued','retry') AND COALESCE(r.retry_at,0)<=?
        AND NOT EXISTS (SELECT 1 FROM archive_pending_event_media p WHERE p.event_id=r.event_id)
        ORDER BY r.created_at,r.rowid LIMIT 1`).get(now)
    if (!row) return
    const payload = JSON.parse(row.payload || 'null')
    const config = JSON.parse(row.config)
    if (!payload || payload.expiresAt < now) {
        db.prepare("UPDATE archive_runs SET status='expired',finished_at=?,payload=NULL WHERE id=?").run(now, row.id)
        return
    }
    const modern = config.format === 'receiver-v1'
    if (!modern && payload.ref) {
        try { resolveMessage(payload.ref) } catch {
            db.prepare("UPDATE archive_runs SET status='cancelled',finished_at=?,payload=NULL WHERE id=?").run(now, row.id)
            return
        }
    }
    db.transaction(() => {
        db.prepare("UPDATE archive_runs SET status='running',started_at=?,attempt=attempt+1 WHERE id=?").run(now, row.id)
        db.prepare("INSERT INTO archive_attempts(run_id,number,started_at,status) VALUES(?,?,?,'running')")
            .run(row.id,row.attempt + 1,now)
    })()
    const snapshot = modern ? db.prepare('SELECT payload FROM archive_event_payloads WHERE event_id=?').get(row.event_id)?.payload : null
    const result = modern
        ? snapshot ? await runReceiver(config,readEventPayload(snapshot),signal)
            : { status:'failed', error:'The saved WhatsApp event payload is unavailable.' }
        : await runCommand(config, { schemaVersion: 1, eventId: row.event_id, runId: row.id,
            eventType: payload.kind, instructions: config.instructions, data: payload.data },signal)
    const stillEnabled = db.prepare('SELECT enabled FROM archive_rules WHERE id=? AND version=?').get(row.rule_id, row.version)?.enabled
    if (result.status === 'succeeded' && config.result === 'draft_reply' && !payload.test && stillEnabled) {
        try {
            propose({ kind: 'reply', ref: payload.ref, requestId: row.id, content: result.output.trim() },
                { actor: 'Automation ' + row.rule_id, runId: row.id })
        } catch {
            result.status = 'failed'
            result.error = 'Output could not become a reply. Check the source message and the 4096-character limit.'
        }
    }
    if (result.status === 'retry' || (result.status === 'failed' && config.retry === 'idempotent' && result.code != null)) {
        result.status = row.attempt < 2 ? 'retry' : 'failed'
    }
    db.transaction(() => {
        const finished = Date.now()
        db.prepare(`UPDATE archive_runs SET status=?,finished_at=?,retry_at=?,error=?,exit_code=?,payload=? WHERE id=?`)
            .run(result.status,finished,result.status === 'retry' ? finished + 1000 * 2 ** row.attempt : null,
                result.error ?? null,result.code ?? null,['succeeded','expired','cancelled'].includes(result.status) ? null : row.payload,row.id)
        db.prepare('UPDATE archive_attempts SET status=?,finished_at=?,error=?,exit_code=?,diagnostics=?,output=? WHERE run_id=? AND number=?')
            .run(result.status,finished,result.error ?? null,result.code ?? null,result.diagnostics ?? null,
                modern && result.status === 'succeeded' ? result.output?.trim() || null : null,row.id,row.attempt + 1)
    })()
}

export function queueRuleTest(ruleId) {
    const row = db.prepare('SELECT * FROM archive_rules WHERE id=? AND enabled=1').get(ruleId)
    if (!row) throw new Error('Enable the saved rule before explicitly running a command test.')
    const config = JSON.parse(row.config)
    const eventId = randomUUID()
    const runId = randomUUID()
    const now = Date.now()
    db.transaction(() => {
        db.prepare('INSERT INTO archive_events VALUES(?,?,?,?)').run(eventId, row.account_id, 'rule.test', now)
        const kind = config.event || config.events[0]
        if (config.format === 'receiver-v1') storeEventPayload(eventId, buildEventPayload(eventId,kind,{
            accountId:row.account_id,chatId:config.match.chatIds[0],senderId:config.match.senderIds[0],
            text:'Synthetic test message',sentAt:Math.trunc(now / 1000),direction:'inbound',
        },now))
        db.prepare(`INSERT INTO archive_runs(id,event_id,rule_id,version,status,created_at,payload) VALUES(?,?,?,?,'queued',?,?)`)
            .run(runId, eventId, ruleId, row.version, now, JSON.stringify({ kind, test: true, expiresAt: now + 300_000,
                data: Object.fromEntries((config.fields || []).map((key) => [key, key === 'text' ? 'Synthetic test message' : config.match[key] ?? null])) }))
        storeReceiverName(runId,config.name || 'Command receiver')
    })()
}
