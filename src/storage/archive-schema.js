export function migrateArchive(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS archive_migrations (name TEXT PRIMARY KEY)`)
    const migrated = db.prepare('SELECT 1 FROM archive_migrations WHERE name = ?')
    const mark = db.prepare('INSERT INTO archive_migrations VALUES (?)')
    if (!migrated.get('archive-v1')) db.transaction(() => {
        db.exec(`
        CREATE TABLE archive_events (
            id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            kind TEXT NOT NULL, created_at INTEGER NOT NULL
        );
        CREATE TABLE archive_rules (
            id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            version INTEGER NOT NULL, enabled INTEGER NOT NULL, config TEXT NOT NULL
        );
        CREATE TABLE archive_runs (
            id TEXT PRIMARY KEY, event_id TEXT NOT NULL REFERENCES archive_events(id) ON DELETE CASCADE,
            rule_id TEXT NOT NULL REFERENCES archive_rules(id) ON DELETE CASCADE,
            version INTEGER NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
            started_at INTEGER, finished_at INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
            retry_at INTEGER, payload TEXT, error TEXT, exit_code INTEGER,
            UNIQUE(event_id, rule_id)
        );
        CREATE INDEX archive_runs_queue ON archive_runs(status, created_at);
        CREATE TABLE archive_grants (
            id TEXT PRIMARY KEY, label TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            chat_jid TEXT, actions TEXT NOT NULL
        );
        CREATE TABLE archive_proposals (
            id TEXT PRIMARY KEY, actor TEXT NOT NULL, request_key TEXT NOT NULL,
            grant_id TEXT REFERENCES archive_grants(id) ON DELETE CASCADE,
            run_id TEXT REFERENCES archive_runs(id) ON DELETE CASCADE,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            chat_jid TEXT NOT NULL, message_ref TEXT, kind TEXT NOT NULL, content TEXT NOT NULL,
            status TEXT NOT NULL, created_at INTEGER NOT NULL, provider_id TEXT,
            UNIQUE(actor, request_key)
        );
        CREATE TABLE archive_exports (
            id TEXT PRIMARY KEY, config TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
            cursor INTEGER NOT NULL DEFAULT 0, error TEXT, manifest TEXT
        );
        CREATE TABLE archive_export_items (
            id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES archive_exports(id) ON DELETE CASCADE,
            account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
            chat_jid TEXT NOT NULL, message_id TEXT NOT NULL, participant_jid TEXT NOT NULL
        );
        CREATE INDEX archive_export_cursor ON archive_export_items(job_id, id);
        CREATE INDEX archive_message_time ON messages(message_timestamp, account_id, chat_jid, message_id, participant_jid);
        `)
        mark.run('archive-v1')
    })()
    if (!migrated.get('archive-attempts-v1')) db.transaction(() => {
        db.exec(`CREATE TABLE archive_attempts (
            run_id TEXT NOT NULL REFERENCES archive_runs(id) ON DELETE CASCADE,
            number INTEGER NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
            status TEXT NOT NULL, error TEXT, exit_code INTEGER, PRIMARY KEY(run_id, number)
        );`)
        mark.run('archive-attempts-v1')
    })()
    if (!migrated.get('archive-order-v1')) db.transaction(() => {
        db.exec(`CREATE INDEX archive_sort ON messages(COALESCE(message_timestamp,0),account_id,chat_jid,message_id,participant_jid);
            CREATE INDEX archive_chat_order ON messages(account_id,chat_jid,COALESCE(message_timestamp,0),message_id,participant_jid);`)
        mark.run('archive-order-v1')
    })()
    if (!migrated.get('archive-media-retry-v1')) db.transaction(() => {
        db.exec(`CREATE TABLE archive_export_failures (
            item_id INTEGER PRIMARY KEY REFERENCES archive_export_items(id) ON DELETE CASCADE,
            reason TEXT NOT NULL
        );`)
        mark.run('archive-media-retry-v1')
    })()
    if (!migrated.get('archive-attempt-diagnostics-v1')) db.transaction(() => {
        db.exec('ALTER TABLE archive_attempts ADD COLUMN diagnostics TEXT')
        mark.run('archive-attempt-diagnostics-v1')
    })()
    if (!migrated.get('archive-attempt-output-v1')) db.transaction(() => {
        db.exec('ALTER TABLE archive_attempts ADD COLUMN output TEXT')
        mark.run('archive-attempt-output-v1')
    })()
    try {
        db.exec('CREATE VIRTUAL TABLE temp.archive_fts_probe USING fts5(text); DROP TABLE temp.archive_fts_probe')
    } catch {
        return false
    }
    if (!migrated.get('archive-fts-v1')) db.transaction(() => {
        db.exec(`
        CREATE VIRTUAL TABLE archive_fts USING fts5(text, caption, tokenize='unicode61');
        CREATE TRIGGER archive_fts_insert AFTER INSERT ON messages WHEN new.deleted_at IS NULL BEGIN
            INSERT OR REPLACE INTO archive_fts(rowid, text, caption) VALUES(new.rowid, new.text, new.media_caption);
        END;
        CREATE TRIGGER archive_fts_update AFTER UPDATE OF text, media_caption, deleted_at ON messages
        WHEN old.text IS NOT new.text OR old.media_caption IS NOT new.media_caption OR old.deleted_at IS NOT new.deleted_at BEGIN
            DELETE FROM archive_fts WHERE rowid = old.rowid;
            INSERT INTO archive_fts(rowid, text, caption)
                SELECT new.rowid, new.text, new.media_caption WHERE new.deleted_at IS NULL;
        END;
        CREATE TRIGGER archive_fts_delete AFTER DELETE ON messages BEGIN
            DELETE FROM archive_fts WHERE rowid = old.rowid;
        END;
        CREATE TABLE archive_index_progress (cursor INTEGER NOT NULL, done INTEGER NOT NULL);
        INSERT INTO archive_index_progress VALUES (0, 0);
        `)
        mark.run('archive-fts-v1')
    })()
    return true
}
