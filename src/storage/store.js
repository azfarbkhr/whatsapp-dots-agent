import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import Database from 'better-sqlite3-multiple-ciphers'
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { CONTROL_DIRECTORY, DATA_DIRECTORY, DATABASE_FILE, MEDIA_DIRECTORY } from './paths.js'
import { migrateArchive } from './archive-schema.js'
import { hasMessageText, messageTypeLabel, visibleMessageSql } from '../messages/message-utils.js'

import { BufferJSON } from '@whiskeysockets/baileys'


export { SERVICE_DIRECTORY, DATA_DIRECTORY, DATABASE_FILE, MEDIA_DIRECTORY } from './paths.js'
const ARCHIVE_KEY_FILE = join(CONTROL_DIRECTORY, 'archive-key.dpapi')
const DPAPI_REGISTRY_READ = String.raw`
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\Software\WhatsAppDotsAgent'
$name = 'DatabaseKey'
if (Test-Path $path) {
  $protected = (Get-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue).$name
  if ($protected) { [Console]::Out.Write($protected) }
}
`
const DPAPI_REGISTRY_WRITE = String.raw`
$ErrorActionPreference = 'Stop'
$path = 'HKCU:\Software\WhatsAppDotsAgent'
$name = 'DatabaseKey'
$protected = [Console]::In.ReadToEnd().Trim()
if (-not $protected) { throw 'Missing protected database key.' }
New-Item -Path $path -Force | Out-Null
Set-ItemProperty -Path $path -Name $name -Value $protected
[Console]::Out.Write('OK')
`
const RESTRICT_DIRECTORY_ACL = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:WHATSAPP_PRIVATE_DIRECTORY
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $path /inheritance:r /grant:r "*$($sid):(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /T /C | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Unable to restrict WhatsApp data directory permissions.' }
`


function runPowerShell(script, input = '') {
    return spawnSync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
    ], { encoding: 'utf8', input, windowsHide: true, timeout: 15_000 })
}


export async function secureDirectory(directory) {
    if (process.platform === 'win32') {
        const marker = join(directory, '.permissions-v1')
        try {
            await access(marker)
            return
        } catch { /* First run: protect existing files and descendants. */ }
        const result = spawnSync('powershell.exe', [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', RESTRICT_DIRECTORY_ACL,
        ], {
            encoding: 'utf8', windowsHide: true, timeout: 15_000,
            env: { ...process.env, WHATSAPP_PRIVATE_DIRECTORY: resolve(directory) },
        })
        if (result.error || result.status !== 0) throw new Error('Unable to protect the local WhatsApp data directory with Windows ACLs.')
        await writeFile(marker, 'Windows ACL restricted to current user, SYSTEM, and local administrators.\n', { encoding: 'utf8', mode: 0o600 })
        return
    }
    await chmod(directory, 0o700)
}


export async function secureFile(filePath) {
    if (process.platform === 'win32') {
        const script = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:WHATSAPP_PRIVATE_FILE
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
& icacls.exe $path /inheritance:r /grant:r "*$($sid):F" "*S-1-5-18:F" "*S-1-5-32-544:F" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Unable to restrict WhatsApp file permissions.' }
`
        const result = spawnSync('powershell.exe', [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
        ], {
            encoding: 'utf8', windowsHide: true, timeout: 15_000,
            env: { ...process.env, WHATSAPP_PRIVATE_FILE: filePath },
        })
        if (result.error || result.status !== 0) throw new Error('Unable to protect the local WhatsApp control file with Windows ACLs.')
        return
    }
    await chmod(filePath, 0o600)
}


async function getDatabaseKey() {
    if (process.platform !== 'win32') {
        throw new Error('This installation requires Windows key protection.')
    }

    try {
        const { Dpapi, isPlatformSupported } = await import('@primno/dpapi')
        if (!isPlatformSupported) throw new Error('Windows DPAPI is unavailable.')
        const entropy = Buffer.from('WhatsApp Dots Agent SQLite key v1', 'utf8')
        let protectedKey
        try {
            protectedKey = (await readFile(ARCHIVE_KEY_FILE, 'utf8')).trim()
            if (!protectedKey) throw new Error('The protected archive key file is empty.')
        } catch (error) {
            if (error.code !== 'ENOENT') throw error
            const read = runPowerShell(DPAPI_REGISTRY_READ)
            if (read.error || read.status !== 0) throw new Error('Unable to read the protected Windows key.')
            protectedKey = read.stdout.trim()
        }
        if (!protectedKey) {
            if (databaseExisted) throw new Error('Existing archive has no Windows database key.')
            const raw = randomBytes(32)
            protectedKey = Buffer.from(Dpapi.protectData(raw, entropy, 'CurrentUser')).toString('base64')
            const write = runPowerShell(DPAPI_REGISTRY_WRITE, protectedKey)
            if (write.error || write.status !== 0 || write.stdout.trim() !== 'OK') {
                throw new Error('Unable to store the protected Windows key.')
            }
            return raw.toString('hex')
        }
        const raw = Dpapi.unprotectData(Buffer.from(protectedKey, 'base64'), entropy, 'CurrentUser')
        if (raw.length !== 32) throw new Error('The protected Windows key has an invalid length.')
        return Buffer.from(raw).toString('hex')
    } catch (error) {
        throw new Error('Unable to load the WhatsApp database key from Windows DPAPI. No database was opened.', { cause: error })
    }
}


function json(value) {
    return JSON.stringify(value, BufferJSON.replacer, 0)
}


function parseJson(value) {
    return JSON.parse(value, BufferJSON.reviver)
}


const archiveMarker = join(CONTROL_DIRECTORY, 'archive-initialized')
if (existsSync(join(CONTROL_DIRECTORY, 'storage.json'))) {
    throw new Error('A legacy storage override exists in .control/storage.json. Set up the repo-local archive before removing that override.')
}
const databaseExisted = existsSync(DATABASE_FILE)
const archiveInitialized = existsSync(archiveMarker)
if (archiveInitialized && !databaseExisted) {
    throw new Error(`WhatsApp archive is missing at ${DATABASE_FILE}. Restore the archive before restarting.`)
}
await mkdir(DATA_DIRECTORY, { recursive: true, mode: 0o700 })
await mkdir(MEDIA_DIRECTORY, { recursive: true, mode: 0o700 })
await secureDirectory(DATA_DIRECTORY)
await mkdir(CONTROL_DIRECTORY, { recursive: true, mode: 0o700 })
await secureDirectory(CONTROL_DIRECTORY)
const databaseKey = await getDatabaseKey()
let database
try {
    database = new Database(DATABASE_FILE, { fileMustExist: databaseExisted })
    database.pragma("cipher = 'sqlcipher'")
    database.pragma('legacy = 4')
    database.pragma(`key = '${databaseKey}'`)
    if (!databaseExisted) database.pragma(`rekey = '${databaseKey}'`)
    database.prepare('SELECT count(*) FROM sqlite_master').get()
    if (archiveInitialized && !database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounts'").get()) {
        throw new Error('The expected accounts table is missing.')
    }
    database.pragma('foreign_keys = ON')
    database.pragma('journal_mode = DELETE')
    database.pragma('synchronous = FULL')
    database.pragma('busy_timeout = 5000')
} catch (error) {
    database?.close()
    throw new Error(`Unable to open the WhatsApp archive at ${DATABASE_FILE}. Restore the archive or check the Windows profile and key.`, { cause: error })
}
export const db = database

db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    phone TEXT,
    status TEXT NOT NULL DEFAULT 'disconnected',
    auth_version INTEGER NOT NULL DEFAULT 1,
    is_active INTEGER NOT NULL DEFAULT 1,
    pairing_pending INTEGER NOT NULL DEFAULT 0,
    last_connected_at TEXT,
    last_error TEXT,
    sync_status TEXT NOT NULL DEFAULT 'not_started',
    sync_type TEXT,
    sync_progress REAL,
    sync_updated_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_creds (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    auth_version INTEGER NOT NULL,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, auth_version)
);

CREATE TABLE IF NOT EXISTS auth_keys (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    auth_version INTEGER NOT NULL,
    key_type TEXT NOT NULL,
    key_id TEXT NOT NULL,
    data_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, auth_version, key_type, key_id)
);

CREATE TABLE IF NOT EXISTS contacts (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    jid TEXT NOT NULL,
    phone TEXT,
    name TEXT,
    name_priority INTEGER NOT NULL DEFAULT 1,
    notify TEXT,
    verified_name TEXT,
    is_known INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, jid)
);

CREATE TABLE IF NOT EXISTS contact_lid_aliases (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    lid_jid TEXT NOT NULL,
    phone_jid TEXT NOT NULL,
    PRIMARY KEY (account_id, lid_jid)
);
CREATE INDEX IF NOT EXISTS contact_lid_aliases_phone ON contact_lid_aliases(account_id, phone_jid);

CREATE TABLE IF NOT EXISTS chats (
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    jid TEXT NOT NULL,
    name TEXT,
    is_group INTEGER NOT NULL DEFAULT 0,
    unread_count INTEGER NOT NULL DEFAULT 0,
    last_message_at INTEGER,
    last_message_preview TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    group_metadata_json TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, jid)
);

CREATE TABLE IF NOT EXISTS group_participants (
    account_id TEXT NOT NULL,
    group_jid TEXT NOT NULL,
    participant_jid TEXT NOT NULL,
    participant_name TEXT,
    role TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, group_jid, participant_jid),
    FOREIGN KEY (account_id, group_jid) REFERENCES chats(account_id, jid) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS messages (
    account_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    message_id TEXT NOT NULL,
    participant_jid TEXT NOT NULL DEFAULT '',
    sender_jid TEXT,
    sender_name TEXT,
    from_me INTEGER NOT NULL DEFAULT 0,
    message_type TEXT,
    text TEXT,
    message_timestamp INTEGER,
    captured_at TEXT NOT NULL,
    event_type TEXT NOT NULL,
    delivery_status TEXT,
    deleted_at TEXT,
    raw_json TEXT NOT NULL,
    media_kind TEXT,
    media_mimetype TEXT,
    media_caption TEXT,
    media_status TEXT NOT NULL DEFAULT 'none',
    media_path TEXT,
    media_error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (account_id, chat_jid, message_id, participant_jid),
    FOREIGN KEY (account_id, chat_jid) REFERENCES chats(account_id, jid) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS message_reactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    message_id TEXT NOT NULL,
    participant_jid TEXT NOT NULL DEFAULT '',
    reaction_jid TEXT NOT NULL,
    reaction_text TEXT,
    reaction_timestamp INTEGER,
    updated_at TEXT NOT NULL,
    UNIQUE (account_id, chat_jid, message_id, participant_jid, reaction_jid)
);

CREATE TABLE IF NOT EXISTS message_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    message_id TEXT NOT NULL,
    participant_jid TEXT NOT NULL DEFAULT '',
    receipt_type TEXT NOT NULL,
    receipt_timestamp INTEGER,
    receipt_json TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE (account_id, chat_jid, message_id, participant_jid, receipt_type)
);

CREATE TABLE IF NOT EXISTS history_sync (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    sync_status TEXT NOT NULL DEFAULT 'not_started',
    sync_type TEXT,
    progress REAL,
    is_latest INTEGER,
    last_chunk_at TEXT,
    last_request_id TEXT,
    error TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    command TEXT NOT NULL,
    text TEXT,
    file_path TEXT,
    status TEXT NOT NULL,
    provider_message_id TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (account_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS activity_log (
    id TEXT PRIMARY KEY,
    account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    action TEXT NOT NULL,
    chat_jid TEXT,
    outcome TEXT NOT NULL,
    related_id TEXT,
    duration_ms INTEGER,
    details_json TEXT NOT NULL DEFAULT '{}',
    error_code TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_chat_time ON messages(account_id, chat_jid, message_timestamp DESC);
CREATE INDEX IF NOT EXISTS messages_search ON messages(account_id, text);
CREATE INDEX IF NOT EXISTS chats_latest ON chats(account_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS contacts_known ON contacts(account_id, is_known, name);
CREATE INDEX IF NOT EXISTS outbox_recent ON outbox(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS activity_recent ON activity_log(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS activity_account_recent ON activity_log(account_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS activity_filters ON activity_log(source, action, outcome, created_at DESC);
`)

const now = () => new Date().toISOString()
const serialize = json
const deserialize = parseJson

if (!db.prepare('PRAGMA table_info(accounts)').all().some(column => column.name === 'pairing_pending')) {
    db.exec('ALTER TABLE accounts ADD COLUMN pairing_pending INTEGER NOT NULL DEFAULT 0')
}
db.function('contact_phone_jid', { deterministic: true }, normalizedPhoneJid)
db.function('contact_lid_jid', { deterministic: true }, normalizedLidJid)
db.function('contact_label', { deterministic: true }, contactLabel)
db.function('message_type_label', { deterministic: true }, messageTypeLabel)
db.function('message_has_text', { deterministic: true }, value => Number(hasMessageText(value)))
if (!db.prepare('PRAGMA table_info(contacts)').all().some(column => column.name === 'name_priority')) {
    transaction(() => db.exec(`
        ALTER TABLE contacts ADD COLUMN name_priority INTEGER NOT NULL DEFAULT 1;
        UPDATE contacts AS c SET phone = SUBSTR(a.phone_jid, 1, INSTR(a.phone_jid, '@') - 1)
        FROM contact_lid_aliases a WHERE a.account_id = c.account_id AND a.lid_jid = contact_lid_jid(c.jid);
    `))
}
db.exec(`
CREATE TEMP VIEW contact_identities AS
SELECT c.*, COALESCE(a.phone_jid, contact_phone_jid(c.jid),
    CASE WHEN contact_lid_jid(c.jid) <> (c.phone || '@lid') THEN contact_phone_jid(c.phone) END,
    contact_lid_jid(c.jid)) AS canonical_jid
FROM contacts c LEFT JOIN contact_lid_aliases a
    ON a.account_id = c.account_id AND a.lid_jid = contact_lid_jid(c.jid)
WHERE contact_phone_jid(c.jid) IS NOT NULL OR contact_lid_jid(c.jid) IS NOT NULL;

CREATE TEMP VIEW resolved_contacts AS
SELECT account_id, jid, canonical_jid, phone, name, notify, verified_name, is_known
FROM (
    SELECT c.account_id, c.jid, c.canonical_jid,
        SUBSTR(contact_phone_jid(c.canonical_jid), 1, INSTR(c.canonical_jid, '@') - 1) AS phone,
        FIRST_VALUE(contact_label(c.name)) OVER (person ORDER BY contact_label(c.name) IS NULL,
            c.name_priority DESC, c.updated_at DESC, c.jid) AS name,
        FIRST_VALUE(contact_label(c.notify)) OVER (person ORDER BY contact_label(c.notify) IS NULL,
            c.updated_at DESC, c.jid) AS notify,
        FIRST_VALUE(contact_label(c.verified_name)) OVER (person ORDER BY contact_label(c.verified_name) IS NULL,
            c.updated_at DESC, c.jid) AS verified_name,
        MAX(c.is_known) OVER person AS is_known,
        ROW_NUMBER() OVER (person ORDER BY c.jid <> c.canonical_jid, c.jid) AS representative
    FROM contact_identities c
    WINDOW person AS (PARTITION BY c.account_id, c.canonical_jid)
) WHERE representative = 1;
`)
export const archiveFts = migrateArchive(db)
if (!archiveInitialized) await writeFile(archiveMarker, 'Repo-local WhatsApp archive initialized.\n', { mode: 0o600 })

export function transaction(work) {
    return db.transaction(work)()
}

export function createAccount({ id, name, pending = false }) {
    return transaction(() => {
        const createdAt = now()
        db.prepare(`INSERT INTO accounts (id, name, status, pairing_pending, created_at, updated_at)
            VALUES (?, ?, 'authenticating', ?, ?, ?)`).run(id, name, Number(pending), createdAt, createdAt)
        db.prepare('INSERT INTO history_sync (account_id) VALUES (?)').run(id)
        return getAccount(id)
    })
}

export function getAccount(id) {
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || null
}

export function listAccounts() {
    return db.prepare(`SELECT id, name, phone, status, auth_version, is_active,
        last_connected_at, last_error, sync_status, sync_type, sync_progress,
        sync_updated_at, created_at, updated_at FROM accounts WHERE is_active = 1 AND pairing_pending = 0
        ORDER BY created_at`).all()
}

export function listPendingPairings() {
    return db.prepare("SELECT id FROM accounts WHERE pairing_pending=1").all()
}

export function updateAccount(id, fields) {
    const allowed = new Set(['name', 'phone', 'status', 'auth_version', 'is_active', 'pairing_pending', 'last_connected_at', 'last_error', 'sync_updated_at'])
    const entries = Object.entries(fields).filter(([key]) => allowed.has(key))
    if (!entries.length) return getAccount(id)
    const columns = entries.map(([key]) => `${key} = ?`).join(', ')
    db.prepare(`UPDATE accounts SET ${columns}, updated_at = ? WHERE id = ?`)
        .run(...entries.map(([, value]) => value), now(), id)
    return getAccount(id)
}

export function saveCreds(accountId, version, creds) {
    const data = creds === null ? null : serialize(creds)
    if (data === null) {
        db.prepare('DELETE FROM auth_creds WHERE account_id = ? AND auth_version = ?').run(accountId, version)
        return
    }
    db.prepare(`INSERT INTO auth_creds (account_id, auth_version, data_json, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(account_id, auth_version)
        DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
        .run(accountId, version, data, now())
}

export function loadCreds(accountId, version) {
    const row = db.prepare('SELECT data_json FROM auth_creds WHERE account_id = ? AND auth_version = ?')
        .get(accountId, version)
    return row ? deserialize(row.data_json) : null
}

export function saveAuthKeys(accountId, version, keys) {
    const write = db.transaction(() => {
        const insert = db.prepare(`INSERT INTO auth_keys
            (account_id, auth_version, key_type, key_id, data_json, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(account_id, auth_version, key_type, key_id)
            DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
        const remove = db.prepare(`DELETE FROM auth_keys
            WHERE account_id = ? AND auth_version = ? AND key_type = ? AND key_id = ?`)
        for (const [type, entries] of Object.entries(keys)) {
            for (const [id, value] of Object.entries(entries)) {
                if (value === null) remove.run(accountId, version, type, id)
                else insert.run(accountId, version, type, id, serialize(value), now())
            }
        }
    })
    write()
}

export function loadAuthKeys(accountId, version, type, ids) {
    const select = db.prepare(`SELECT data_json FROM auth_keys
        WHERE account_id = ? AND auth_version = ? AND key_type = ? AND key_id = ?`)
    const result = {}
    for (const id of ids) {
        const row = select.get(accountId, version, type, id)
        if (row) result[id] = deserialize(row.data_json)
    }
    return result
}

export function clearAuthState(accountId, version) {
    const clear = db.transaction(() => {
        db.prepare('DELETE FROM auth_keys WHERE account_id = ? AND auth_version = ?').run(accountId, version)
    })
    clear()
}

export function deleteAccountAuthState(accountId) {
    const clear = db.transaction(() => {
        const creds = db.prepare('DELETE FROM auth_creds WHERE account_id = ?').run(accountId).changes
        const keys = db.prepare('DELETE FROM auth_keys WHERE account_id = ?').run(accountId).changes
        return creds + keys
    })
    return clear()
}

export function deleteAccountData(accountId) {
    const remove = db.transaction(() => {
        db.prepare(`UPDATE archive_exports SET status='cancelled',error='An account in this export was removed.'
            WHERE status IN ('queued','running','paused','failed')
            AND (json_extract(config,'$.filters.accountId')=? OR id IN
                (SELECT job_id FROM archive_export_items WHERE account_id=?))`).run(accountId, accountId)
        db.prepare('DELETE FROM message_receipts WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM message_reactions WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM group_participants WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM messages WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM chats WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM contacts WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM history_sync WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM outbox WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM auth_creds WHERE account_id = ?').run(accountId)
        db.prepare('DELETE FROM auth_keys WHERE account_id = ?').run(accountId)
        const accountDeleted = db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId).changes > 0
        return { accountDeleted }
    })
    return remove()
}

function normalizedPhoneJid(value) {
    const phone = /^\+?(\d{1,20})(?::\d+)?(?:@(?:s\.whatsapp\.net|c\.us|hosted))?$/.exec(value || '')?.[1]
    return phone ? `${phone}@s.whatsapp.net` : null
}

function normalizedLidJid(value) {
    const lid = /^(\d+)(?::\d+)?@(?:hosted\.)?lid$/.exec(value || '')?.[1]
    return lid ? `${lid}@lid` : null
}

export function contactLabel(value) {
    const label = typeof value === 'string' ? value.trim() : ''
    if (!/[^\p{P}\p{Z}\p{C}\s]/u.test(label)) return null
    const isAddress = label.includes('@') && (normalizedPhoneJid(label) || normalizedLidJid(label) || /^\d+(?:-\d+)?@g\.us$/.test(label))
    return isAddress ? null : label
}

export function saveContactAlias(accountId, jid, alternateJid, overwrite = false) {
    const firstLid = normalizedLidJid(jid)
    const lid = firstLid || normalizedLidJid(alternateJid)
    const phoneJid = normalizedPhoneJid(firstLid ? alternateJid : jid)
    if (!lid || !phoneJid) return
    transaction(() => {
        const saved = db.prepare(`INSERT INTO contact_lid_aliases (account_id, lid_jid, phone_jid)
            VALUES (?, ?, ?)
            ON CONFLICT(account_id, lid_jid) DO UPDATE SET phone_jid = excluded.phone_jid
            WHERE ? AND contact_lid_aliases.phone_jid <> excluded.phone_jid`)
            .run(accountId, lid, phoneJid, overwrite ? 1 : 0)
        if (saved.changes) {
            db.prepare('UPDATE contacts SET phone = ? WHERE account_id = ? AND jid = ?')
                .run(phoneJid.split('@', 1)[0], accountId, lid)
        }
    })
}

export function listUnmappedContactLids(accountId) {
    return db.prepare(`SELECT contact_lid_jid(jid) AS lid FROM chats WHERE account_id = ?
        UNION SELECT contact_lid_jid(jid) FROM contacts WHERE account_id = ?
        EXCEPT SELECT lid_jid FROM contact_lid_aliases WHERE account_id = ?`)
        .all(accountId, accountId, accountId).map(row => row.lid).filter(Boolean)
}

export function upsertContact(accountId, contact, { fromHistory = false } = {}) {
    const lid = normalizedLidJid(contact?.id)
    const jid = lid || normalizedPhoneJid(contact?.id)
    if (!jid) return
    const createdAt = now()
    const phoneJid = normalizedPhoneJid(contact.phoneNumber) || normalizedPhoneJid(jid)
    saveContactAlias(accountId, lid || contact.lid, phoneJid, !fromHistory)
    const mapped = lid && db.prepare('SELECT phone_jid FROM contact_lid_aliases WHERE account_id = ? AND lid_jid = ?')
        .get(accountId, lid)?.phone_jid
    const phone = (mapped || phoneJid)?.split('@', 1)[0] || null
    const name = contactLabel(contact.name === contact.username ? null : contact.name)
    const namePriority = fromHistory ? 1 : 2
    db.prepare(`INSERT INTO contacts
        (account_id, jid, phone, name, name_priority, notify, verified_name, is_known, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(account_id, jid) DO UPDATE SET
            phone = COALESCE(excluded.phone, contacts.phone),
            name = CASE WHEN excluded.name IS NOT NULL AND
                (contact_label(contacts.name) IS NULL OR excluded.name_priority >= contacts.name_priority)
                THEN excluded.name ELSE contacts.name END,
            name_priority = CASE WHEN excluded.name IS NOT NULL AND
                (contact_label(contacts.name) IS NULL OR excluded.name_priority >= contacts.name_priority)
                THEN excluded.name_priority ELSE contacts.name_priority END,
            notify = CASE WHEN ? THEN COALESCE(contact_label(contacts.notify), excluded.notify)
                ELSE COALESCE(excluded.notify, contacts.notify) END,
            verified_name = COALESCE(excluded.verified_name, contacts.verified_name),
            updated_at = CASE WHEN contact_label(contacts.name) IS NULL OR
                (excluded.name IS NOT NULL AND excluded.name_priority >= contacts.name_priority)
                THEN excluded.updated_at ELSE contacts.updated_at END`)
        .run(accountId, jid, phone, name, namePriority, contactLabel(contact.notify),
            contactLabel(contact.verifiedName), createdAt, createdAt, Number(fromHistory))
}

export function addServiceContact(accountId, { jid, phone, name, isKnown = true }) {
    const timestamp = now()
    transaction(() => {
        db.prepare(`INSERT INTO contacts
            (account_id, jid, phone, name, name_priority, is_known, created_at, updated_at)
            VALUES (?, ?, ?, ?, 3, ?, ?, ?)
            ON CONFLICT(account_id, jid) DO UPDATE SET phone = excluded.phone,
                name = excluded.name, name_priority = excluded.name_priority, updated_at = excluded.updated_at`)
            .run(accountId, jid, phone || null, name, isKnown ? 1 : 0, timestamp, timestamp)
        markContactKnown(accountId, jid, isKnown)
    })
}

export function listContacts(accountId, query = '', { limit = 500, offset = 0 } = {}) {
    const search = `%${query.replace(/[\\%_]/g, '\\$&')}%`
    return db.prepare(`SELECT account_id, jid, phone, name, notify, verified_name, is_known
        FROM resolved_contacts WHERE account_id = ? AND (? = '' OR name LIKE ? ESCAPE '\\'
            OR notify LIKE ? ESCAPE '\\' OR verified_name LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR jid LIKE ? ESCAPE '\\')
        ORDER BY is_known DESC, COALESCE(name, notify, verified_name, phone, jid), jid LIMIT ? OFFSET ?`)
        .all(accountId, query, search, search, search, search, search, limit, offset)
}

export function findContact(accountId, value) {
    const exact = getContact(accountId, value)
    if (exact) return [exact]
    return db.prepare(`SELECT * FROM resolved_contacts WHERE account_id = ? AND
        (phone = ? OR name = ? OR notify = ?)
        ORDER BY is_known DESC LIMIT 2`).all(accountId, value, value, value)
}

export function getContact(accountId, jid) {
    return db.prepare(`SELECT account_id, jid, phone, name, notify, verified_name, is_known
        FROM resolved_contacts WHERE account_id = @accountId AND canonical_jid = COALESCE(
            (SELECT phone_jid FROM contact_lid_aliases WHERE account_id = @accountId AND lid_jid = contact_lid_jid(@jid)),
            (SELECT canonical_jid FROM contact_identities WHERE account_id = @accountId AND jid = @jid),
            contact_lid_jid(@jid), contact_phone_jid(@jid))`).get({ accountId, jid }) || null
}

export function recoverInflightOutbox() {
    const result = db.prepare(`UPDATE outbox SET status = 'uncertain',
        error = 'The service stopped during a send. Delivery is unknown; inspect before retrying.',
        updated_at = ? WHERE status IN ('queued', 'sending')`).run(now())
    return result.changes
}

export function isKnownContact(accountId, ...jids) {
    const candidates = jids.filter(Boolean)
    if (!candidates.length) return false
    const placeholders = candidates.map(() => '?').join(', ')
    return Boolean(db.prepare(`SELECT 1 FROM contact_identities WHERE account_id = ? AND is_known = 1
        AND (jid IN (${placeholders}) OR canonical_jid IN (${placeholders})
            OR canonical_jid IN (SELECT phone_jid FROM contact_lid_aliases
                WHERE account_id = contact_identities.account_id AND lid_jid IN (${placeholders}))) LIMIT 1`)
        .get(accountId, ...candidates, ...candidates, ...candidates.map(normalizedLidJid)))
}

export function getChat(accountId, jid) {
    const row = db.prepare(`SELECT account_id, jid, name, is_group, unread_count,
        last_message_at, last_message_preview, archived, group_metadata_json
        FROM chats WHERE account_id = ? AND jid = ?`).get(accountId, jid)
    if (row?.group_metadata_json) row.group_metadata = deserialize(row.group_metadata_json)
    return row || null
}

export function markContactKnown(accountId, jid, isKnown) {
    db.prepare(`UPDATE contacts SET is_known = ? WHERE account_id = ?
        AND jid IN (SELECT jid FROM contact_identities WHERE account_id = ? AND canonical_jid =
            (SELECT canonical_jid FROM contact_identities WHERE account_id = ? AND jid = ?))`)
        .run(isKnown ? 1 : 0, accountId, accountId, accountId, jid)
}

export function listGroupParticipants(accountId, groupJid) {
    return db.prepare(`SELECT gp.participant_jid,
        COALESCE(NULLIF(gp.participant_name, ''),
            (SELECT COALESCE(NULLIF(ct.name, ''), NULLIF(ct.notify, ''), NULLIF(ct.verified_name, ''))
                FROM contacts ct WHERE ct.account_id = gp.account_id AND ct.jid = gp.participant_jid LIMIT 1),
            (SELECT COALESCE(NULLIF(ct.name, ''), NULLIF(ct.notify, ''), NULLIF(ct.verified_name, ''), NULLIF(m.sender_name, ''))
                FROM messages m LEFT JOIN contacts ct ON ct.account_id = m.account_id AND ct.jid = m.sender_jid
                WHERE m.account_id = gp.account_id AND m.chat_jid = gp.group_jid
                    AND (m.participant_jid = gp.participant_jid OR m.sender_jid = gp.participant_jid)
                    AND ${visibleMessageSql('m')}
                ORDER BY COALESCE(m.message_timestamp, 0) DESC, m.captured_at DESC LIMIT 1)
        ) AS display_name,
        gp.role, gp.updated_at,
        (SELECT MAX(COALESCE(m.message_timestamp, CAST(strftime('%s', m.captured_at) AS INTEGER)))
            FROM messages m WHERE m.account_id = gp.account_id AND m.chat_jid = gp.group_jid
                AND (m.participant_jid = gp.participant_jid OR m.sender_jid = gp.participant_jid)
                AND ${visibleMessageSql('m')}
        ) AS last_message_at
        FROM group_participants gp WHERE gp.account_id = ? AND gp.group_jid = ?
        ORDER BY display_name, gp.participant_jid`)
        .all(accountId, groupJid)
}

export function upsertChat(accountId, chat, { unreadDelta = false } = {}) {
    if (!chat?.id) return
    const name = chat.name || chat.subject || chat.notify || null
    const unreadCount = chat.unreadCount === null && unreadDelta ? 0 : chat.unreadCount
    db.prepare(`INSERT INTO chats
        (account_id, jid, name, is_group, unread_count, last_message_at, archived, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, jid) DO UPDATE SET
            name = COALESCE(excluded.name, chats.name),
            is_group = MAX(chats.is_group, excluded.is_group),
            unread_count = CASE
                WHEN ? IS NULL THEN chats.unread_count
                WHEN ? AND excluded.unread_count > 0 THEN MAX(chats.unread_count, 0) + excluded.unread_count
                ELSE excluded.unread_count END,
            last_message_at = COALESCE(MAX(chats.last_message_at, excluded.last_message_at),chats.last_message_at,excluded.last_message_at),
            archived = CASE WHEN ? IS NULL THEN chats.archived ELSE excluded.archived END,
            updated_at = excluded.updated_at`)
        .run(accountId, chat.id, name, chat.id.endsWith('@g.us') ? 1 : 0,
            Number(unreadCount || 0), Number(chat.conversationTimestamp || 0) || null,
            chat.archive ? 1 : 0, now(), unreadCount == null ? null : Number(unreadCount), Number(unreadDelta),
            chat.archive == null ? null : Number(chat.archive))
}

export function upsertGroup(accountId, group) {
    if (!group?.id) return
    upsertChat(accountId, { id: group.id, name: group.subject })
    const metadata = JSON.stringify({
        id: group.id, subject: group.subject || null, description: group.desc || null,
        owner: group.owner || null, creation: group.creation || null,
        addressingMode: group.addressingMode || null,
    })
    db.prepare(`UPDATE chats SET is_group = 1, name = COALESCE(?, name),
        group_metadata_json = ?, updated_at = ? WHERE account_id = ? AND jid = ?`)
        .run(group.subject || null, metadata, now(), accountId, group.id)
    const participant = db.prepare(`INSERT INTO group_participants
        (account_id, group_jid, participant_jid, participant_name, role, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, group_jid, participant_jid) DO UPDATE SET
            participant_name = COALESCE(excluded.participant_name, group_participants.participant_name),
            role = excluded.role, updated_at = excluded.updated_at`)
    for (const member of group.participants || []) {
        const jid = typeof member === 'string' ? member : member.id
        if (!jid) continue
        saveContactAlias(accountId, member.lid || jid, member.phoneNumber || jid)
        participant.run(accountId, group.id, jid,
            member.name || member.notify || null,
            member.admin || null, now())
    }
}

export function upsertMessage(accountId, normalized) {
    const { message, chatJid, messageId, participantJid = '', rawJson, text, media } = normalized
    if (!chatJid || !messageId) return false
    saveContactAlias(accountId, chatJid, message.key?.remoteJidAlt)
    const timestamp = Number(message.messageTimestamp || 0) || null
    const capturedAt = now()
    const isGroup = chatJid.endsWith('@g.us')
    const participant = message.key?.participant || (isGroup ? message.participant : null)
    saveContactAlias(accountId, participant, message.key?.participantAlt)
    const senderJid = message.key?.fromMe
        ? (message.key?.participant || message.key?.remoteJidAlt || null)
        : (participant || message.key?.participantAlt || message.key?.remoteJidAlt ||
            (isGroup ? null : chatJid))
    const sender = message.pushName || null
    const msgType = normalized.messageType || null
    const existing = db.prepare(`SELECT media_status, media_path, deleted_at FROM messages
        WHERE account_id = ? AND chat_jid = ? AND message_id = ? AND participant_jid = ?`)
        .get(accountId, chatJid, messageId, participantJid)
    if (existing?.deleted_at) return false
    const mediaStatus = media ? (existing?.media_status === 'downloaded'
        ? 'downloaded' : media.status || 'deferred') : 'none'
    db.prepare(`INSERT INTO messages
        (account_id, chat_jid, message_id, participant_jid, sender_jid, sender_name,
         from_me, message_type, text, message_timestamp, captured_at, event_type,
         raw_json, media_kind, media_mimetype, media_caption, media_status, media_path,
         media_error, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, chat_jid, message_id, participant_jid) DO UPDATE SET
            sender_jid = COALESCE(excluded.sender_jid, messages.sender_jid),
            sender_name = COALESCE(excluded.sender_name, messages.sender_name),
            from_me = excluded.from_me, message_type = COALESCE(excluded.message_type, messages.message_type),
            text = COALESCE(excluded.text, messages.text),
            message_timestamp = COALESCE(excluded.message_timestamp, messages.message_timestamp),
            event_type = excluded.event_type, raw_json = excluded.raw_json,
            media_kind = COALESCE(excluded.media_kind, messages.media_kind),
            media_mimetype = COALESCE(excluded.media_mimetype, messages.media_mimetype),
            media_caption = COALESCE(excluded.media_caption, messages.media_caption),
            media_status = CASE WHEN messages.media_status IN ('queued','downloading','downloaded','failed')
                THEN messages.media_status ELSE excluded.media_status END,
            media_path = COALESCE(messages.media_path, excluded.media_path),
            media_error = COALESCE(messages.media_error, excluded.media_error), updated_at = excluded.updated_at`)
        .run(accountId, chatJid, messageId, participantJid, senderJid, sender,
            message.key?.fromMe ? 1 : 0, msgType, text || null, timestamp,
            capturedAt, normalized.eventType || 'notify', rawJson,
            media?.kind || null, media?.mimetype || null, media?.caption || null,
            mediaStatus, existing?.media_path || media?.path || null, media?.error || null, capturedAt)
    db.prepare(`INSERT INTO chats
        (account_id, jid, is_group, last_message_at, last_message_preview, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, jid) DO UPDATE SET
            last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0)),
            last_message_preview = CASE WHEN excluded.last_message_at >= COALESCE(chats.last_message_at, 0)
                THEN COALESCE(excluded.last_message_preview, chats.last_message_preview) ELSE chats.last_message_preview END,
            updated_at = excluded.updated_at`)
        .run(accountId, chatJid, chatJid.endsWith('@g.us') ? 1 : 0, timestamp,
            text?.slice(0, 220) || (media ? `[${media.kind}]` : null), capturedAt)
    return !existing
}

export function updateMedia(accountId, chatJid, messageId, fields, participantJid = null) {
    db.prepare(`UPDATE messages SET media_status = ?, media_path = ?, media_error = ?, updated_at = ?
        WHERE account_id = ? AND chat_jid = ? AND message_id = ? AND (? IS NULL OR participant_jid=?)`)
        .run(fields.status, fields.path || null, fields.error || null, now(), accountId, chatJid, messageId, participantJid, participantJid)
}

export function updateMessageDelivery(accountId, chatJid, messageId, deliveryStatus) {
    db.prepare(`UPDATE messages SET delivery_status = ?, updated_at = ?
        WHERE account_id = ? AND chat_jid = ? AND message_id = ?`)
        .run(deliveryStatus, now(), accountId, chatJid, messageId)
}

export function recordReaction(accountId, chatJid, messageId, participantJid, reaction) {
    const timestamp = now()
    if (!reaction.text) {
        db.prepare(`DELETE FROM message_reactions WHERE account_id = ? AND chat_jid = ?
            AND message_id = ? AND participant_jid = ? AND reaction_jid = ?`)
            .run(accountId, chatJid, messageId, participantJid || '', reaction.senderJid || '')
        return
    }
    db.prepare(`INSERT INTO message_reactions
        (account_id, chat_jid, message_id, participant_jid, reaction_jid, reaction_text, reaction_timestamp, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, chat_jid, message_id, participant_jid, reaction_jid)
        DO UPDATE SET reaction_text = excluded.reaction_text,
            reaction_timestamp = excluded.reaction_timestamp, updated_at = excluded.updated_at`)
        .run(accountId, chatJid, messageId, participantJid || '', reaction.senderJid || '',
            reaction.text, Number(reaction.timestamp) || null, timestamp)
}

export function recordReceipt(accountId, item) {
    db.prepare(`INSERT INTO message_receipts
        (account_id, chat_jid, message_id, participant_jid, receipt_type, receipt_timestamp, receipt_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, chat_jid, message_id, participant_jid, receipt_type)
        DO UPDATE SET receipt_timestamp = excluded.receipt_timestamp,
            receipt_json = excluded.receipt_json, updated_at = excluded.updated_at`)
        .run(accountId, item.chatJid, item.messageId, item.participantJid || '',
            item.type, Number(item.timestamp) || null, item.rawJson || null, now())
}

export function deleteMessages(accountId, chatJid, messageId = null, participantJid = null) {
    const timestamp = now()
    const erase = "deleted_at = ?, text = NULL, raw_json = '{}', media_caption = NULL, media_kind = NULL, media_path = NULL, media_error = NULL, updated_at = ?"
    if (messageId) {
        db.prepare(`UPDATE messages SET ${erase}
            WHERE account_id = ? AND chat_jid = ? AND message_id = ? AND (? IS NULL OR participant_jid=?)`)
            .run(timestamp, timestamp, accountId, chatJid, messageId, participantJid, participantJid)
    } else {
        db.prepare(`UPDATE messages SET ${erase}
            WHERE account_id = ? AND chat_jid = ?`)
            .run(timestamp, timestamp, accountId, chatJid)
    }
}

export function getMessage(accountId, chatJid, messageId, participantJid = null) {
    const row = db.prepare(`SELECT * FROM messages WHERE account_id = ? AND chat_jid = ? AND message_id = ?
        AND (? IS NULL OR participant_jid = ?) ORDER BY participant_jid LIMIT 1`)
        .get(accountId, chatJid, messageId, participantJid, participantJid)
    if (row) row.raw = deserialize(row.raw_json)
    return row || null
}

export function findMessagesById(accountId, messageId) {
    const rows = db.prepare(`SELECT * FROM messages WHERE account_id = ? AND message_id = ?
        AND deleted_at IS NULL ORDER BY chat_jid LIMIT 2`).all(accountId, messageId)
    for (const row of rows) row.raw = deserialize(row.raw_json)
    return rows
}

export function getOldestMessage(accountId, chatJid) {
    const chatJids = conversationFor(accountId, chatJid)?.chat_jids || [chatJid]
    const placeholders = chatJids.map(() => '?').join(', ')
    const row = db.prepare(`SELECT message_id, message_timestamp, raw_json FROM messages
        WHERE account_id = ? AND chat_jid IN (${placeholders}) AND deleted_at IS NULL
        AND ${visibleMessageSql()}
        ORDER BY COALESCE(message_timestamp, 0), captured_at LIMIT 1`).get(accountId, ...chatJids)
    if (row) row.raw = deserialize(row.raw_json)
    return row || null
}

export function listConversations(accountId, query = '', { limit = 500 } = {}) {
    const search = `%${query.replace(/[\\%_]/g, '\\$&')}%`
    const rows = db.prepare(`WITH chat_identities AS (
        SELECT c.*,
            CASE WHEN c.is_group = 0 THEN COALESCE(
                a.phone_jid,
                contact_phone_jid(c.jid),
                CASE WHEN original.canonical_jid <> contact_lid_jid(c.jid) THEN original.canonical_jid END,
                (SELECT m.sender_jid FROM messages m
                    WHERE m.account_id = c.account_id AND m.chat_jid = c.jid AND m.from_me = 0
                        AND contact_lid_jid(c.jid) IS NOT NULL AND m.sender_jid LIKE '%@s.whatsapp.net'
                    ORDER BY m.message_timestamp DESC, m.captured_at DESC LIMIT 1),
                contact_lid_jid(c.jid),
                c.jid
            ) ELSE c.jid END AS canonical_jid
        FROM chats c
        LEFT JOIN contact_lid_aliases a ON a.account_id = c.account_id AND a.lid_jid = contact_lid_jid(c.jid)
        LEFT JOIN contact_identities original ON original.account_id = c.account_id AND original.jid = c.jid
        WHERE c.account_id = ?
    ), contact_rows AS (
        SELECT c.*,
            CASE WHEN c.is_group = 1 THEN json_extract(c.group_metadata_json, '$.subject') END AS group_subject,
            COALESCE(contact.name, contact.notify, contact.verified_name) AS contact_name,
            contact.jid AS contact_jid,
            latest.rowid AS latest_message_rowid,
            latest.message_timestamp AS latest_message_at,
            latest.captured_at AS latest_message_captured_at,
            CASE
                WHEN latest.rowid IS NULL THEN NULL
                WHEN latest.deleted_at IS NOT NULL THEN '[message deleted]'
                ELSE COALESCE(CASE WHEN message_has_text(latest.text) THEN SUBSTR(latest.text, 1, 220) END,
                    SUBSTR(NULLIF(latest.media_caption, ''), 1, 220),
                    '[' || latest.media_kind || ']', '[' || message_type_label(latest.message_type) || ']')
            END AS latest_message_preview
        FROM chat_identities c
        LEFT JOIN resolved_contacts contact ON c.is_group = 0 AND contact.account_id = c.account_id
            AND contact.canonical_jid = c.canonical_jid
        LEFT JOIN messages latest ON latest.rowid = (
            SELECT m.rowid FROM messages m WHERE m.account_id = c.account_id AND m.chat_jid = c.jid
            AND ${visibleMessageSql('m')}
            ORDER BY m.message_timestamp DESC, m.captured_at DESC, m.rowid DESC LIMIT 1
        )
    ), chat_base AS (
        SELECT c.*,
            (SELECT COUNT(*) FROM messages m WHERE m.account_id = c.account_id AND m.chat_jid = c.jid
                AND ${visibleMessageSql('m')}) AS message_count
        FROM contact_rows c
    ), ranked_chats AS (
        SELECT c.*,
            FIRST_VALUE(c.latest_message_at) OVER newest AS merged_last_message_at,
            FIRST_VALUE(c.latest_message_preview) OVER newest AS merged_preview,
            SUM(c.message_count) OVER (PARTITION BY c.canonical_jid) AS merged_message_count
        FROM chat_base c
        WINDOW newest AS (PARTITION BY c.canonical_jid
            ORDER BY c.latest_message_rowid IS NULL, c.latest_message_at DESC,
                c.latest_message_captured_at DESC, c.latest_message_rowid DESC, c.jid)
    )
    SELECT c.account_id, c.jid, c.name, c.is_group, c.unread_count, c.archived,
        c.group_subject, c.contact_name, c.contact_jid, c.canonical_jid,
        CASE WHEN c.is_group = 1
            THEN COALESCE(contact_label(c.group_subject), contact_label(c.name), 'Group conversation')
            ELSE COALESCE(c.contact_name,
                contact_label(c.name),
                CASE WHEN c.canonical_jid LIKE '%@s.whatsapp.net'
                    THEN '+' || SUBSTR(c.canonical_jid, 1, INSTR(c.canonical_jid, '@') - 1) END,
                'Unknown contact')
        END AS display_name,
        (SELECT json_group_array(c2.jid) FROM chat_base c2 WHERE c2.canonical_jid = c.canonical_jid) AS chat_jids_json,
        c.merged_message_count,
        (SELECT SUM(c2.unread_count) FROM chat_base c2 WHERE c2.canonical_jid = c.canonical_jid) AS merged_unread_count,
        c.merged_last_message_at, c.merged_preview
        FROM ranked_chats c WHERE (? <> '' OR c.is_group = 1 OR c.merged_message_count > 0)
            AND (? = '' OR c.name LIKE ? ESCAPE '\\'
            OR c.contact_name LIKE ? ESCAPE '\\' OR c.group_subject LIKE ? ESCAPE '\\'
            OR c.jid LIKE ? ESCAPE '\\' OR c.canonical_jid LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM messages m
                WHERE m.account_id = c.account_id AND m.chat_jid = c.jid AND ${visibleMessageSql('m')}
                    AND m.text LIKE ? ESCAPE '\\'))
        ORDER BY c.merged_last_message_at DESC, c.name, c.jid LIMIT ?`)
        .all(accountId, query, query, search, search, search, search, search, search, limit)
    const grouped = new Map()
    for (const row of rows) {
        const canonicalJid = row.canonical_jid || row.jid
        const group = grouped.get(canonicalJid) || []
        group.push(row)
        grouped.set(canonicalJid, group)
    }
    return [...grouped.entries()].map(([canonicalJid, candidates]) => {
        const row = candidates.find((candidate) => candidate.jid === canonicalJid) || candidates[0]
        const named = row.contact_name ? row : candidates.find((candidate) => candidate.contact_name) || row
        let chatJids = []
        try { chatJids = JSON.parse(row.chat_jids_json || '[]') } catch {}
        if (!Array.isArray(chatJids) || !chatJids.length) chatJids = [canonicalJid]
        return {
            ...row,
            contact_name: named.contact_name,
            contact_jid: named.contact_jid,
            display_name: named.display_name,
            jid: canonicalJid,
            canonical_jid: canonicalJid,
            chat_jids: chatJids,
            message_count: Number(row.merged_message_count || 0),
            unread_count: Number(row.merged_unread_count || 0),
            last_message_at: row.merged_last_message_at,
            last_message_preview: row.merged_preview,
        }
    })
}

function conversationFor(accountId, chatJid) {
    return listConversations(accountId).find((chat) =>
        chat.jid === chatJid || chat.chat_jids.includes(chatJid))
}

export function listMessages(accountId, chatJid, { query = '', before = null, limit = 100 } = {}) {
    const bounded = Math.min(Math.max(Number(limit) || 100, 1), 500)
    const search = `%${query.replace(/[\\%_]/g, '\\$&')}%`
    const conversation = conversationFor(accountId, chatJid)
    const chatJids = conversation?.chat_jids || [chatJid]
    const placeholders = chatJids.map(() => '?').join(', ')
    const messages = db.prepare(`SELECT account_id, chat_jid, message_id, participant_jid,
        sender_jid, sender_name, from_me, message_type, text, message_timestamp,
        captured_at, event_type, delivery_status, deleted_at, media_kind,
        media_mimetype, media_caption, media_status, media_path, media_error
        FROM messages WHERE account_id = ? AND chat_jid IN (${placeholders})
            AND ${visibleMessageSql()}
            AND (? = '' OR text LIKE ? ESCAPE '\\')
            AND (? IS NULL OR message_timestamp < ?)
        ORDER BY message_timestamp DESC, captured_at DESC, rowid DESC LIMIT ?`)
        .all(accountId, ...chatJids, query, search, before, before, bounded)
        .reverse()
    if (conversation && !conversation.is_group) {
        for (const message of messages) {
            if (!message.from_me) message.sender_display_name = conversation.display_name
        }
    }
    return messages
}

export function exportMessages(accountId, { chatJid = null, since = null, limit = 10_000 } = {}) {
    const bounded = Math.min(Math.max(Number(limit) || 10_000, 1), 50_000)
    const chatJids = chatJid ? chatJidsFor(accountId, chatJid) : []
    const chatFilter = chatJids.length ? `chat_jid IN (${chatJids.map(() => '?').join(', ')})` : '? IS NULL'
    return db.prepare(`SELECT chat_jid, message_id, participant_jid, sender_jid,
        sender_name, from_me, message_type, text, message_timestamp, captured_at,
        event_type, delivery_status, deleted_at, media_kind, media_mimetype,
        media_caption, media_status, media_path, media_error
        FROM messages WHERE account_id = ? AND deleted_at IS NULL AND ${chatFilter}
            AND ${visibleMessageSql()}
            AND (? IS NULL OR message_timestamp >= ?)
        ORDER BY COALESCE(message_timestamp, 0), captured_at LIMIT ?`)
        .all(accountId, ...(chatJids.length ? chatJids : [null]), since, since, bounded)
}

export function setSyncState(accountId, state) {
    const timestamp = now()
    db.prepare(`INSERT INTO history_sync
        (account_id, sync_status, sync_type, progress, is_latest, last_chunk_at, last_request_id, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id) DO UPDATE SET sync_status = excluded.sync_status,
            sync_type = COALESCE(excluded.sync_type, history_sync.sync_type),
            progress = COALESCE(excluded.progress, history_sync.progress),
            is_latest = COALESCE(excluded.is_latest, history_sync.is_latest),
            last_chunk_at = COALESCE(excluded.last_chunk_at, history_sync.last_chunk_at),
            last_request_id = COALESCE(excluded.last_request_id, history_sync.last_request_id),
            error = excluded.error`)
        .run(accountId, state.status || 'syncing', state.type || null,
            state.progress ?? null, state.isLatest === undefined ? null : (state.isLatest ? 1 : 0),
            state.chunk ? timestamp : null, state.requestId || null, state.error || null)
    db.prepare(`UPDATE accounts SET sync_status = ?, sync_type = COALESCE(?, sync_type),
        sync_progress = COALESCE(?, sync_progress), sync_updated_at = ?, updated_at = ? WHERE id = ?`)
        .run(state.status || 'syncing', state.type || null, state.progress ?? null, timestamp, timestamp, accountId)
}

export function addOutboxItem(item) {
    const timestamp = now()
    db.prepare(`INSERT INTO outbox
        (id, account_id, idempotency_key, chat_jid, command, text, file_path, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(item.id, item.accountId, item.idempotencyKey, item.chatJid,
            item.command, item.text || null, item.filePath || null, timestamp, timestamp)
    return getOutboxItem(item.accountId, item.id)
}

export function updateOutboxItem(accountId, id, fields) {
    const existing = getOutboxItem(accountId, id)
    if (!existing) return null
    db.prepare(`UPDATE outbox SET status = ?, provider_message_id = ?, error = ?, updated_at = ?
        WHERE account_id = ? AND id = ?`)
        .run(fields.status ?? existing.status,
            fields.providerMessageId === undefined ? existing.provider_message_id : fields.providerMessageId,
            fields.error === undefined ? existing.error : fields.error,
            now(), accountId, id)
    return getOutboxItem(accountId, id)
}

export function getOutboxItem(accountId, id) {
    return db.prepare(`SELECT id, account_id, idempotency_key, chat_jid, command,
        text, file_path, status, provider_message_id, error, created_at, updated_at
        FROM outbox WHERE account_id = ? AND id = ?`).get(accountId, id) || null
}

export function getOutboxByIdempotencyKey(accountId, idempotencyKey) {
    return db.prepare(`SELECT id, account_id, idempotency_key, chat_jid, command,
        text, file_path, status, provider_message_id, error, created_at, updated_at
        FROM outbox WHERE account_id = ? AND idempotency_key = ?`)
        .get(accountId, idempotencyKey) || null
}

export function listOutbox(accountId, limit = 100, offset = 0) {
    return db.prepare(`SELECT id, account_id, idempotency_key, chat_jid, command,
        text, status, provider_message_id, error, created_at, updated_at
        FROM outbox WHERE account_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
        .all(accountId, Math.min(Math.max(Number(limit) || 100, 1), 100),
            Math.min(Math.max(Number(offset) || 0, 0), 100_000))
}

export function addActivityEvent(event) {
    const id = event.id || randomUUID()
    const accountId = event.accountId && getAccount(event.accountId) ? event.accountId : null
    const createdAt = now()
    const details = event.details && typeof event.details === 'object' ? event.details : {}
    const allowedDetails = {}
    const detailKeys = event.action === 'account.disconnect'
        ? ['status', 'statusCode', 'reason']
        : ['count', 'messageId', 'requestId', 'providerMessageId', 'serviceStarted', 'mediaKind', 'progress']
    for (const key of detailKeys) {
        const value = details[key]
        if ((typeof value === 'string' && value.length <= 200) || typeof value === 'boolean'
            || (typeof value === 'number' && Number.isFinite(value))) {
            allowedDetails[key] = value
        }
    }
    db.prepare(`INSERT OR IGNORE INTO activity_log
        (id, account_id, source, action, chat_jid, outcome, related_id, duration_ms, details_json, error_code, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, accountId, event.source, event.action,
            typeof event.chatJid === 'string' ? event.chatJid.slice(0, 160) : null,
            event.outcome, typeof event.relatedId === 'string' ? event.relatedId.slice(0, 200) : null,
            Number.isFinite(event.durationMs) ? Math.max(0, Math.min(Math.round(event.durationMs), 86_400_000)) : null,
            JSON.stringify(allowedDetails), typeof event.errorCode === 'string' ? event.errorCode.slice(0, 64) : null,
            createdAt)
    if (event.action === 'history' && accountId && event.relatedId) {
        const sync = db.prepare(`SELECT sync_status, sync_progress, last_request_id FROM history_sync
            WHERE account_id = ?`).get(accountId)
        if (sync?.last_request_id === event.relatedId && ['complete', 'paused'].includes(sync.sync_status)) {
            const outcome = sync.sync_status === 'complete' ? 'completed' : 'partial'
            if (Number.isFinite(sync.sync_progress)) allowedDetails.progress = sync.sync_progress
            db.prepare(`UPDATE activity_log SET outcome = ?, details_json = ? WHERE id = ?`)
                .run(outcome, JSON.stringify(allowedDetails), id)
        }
    }
}

export function updateActivityByRequestId(accountId, requestId, outcome, details = {}) {
    if (!requestId) return 0
    const row = db.prepare(`SELECT details_json FROM activity_log
        WHERE account_id = ? AND action = 'history' AND related_id = ?
        ORDER BY created_at DESC LIMIT 1`).get(accountId, String(requestId))
    if (!row) return 0
    const allowed = parseJson(row.details_json) || {}
    if (Number.isFinite(details.progress)) allowed.progress = Math.max(0, Math.min(details.progress, 100))
    db.prepare(`UPDATE activity_log SET outcome = ?, details_json = ?
        WHERE account_id = ? AND action = 'history' AND related_id = ?`)
        .run(outcome, JSON.stringify(allowed), accountId, String(requestId))
    return 1
}

export function listActivity({ accountId = null, source = null, action = null, outcome = null,
    since = null, until = null, limit = 50, offset = 0 } = {}) {
    const clauses = []
    const params = []
    if (accountId) { clauses.push('account_id = ?'); params.push(accountId) }
    if (source) { clauses.push('source = ?'); params.push(source) }
    if (action) { clauses.push('action = ?'); params.push(action) }
    if (outcome) { clauses.push('outcome = ?'); params.push(outcome) }
    if (since) { clauses.push('created_at >= ?'); params.push(since) }
    if (until) { clauses.push('created_at < ?'); params.push(until) }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const boundedLimit = Math.min(Math.max(Number(limit) || 50, 1), 100)
    const boundedOffset = Math.min(Math.max(Number(offset) || 0, 0), 100_000)
    const rows = db.prepare(`SELECT id, account_id, source, action, chat_jid, outcome, related_id,
        duration_ms, details_json, error_code, created_at FROM activity_log ${where}
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, boundedLimit, boundedOffset)
    const total = db.prepare(`SELECT COUNT(*) AS count FROM activity_log ${where}`).get(...params).count
    return { items: rows.map((row) => ({ ...row, details: parseJson(row.details_json) || {} })), total }
}

export function closeStore() {
    db.close()
}
