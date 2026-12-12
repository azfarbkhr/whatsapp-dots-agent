import { html } from 'hono/html'
import { db } from '../storage/store.js'
import { decideProposal } from './access.js'
import { matchRule, queueRuleTest, saveRule, validateRule } from './automation.js'
import { exportPreview, queueExport, retryExportAttachments } from './exports.js'
import { messageContext, searchArchive } from './search.js'

const keys = ['accountId','chatId','query','senderId','direction','media','since','until','literal']
const filtersFrom = (value) => Object.fromEntries(keys.filter((key) => value[key]).map((key) => {
    if (['since','until'].includes(key)) {
        const seconds = /^\d+$/.test(value[key]) ? Number(value[key]) : Date.parse(value[key] + 'T' +
            (key === 'since' ? '00:00:00' : '23:59:59')) / 1000
        if (!Number.isFinite(seconds)) throw new Error('Invalid archive date.')
        return [key, seconds]
    }
    return [key, value[key]]
}))
const humanTime = (value) => value ? new Date(value * 1000).toLocaleString() : ''
const tags = (rows, columns) => html`<div style="overflow-x:auto"><table style="width:100%;text-align:left;overflow-wrap:anywhere"><thead><tr>
    <th scope="col">ID</th>${columns.map((name) => html`<th scope="col">${name}</th>`)}</tr></thead>
    <tbody>${rows.map((row) => html`<tr>${row.map((cell) => html`<td style="padding:6px;vertical-align:top">${cell}</td>`)}</tr>`)}</tbody></table></div>`
const options = (accounts, selected) => accounts.map((account) => html`<option value="${account.id}"
    ${selected === account.id ? 'selected' : ''}>${account.name}</option>`)
const baseRule = { event: 'message.received', match: { accountId: '', chatId: '', senderId: '', prefix: '/ask ' },
    command: { executable: 'C:\\Tools\\assistant.exe', args: [], timeoutSeconds: 90 },
    fields: ['messageRef','text','sentAt'], instructions: 'Draft a short reply.', result: 'draft_reply', retry: 'manual' }

export function registerArchiveRoutes(app, manager, { config, layout, csrfField, authorizeUiMutation, uiForm, requireToken }) {
    const page = (c, title, content) => c.html(layout(title, html`<main class="wrap">
        <nav class="workspace-nav"><a href="/">Accounts</a><a href="/archive">Archive</a>
        <a href="/automation">Automations</a><a href="/integrations">Draft approvals</a></nav>
        <h1>${title}</h1>${content}</main>`))
    const action = (path, label, id) => html`<form method="post" action="${path}" style="display:inline-block;margin:3px">
        ${csrfField(config)}<input type="hidden" name="id" value="${id}"><button>${label}</button></form>`
    app.use('/ui/archive/*', async (c, next) => await authorizeUiMutation(c, config) ? next() : c.text('Forbidden', 403))

    app.get('/archive', (c) => {
        const query = c.req.query()
        const filters = filtersFrom(query)
        const result = searchArchive({ ...filters, cursor: query.cursor })
        const matchingChats = filters.query ? searchChats({ ...filters,limit:25 }).chats : []
        const preview = exportPreview(filters)
        const jobs = db.prepare('SELECT * FROM archive_exports ORDER BY created_at DESC LIMIT 30').all()
        const sync = db.prepare(`SELECT a.id,a.name,a.last_connected_at,a.last_error,h.sync_status,h.last_chunk_at,
            h.last_request_id, MIN(m.message_timestamp) AS oldest, MAX(m.message_timestamp) AS newest,
            MAX(CASE WHEN m.from_me=0 AND m.event_type='notify' THEN m.captured_at END) AS last_received
            FROM accounts a LEFT JOIN history_sync h ON h.account_id=a.id LEFT JOIN messages m ON m.account_id=a.id
            WHERE a.is_active=1 GROUP BY a.id`).all()
        return page(c, 'Archive', html`
            <form class="filters" method="get">
                <label>Account<select name="accountId"><option value="">All accounts</option>${options(manager.listAccounts(), query.accountId)}</select></label>
                ${[['query','Search','search'],['chatId','Chat ID','text'],['senderId','Sender ID','text'],
                    ['since','From','date'],['until','Through','date'],['media','Media kind','text']].map(([name,label,type]) => html`
                    <label>${label}<input type="${type}" name="${name}" value="${query[name] || ''}"></label>`)}
                <label>Direction<select name="direction">${[['','Any'],['in','Incoming'],['out','Outgoing']].map(([value,label]) =>
                    html`<option value="${value}" ${query.direction === value ? 'selected' : ''}>${label}</option>`)}</select></label>
                <label><input type="checkbox" name="literal" value="1" ${query.literal ? 'checked' : ''}> Exact substring</label>
                <button>Search</button>
            </form>
            <section class="panel" style="overflow:auto">
                <h2>Messages</h2>
                ${result.messages.length ? '' : html`<p>No messages match the current filters.</p>`}
                ${tags(result.messages.map((m,i) => [i+1,m.accountName,html`<a href="/archive/context?ref=${m.ref}">${m.chatName}</a>`,
                    m.senderName || m.senderId,humanTime(m.sentAt),(m.text || m.caption || m.type || '').slice(0,240)]),
                    ['Account','Chat','Sender','Time','Message'])}
                ${result.nextCursor ? html`<a href="/archive?${new URLSearchParams({ ...query,cursor:result.nextCursor }).toString()}">Next page</a>` : ''}
            </section>
            ${matchingChats.length ? html`<section class="panel"><h2>Matching conversation names and numbers</h2>
                ${tags(matchingChats.map((chat,i) => [i+1,chat.accountName,
                    html`<a href="/accounts/${encodeURIComponent(chat.accountId)}?chat=${encodeURIComponent(chat.jid)}">${chat.name}</a>`,chat.jid]),
                ['Account','Conversation','Chat ID'])}</section>`:''}
            <section class="panel"><h2>Bulk export</h2>
                <p>${preview.messages} stored messages · ${preview.cached} cached attachments · ${preview.missing} missing attachments. Export files are plaintext.</p>
                <form class="filters" method="post" action="/ui/archive/export">${csrfField(config)}
                    ${Object.entries(filters).map(([name,value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
                    <label>Local folder<input name="folder" placeholder="Downloads"></label>
                    <label>Attachments<select name="mediaMode"><option value="none">Skip</option><option value="cached">Cached only</option>
                    <option value="retrieve">Retrieve missing through WhatsApp</option></select></label>
                    ${filters.accountId && filters.chatId ? html`<label>Older history pages<select name="backfill">
                        <option value="0">Stored messages only</option><option value="1">Request up to 1 page</option>
                        <option value="3">Request up to 3 pages</option><option value="5">Request up to 5 pages</option></select></label>`:''}
                    <button>Start export</button>
                </form>
                ${tags(jobs.map((job) => {
                    const manifest = JSON.parse(job.manifest || '{}')
                    return [job.id,job.status,manifest.written ?? 0,job.error || '',JSON.parse(job.config).directory,
                        ['running','queued'].includes(job.status) ? action('/ui/archive/export-pause','Pause',job.id)
                            : ['paused','failed'].includes(job.status) ? action('/ui/archive/export-resume','Resume',job.id)
                                : job.status === 'partial' && manifest.mediaFailures ? action('/ui/archive/export-retry','Retry failed attachments',job.id) : '',
                        ['running','queued','paused','failed'].includes(job.status) ? action('/ui/archive/export-cancel','Cancel',job.id) : '']
                }),['Status','Written','Error','Output folder','Progress','Cancel'])}
            </section>
            <section class="panel"><h2>History coverage</h2><p>Stored coverage can be partial even when a sync batch completes.</p>
                ${tags(sync.map((a) => [a.id,a.name,manager.getAccount(a.id)?.status,a.sync_status || 'Not started',
                    humanTime(a.oldest),humanTime(a.newest),a.last_connected_at,manager.getAccount(a.id)?.nextReconnectAt,
                    a.last_received,a.last_chunk_at,a.last_request_id,a.last_error]),
                ['Account','Connection','Sync','Oldest','Newest','Last connected','Next reconnect','Last incoming','Last sync batch','History request','Last error'])}</section>`)
    })

    app.get('/archive/context', (c) => {
        const result = messageContext(c.req.query('ref'))
        return page(c, 'Message context', html`<p><a href="/accounts/${encodeURIComponent(result.message.accountId)}?chat=${encodeURIComponent(result.message.chatId)}">Open conversation</a></p>
            <section class="panel">${tags([...result.before,result.message,...result.after].map((m,i) =>
                [i+1,humanTime(m.sentAt),m.senderName || m.senderId, m.ref === result.message.ref ?
                    html`<strong>${m.text || m.caption || m.type}</strong>` : m.text || m.caption || m.type]),
                ['Time','Sender','Message'])}</section>`)
    })
    app.post('/ui/archive/export', async (c) => {
        const form = await uiForm(c)
        queueExport(filtersFrom(form), { folder: form.folder, media: form.mediaMode, backfill: form.backfill })
        return c.redirect('/archive', 303)
    })
    for (const [name, state, eligible] of [['pause','paused',['running','queued']],['resume','queued',['paused','failed']],
        ['cancel','cancelled',['running','queued','paused','failed']]]) {
        app.post('/ui/archive/export-' + name, async (c) => {
            const { id } = await uiForm(c)
            db.prepare(`UPDATE archive_exports SET status=? WHERE id=? AND status IN (${eligible.map(() => '?').join(',')})`)
                .run(state,id,...eligible)
            return c.redirect('/archive',303)
        })
    }
    app.post('/ui/archive/export-retry', async (c) => {
        const { id } = await uiForm(c)
        retryExportAttachments(id)
        return c.redirect('/archive',303)
    })

    app.get('/automation', (c) => {
        const rules = db.prepare('SELECT * FROM archive_rules ORDER BY rowid DESC').all()
        const selected = rules.find((rule) => rule.id === c.req.query('edit'))
        const sample = selected ? JSON.parse(selected.config) : { ...baseRule,
            match: { ...baseRule.match, accountId: manager.listAccounts()[0]?.id || '' } }
        const runs = db.prepare('SELECT * FROM archive_runs ORDER BY created_at DESC LIMIT 100').all()
        const pending = db.prepare("SELECT count(*) AS n,min(created_at) AS oldest FROM archive_runs WHERE status IN ('queued','retry')").get()
        return page(c, 'Automations', html`
            <section class="panel"><h2>${selected ? 'Edit rule' : 'New rule'}</h2>
                <p>Define the event, exact chat and sender, executable, arguments and input fields. New and edited rules start paused.</p>
                <form method="post" action="/ui/archive/rule">${csrfField(config)}
                    <input type="hidden" name="id" value="${selected?.id || ''}">
                    <label>Rule configuration<textarea name="rule" rows="17" style="width:100%;font-family:monospace" required>${JSON.stringify(sample,null,2)}</textarea></label>
                    <button name="mode" value="save">Save rule</button> <button name="mode" value="preview">Preview match and payload</button>
                </form>
            </section>
            <section class="panel"><h2>Rules</h2>${action('/ui/archive/rule-pause-all','Pause all','all')}
                ${tags(rules.map((rule) => [rule.id, JSON.parse(rule.config).event,rule.account_id,rule.version,rule.enabled ? 'Enabled' : 'Paused',
                    html`<a href="/automation?edit=${rule.id}">Edit</a>
                    ${action('/ui/archive/rule-toggle',rule.enabled ? 'Pause' : 'Enable',rule.id)}
                    ${rule.enabled ? action('/ui/archive/rule-test','Run synthetic command test',rule.id) : ''}`]),
                    ['Event','Account','Version','Status','Actions'])}</section>
            <section class="panel"><h2>Execution history</h2><p>${pending.n} queued or scheduled${pending.oldest ? ' · Oldest ' + new Date(pending.oldest).toLocaleString() : ''}</p>
                ${tags(runs.map((run) => [html`<a href="/automation/run/${run.id}">${run.id}</a>`,run.event_id,run.rule_id,run.version,run.status,run.attempt,
                    new Date(run.created_at).toLocaleString(),run.exit_code,run.error,
                    run.status === 'failed' && run.payload ? action('/ui/archive/run-retry','Retry',run.id) :
                        ['queued','retry'].includes(run.status) ? action('/ui/archive/run-cancel','Cancel',run.id) : '']),
                    ['Event','Rule','Version','Status','Attempts','Created','Exit code','Result','Actions'])}
            </section>`)
    })
    app.get('/automation/run/:id',(c) => {
        const id = c.req.param('id')
        const run = db.prepare('SELECT * FROM archive_runs WHERE id=?').get(id)
        if (!run) return c.text('Run unavailable.',404)
        const attempts = db.prepare('SELECT * FROM archive_attempts WHERE run_id=? ORDER BY number').all(id)
        const proposals = db.prepare('SELECT id,status,provider_id FROM archive_proposals WHERE run_id=?').all(id)
        return page(c,'Automation run',html`<p>Run ${id} · Event ${run.event_id} · Rule ${run.rule_id} version ${run.version}</p>
            ${tags(attempts.map((a) => [a.number,a.status,new Date(a.started_at).toLocaleString(),
                a.finished_at ? new Date(a.finished_at).toLocaleString() : '',a.exit_code,a.error,
                a.diagnostics ? html`<pre style="white-space:pre-wrap">${a.diagnostics}</pre>` : '']),
                ['Status','Started','Finished','Exit code','Error','Diagnostics'])}
            ${proposals.length ? html`<h2>WhatsApp proposals</h2>${tags(proposals.map((p) => [p.id,p.status,p.provider_id]),
                ['Status','Provider message ID'])}<a href="/integrations">Open approvals</a>` : ''}`)
    })
    app.post('/ui/archive/rule', async (c) => {
        const form = await uiForm(c)
        const rule = validateRule(JSON.parse(form.rule))
        if (form.mode === 'preview') {
            const now = Date.now()
            const item = rule.event === 'message.received' ? searchArchive({ accountId:rule.match.accountId, chatId:rule.match.chatId,
                senderId:rule.match.senderId, direction:'in', limit:1 }).messages[0] : null
            const event = item ? { ...item, messageRef:item.ref } : { accountId:rule.match.accountId,
                status:rule.match.status || 'connected' }
            const data = Object.fromEntries(rule.fields.map((key) => [key,event[key] ?? null]))
            const matched = matchRule(rule,rule.event,event,now)
            return page(c,'Rule preview',html`<p>${matched ? 'Sample matches the rule.' :
                item ? 'Latest stored example does not satisfy the time, prefix or type filters.' : 'No matching stored incoming example.'}</p>
                <pre style="white-space:pre-wrap">${JSON.stringify({ schemaVersion:1,eventType:rule.event,instructions:rule.instructions,data },null,2)}</pre>
                <a href="/automation${form.id ? '?edit=' + encodeURIComponent(form.id) : ''}">Back to rules</a>`)
        }
        const id = saveRule(form.id,rule)
        return c.redirect('/automation?edit=' + encodeURIComponent(id),303)
    })
    for (const [name, fn] of [
        ['rule-toggle',(id) => db.prepare('UPDATE archive_rules SET enabled=1-enabled WHERE id=?').run(id)],
        ['rule-pause-all',() => db.prepare('UPDATE archive_rules SET enabled=0').run()],
        ['rule-test',queueRuleTest],
        ['run-retry',(id) => db.prepare(`UPDATE archive_runs SET status='queued',retry_at=NULL,
            payload=json_set(payload,'$.expiresAt',?) WHERE id=? AND status='failed' AND payload IS NOT NULL
            AND EXISTS (SELECT 1 FROM archive_rules WHERE id=rule_id AND enabled=1 AND version=archive_runs.version)`).run(Date.now()+300_000,id)],
        ['run-cancel',(id) => db.prepare(`UPDATE archive_runs SET status='cancelled',finished_at=?,payload=NULL
            WHERE id=? AND status IN ('queued','retry')`).run(Date.now(),id)],
    ]) app.post('/ui/archive/' + name, async (c) => {
        fn((await uiForm(c)).id)
        return c.redirect('/automation',303)
    })

    app.get('/integrations', (c) => {
        const proposals = db.prepare(`SELECT p.*,a.name,g.label FROM archive_proposals p JOIN accounts a ON a.id=p.account_id
            LEFT JOIN archive_grants g ON g.id=p.grant_id
            ORDER BY (p.status='pending') DESC,p.created_at DESC LIMIT 100`).all()
        return page(c,'Draft approvals',html`
            <section class="panel"><h2>WhatsApp proposals</h2>${tags(proposals.map((p) => [p.id,p.label || p.actor,p.name,p.chat_jid,p.kind,
                p.message_ref ? html`<a href="/archive/context?ref=${p.message_ref}">Source message</a>` : '',
                html`<span style="white-space:pre-wrap">${p.content || (p.kind === 'react' && p.status === 'pending' ? 'Remove reaction' : '')}</span>`,
                p.status,p.provider_id,p.status === 'pending' ? html`${action('/ui/archive/approve','Approve and dispatch',p.id)}
                    ${action('/ui/archive/reject','Reject',p.id)}` : '']),
                ['Requested by','Account','Recipient','Action','Source','Exact content','Status','WhatsApp ID','Review'])}</section>`)
    })
    for (const name of ['approve','reject']) app.post('/ui/archive/' + name, async (c) => {
        await decideProposal(manager,(await uiForm(c)).id,name === 'approve')
        return c.redirect('/integrations',303)
    })

    app.post('/api/v1/archive/search',async (c) => {
        const denied = requireToken(c,config.readToken)
        if (denied) return denied
        const input = await c.req.json()
        return c.json(searchArchive({ ...filtersFrom(input),cursor:input.cursor,limit:input.limit }))
    })
    app.post('/api/v1/archive/context',async (c) => {
        const denied = requireToken(c,config.readToken)
        if (denied) return denied
        return c.json(messageContext((await c.req.json()).ref))
    })

}
