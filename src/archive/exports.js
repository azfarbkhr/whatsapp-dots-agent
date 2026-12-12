import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { db, MEDIA_DIRECTORY, SERVICE_DIRECTORY } from '../storage/store.js'
import { resolveStoredMediaPath } from '../storage/paths.js'
import { archiveJoins, publicMessage, searchFilter } from './search.js'

export function exportPreview(filters) {
    const { where, params } = searchFilter(filters)
    return db.prepare(`SELECT count(*) AS messages, count(m.media_path) AS cached,
        COALESCE(sum(m.media_kind IS NOT NULL AND m.media_path IS NULL),0) AS missing
        ${archiveJoins} WHERE ${where.join(' AND ')}`).get(...params)
}

function freeze(jobId, filters) {
    const { where, params } = searchFilter(filters)
    db.prepare(`INSERT INTO archive_export_items(job_id,account_id,chat_jid,message_id,participant_jid)
        SELECT ?,m.account_id,m.chat_jid,m.message_id,m.participant_jid ${archiveJoins}
        WHERE ${where.join(' AND ')} ORDER BY m.account_id,m.message_timestamp,m.chat_jid,m.message_id,m.participant_jid`)
        .run(jobId, ...params)
}

export function queueExport(filters, { folder, media, backfill }) {
    const root = folder || join(homedir(), 'Downloads')
    if (!isAbsolute(root) || root.startsWith('\\\\') || resolve(root).toLowerCase().startsWith(resolve(SERVICE_DIRECTORY).toLowerCase() + sep)
        || resolve(root).toLowerCase() === resolve(SERVICE_DIRECTORY).toLowerCase()) throw new Error('Select a local folder outside the application directory.')
    if (!['none','cached','retrieve'].includes(media)) throw new Error('Select an attachment mode.')
    const pageBudget = Math.min(5,Math.max(0,Math.trunc(Number(backfill) || 0)))
    if (pageBudget && (!filters.accountId || !filters.chatId)) throw new Error('Older history requires one exact account and chat.')
    const id = randomUUID()
    const config = { filters, directory: join(root, 'WhatsApp-' + id), media, backfill: pageBudget,
        selectedAt: null, backfillStatus: pageBudget ? 'pending' : 'not requested', historyPages:0 }
    db.transaction(() => {
        db.prepare("INSERT INTO archive_exports(id,config,status,created_at) VALUES(?,?,'queued',?)")
            .run(id, JSON.stringify(config), Date.now())
        if (!pageBudget) {
            freeze(id, filters)
            config.selectedAt = new Date().toISOString()
            saveConfig(id, config)
        }
    })()
    return id
}

const saveConfig = (id, config) => db.prepare('UPDATE archive_exports SET config=? WHERE id=?').run(JSON.stringify(config), id)
const state = (id) => db.prepare('SELECT status FROM archive_exports WHERE id=?').get(id)?.status
let validatedJob
const checksum = (data) => createHash('sha256').update(data).digest('hex')
const atomic = async (file, value) => {
    await writeFile(file + '.part', value)
    await rename(file + '.part', file)
}

export function retryExportAttachments(id) {
    const old = db.prepare("SELECT config FROM archive_exports WHERE id=? AND status='partial'").get(id)
    if (!old) throw new Error('Partial export unavailable.')
    const previous = JSON.parse(old.config)
    const jobId = randomUUID()
    const config = { ...previous, directory:join(dirname(previous.directory),'WhatsApp-' + jobId),
        retryOf:id,selectedAt:new Date().toISOString(),backfill:0,backfillStatus:'not requested',historyPages:0 }
    db.transaction(() => {
        db.prepare("INSERT INTO archive_exports(id,config,status,created_at) VALUES(?,?,'queued',?)")
            .run(jobId,JSON.stringify(config),Date.now())
        const inserted = db.prepare(`INSERT INTO archive_export_items(job_id,account_id,chat_jid,message_id,participant_jid)
            SELECT ?,i.account_id,i.chat_jid,i.message_id,i.participant_jid
            FROM archive_export_items i JOIN archive_export_failures f ON f.item_id=i.id WHERE i.job_id=? ORDER BY i.id`).run(jobId,id)
        if (!inserted.changes) throw new Error('This export has no failed attachments eligible for retry.')
    })()
    return jobId
}

async function backfillAndFreeze(manager, id, config, signal) {
    if (config.backfillStatus === 'pending') {
        const { accountId, chatId, since } = config.filters
        const oldest = () => db.prepare(`SELECT min(message_timestamp) value FROM messages
            WHERE account_id=? AND chat_jid=? AND deleted_at IS NULL`).get(accountId,chatId).value
        for (let page=0;page<config.backfill && !signal.aborted && state(id)==='running';page++) {
            const before = oldest()
            if (since && before && before <= since) {
                config.backfillStatus = 'requested date reached'
                break
            }
            config.backfillStatus = 'request started; response unconfirmed'
            saveConfig(id,config)
            try {
                const request = await manager.requestOlderHistory(accountId,chatId,100)
                const deadline = Date.now()+30_000
                while (request.requestId && Date.now()<deadline && !signal.aborted && state(id)==='running') {
                    const current = db.prepare('SELECT sync_status,last_request_id FROM history_sync WHERE account_id=?').get(accountId)
                    if (current?.last_request_id === request.requestId && ['complete','paused'].includes(current.sync_status)) {
                        config.historyPages++
                        config.backfillStatus = 'page budget reached; history may be partial'
                        break
                    }
                    await delay(500,null,{signal})
                }
                if (config.backfillStatus === 'request started; response unconfirmed') break
                if (!oldest() || oldest() >= before) {
                    config.backfillStatus = 'no older messages returned'
                    break
                }
            } catch {
                break
            }
            saveConfig(id,config)
        }
    }
    if (state(id) !== 'running' || signal.aborted) return
    db.transaction(() => {
        freeze(id, config.filters)
        config.selectedAt = new Date().toISOString()
        saveConfig(id, config)
    })()
}

async function attach(manager, row, config, directory) {
    let path = row.media_path
    try {
        if (!path && config.media === 'retrieve') {
            path = await manager.downloadMessageMedia(row.account_id, row.chat_jid, row.message_id, null, row.participant_jid)
        }
        if (!path) return { attachmentError: 'Attachment is unavailable in the local cache.' }
        const source = resolveStoredMediaPath(path)
        if (!source.startsWith(resolve(MEDIA_DIRECTORY) + sep)) throw new Error('Invalid cache path.')
        const suffix = /^\.[a-z0-9]{1,8}$/i.test(extname(path)) ? extname(path) : '.bin'
        const filename = 'attachment-' + row.item + suffix
        const destination = join(directory, filename)
        await copyFile(source, destination + '.part')
        await rename(destination + '.part', destination)
        return { attachment: row.account_id + '/' + filename }
    } catch {
        return { attachmentError: 'Attachment could not be retrieved or copied.' }
    }
}

export async function processExport(manager, signal) {
    const job = db.prepare("SELECT * FROM archive_exports WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1").get()
    if (!job) return
    const config = JSON.parse(job.config)
    const manifest = JSON.parse(job.manifest || 'null') || { files: [], written: 0, skipped: 0,
        mediaFailures: 0, oldest: null, newest: null }
    db.prepare("UPDATE archive_exports SET status='running',error=NULL WHERE id=?").run(job.id)
    try {
        if (!config.selectedAt) await backfillAndFreeze(manager, job.id, config, signal)
        if (signal.aborted || state(job.id) !== 'running') return
        await mkdir(config.directory, { recursive: true })
        if (validatedJob !== job.id || job.status === 'queued') {
            for (const part of manifest.files) {
                const bytes = await readFile(join(config.directory,part.path))
                if (bytes.length !== part.bytes || (part.sha256 && checksum(bytes) !== part.sha256)) {
                    throw new Error('A completed export part is missing or changed.')
                }
            }
            validatedJob = job.id
        }
        const page = db.prepare(`SELECT i.id AS item, i.account_id AS selected_account, m.*, a.name AS account_name,
            c.name AS chat_name FROM archive_export_items i
            LEFT JOIN messages m ON m.account_id=i.account_id AND m.chat_jid=i.chat_jid
                AND m.message_id=i.message_id AND m.participant_jid=i.participant_jid AND m.deleted_at IS NULL
            LEFT JOIN accounts a ON a.id=i.account_id LEFT JOIN chats c ON c.account_id=i.account_id AND c.jid=i.chat_jid
            WHERE i.job_id=? AND i.id>? AND i.account_id=(
                SELECT account_id FROM archive_export_items WHERE job_id=? AND id>? ORDER BY id LIMIT 1
            ) ORDER BY i.id LIMIT 250`).all(job.id, job.cursor, job.id, job.cursor)
        if (!page.length) {
            await atomic(join(config.directory, 'manifest.json'), JSON.stringify({ ...manifest, filters: config.filters,
                selectedAt: config.selectedAt, backfill: config.backfillStatus, historyPages:config.historyPages,
                retryOf:config.retryOf }, null, 2))
            db.prepare('UPDATE archive_exports SET status=? WHERE id=? AND status=\'running\'')
                .run(manifest.mediaFailures || manifest.skipped || config.backfill ? 'partial' : 'completed', job.id)
            return
        }
        const volume = await statfs(config.directory)
        if (volume.bavail * volume.bsize < 16 * 1024 * 1024) throw new Error('Insufficient disk space.')
        const directory = join(config.directory, page[0].selected_account)
        await mkdir(directory, { recursive: true })
        const lines = []
        const exists = db.prepare('SELECT 1 FROM messages WHERE account_id=? AND chat_jid=? AND message_id=? AND participant_jid=? AND deleted_at IS NULL')
        for (const row of page) {
            if (signal.aborted || state(job.id) !== 'running') return
            if (!row.message_id || !exists.get(row.account_id, row.chat_jid, row.message_id, row.participant_jid)) {
                manifest.skipped++
                continue
            }
            const media = row.media_kind && config.media !== 'none' ? await attach(manager, row, config, directory) : {}
            if (media.attachmentError) manifest.mediaFailures++
            lines.push({ row, record: { ...publicMessage(row), ...media } })
        }
        if (signal.aborted || state(job.id) !== 'running') return
        const records = []
        const failed = []
        for (const { row, record } of lines) {
            if (!exists.get(row.account_id, row.chat_jid, row.message_id, row.participant_jid)) {
                manifest.skipped++
                continue
            }
            if (record.attachmentError) failed.push([row.item,record.attachmentError])
            records.push(JSON.stringify(record))
            if (row.message_timestamp) {
                manifest.oldest = Math.min(manifest.oldest ?? row.message_timestamp, row.message_timestamp)
                manifest.newest = Math.max(manifest.newest ?? row.message_timestamp, row.message_timestamp)
            }
        }
        if (records.length) {
            const filename = 'messages-' + String(manifest.files.length + 1).padStart(5, '0') + '.ndjson'
            const value = records.join('\n') + '\n'
            await atomic(join(directory, filename), value)
            manifest.files.push({ path:page[0].selected_account + '/' + filename,records:records.length,
                bytes:Buffer.byteLength(value),sha256:checksum(value) })
            manifest.written += records.length
        }
        db.transaction(() => {
            const recordFailure = db.prepare('INSERT INTO archive_export_failures VALUES(?,?)')
            for (const failure of failed) recordFailure.run(...failure)
            db.prepare('UPDATE archive_exports SET cursor=?,manifest=? WHERE id=?')
                .run(page.at(-1).item,JSON.stringify(manifest),job.id)
        })()
    } catch {
        db.prepare("UPDATE archive_exports SET status='failed',error=? WHERE id=? AND status='running'")
            .run('Could not write or verify the export. Check the folder, files, and free space before resuming.', job.id)
    }
}
