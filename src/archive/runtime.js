import { db } from '../storage/store.js'
import { captureConnection, captureIncoming, captureProviderEvent, captureSent, cleanReceiverFiles, processRun,
    recoverPendingEventMedia, settleIncomingMedia } from './automation.js'
import { processExport } from './exports.js'
import { indexArchiveBatch } from './search.js'
import { proposalLifetime } from './access.js'

export function startArchive(manager) {
    recoverPendingEventMedia()
    db.prepare("UPDATE archive_runs SET status='uncertain',error='Service stopped after launch.' WHERE status='running'").run()
    db.prepare("UPDATE archive_attempts SET status='uncertain',error='Service stopped after launch.',finished_at=? WHERE status='running'").run(Date.now())
    db.prepare(`UPDATE archive_proposals SET status=COALESCE(
        (SELECT status FROM outbox o WHERE o.account_id=archive_proposals.account_id AND o.idempotency_key='proposal:'||archive_proposals.id),
        'uncertain'), provider_id=(SELECT provider_message_id FROM outbox o
        WHERE o.account_id=archive_proposals.account_id AND o.idempotency_key='proposal:'||archive_proposals.id)
        WHERE status='dispatching'`).run()
    const controller = new AbortController()
    let running, exporting
    let lastCleanup = 0
    const timer = setInterval(() => {
        if (!running) running = processRun(controller.signal).catch(() => console.error('Automation worker failed.'))
            .finally(() => { running = null })
        if (!exporting) exporting = processExport(manager, controller.signal).catch(() => console.error('Export worker failed.'))
            .finally(() => { exporting = null })
        try {
            indexArchiveBatch()
            if (Date.now() - lastCleanup > 60_000) {
                const firstCleanup = !lastCleanup
                lastCleanup = Date.now()
                if (firstCleanup) cleanReceiverFiles(lastCleanup).catch(() => console.error('Could not clean temporary receiver files.'))
                db.prepare("UPDATE archive_proposals SET status='expired',content='' WHERE status='pending' AND created_at<?")
                    .run(lastCleanup - proposalLifetime)
                db.prepare("UPDATE archive_proposals SET content='' WHERE status NOT IN ('pending','dispatching') AND created_at<? AND content<>''")
                    .run(lastCleanup - 7 * proposalLifetime)
                db.prepare("UPDATE archive_runs SET payload=NULL WHERE created_at<? AND payload IS NOT NULL AND status<>'running'")
                    .run(lastCleanup - 7 * proposalLifetime)
                db.prepare("UPDATE archive_runs SET status='expired',finished_at=? WHERE payload IS NULL AND status IN ('queued','retry')")
                    .run(lastCleanup)
                db.prepare('UPDATE archive_attempts SET diagnostics=NULL,output=NULL WHERE (diagnostics IS NOT NULL OR output IS NOT NULL) AND finished_at<?')
                    .run(lastCleanup-proposalLifetime)
            }
        } catch { console.error('Archive maintenance failed.') }
    }, 200)
    timer.unref()
    return { captureIncoming, captureSent, captureConnection, captureProviderEvent, settleIncomingMedia, async stop() {
        clearInterval(timer)
        controller.abort()
        await Promise.allSettled([running, exporting])
    } }
}
