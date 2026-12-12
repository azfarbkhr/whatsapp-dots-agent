import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { makeEventBuffer } from '@whiskeysockets/baileys'
import pino from 'pino'
test('archive, automation, export and approvals operate on an isolated encrypted Windows fixture', async (t) => {
    const directory = await mkdtemp(join(tmpdir(),'wa-archive-'))
    let store
    t.after(async () => {
        store?.closeStore()
        await rm(directory,{ recursive:true,force:true,maxRetries:4,retryDelay:100 })
    })
    await cp('src',join(directory,'src'),{ recursive:true })
    await writeFile(join(directory,'package.json'),'{"type":"module"}')
    await symlink(resolve('node_modules'),join(directory,'node_modules'),'junction')
    const storePath = join(directory,'src','storage','store.js')
    const source = await readFile(storePath,'utf8')
    await writeFile(storePath,source.replace('await getDatabaseKey()',JSON.stringify(randomBytes(32).toString('hex'))))
    const load = (file) => import(pathToFileURL(join(directory,'src',file)).href)
    store = await load('storage/store.js')
    const { db } = store
    const search = await load('archive/search.js')
    const automation = await load('archive/automation.js')
    const access = await load('archive/access.js')
    const exports = await load('archive/exports.js')
    const runtime = await load('archive/runtime.js')
    const { AccountManager } = await load('accounts/account-manager.js')
    const { createApp } = await load('http/control-server.js')
    const chat = '923332000001@s.whatsapp.net'
    const now = Math.floor(Date.now()/1000)
    const account = new AccountManager()
    account.archive = automation
    store.createAccount({ id:'one',name:'Personal' })
    store.createAccount({ id:'two',name:'Work' })
    const disconnects = []
    account.sessions.set('one',{ accountId:'one',status:'connected',socket:{
        sendMessage:async (jid, content, options) => {
            disconnects.push({ jid,content,options })
            return { key:{ remoteJid:jid,id:'response-' + disconnects.length,fromMe:true }, message:content,messageTimestamp:now }
        },
    } })
    const worker = join(directory,'agent.mjs')
    await writeFile(worker,`let data='';for await(const chunk of process.stdin)data+=chunk;
        const input=JSON.parse(data);process.stderr.write('token=fixture-token');
        process.stdout.write('Draft ' + input.data.text);`)
    const rule = automation.saveRule('',{ event:'message.received',match:{ accountId:'one',chatId:chat,senderId:chat },
        command:{ executable:process.execPath,args:[worker] }, fields:['text','messageRef'],
        instructions:'Prepare a reply', result:'draft_reply', diagnostics:true })
    db.prepare('UPDATE archive_rules SET enabled=1 WHERE id=?').run(rule)
    const input = (id,text) => ({ key:{ remoteJid:chat,id },messageTimestamp:now,message:{ conversation:text } })
    store.transaction(() => {
        account.saveMessage('one',input('same','Hello دنیا & %'), 'notify')
        account.saveMessage('one',input('same','Hello دنیا & %'), 'notify')
        account.saveMessage('one',input('old','Old archive'),'history')
        account.saveMessage('one',input('old','Old archive'),'notify')
        account.saveMessage('two',input('same','Hello Work'),'notify')
    })
    assert.equal(db.prepare('SELECT count(*) n FROM archive_runs').get().n,1)
    search.indexArchiveBatch()
    assert.equal(store.archiveFts,true)
    assert.equal(search.searchArchive({ query:'Hello' }).messages.length,2)
    assert.equal(search.searchArchive({ query:'دنیا' }).messages.length,1)
    assert.equal(search.searchArchive({ query:'& %',literal:true }).messages.length,1)
    const first = search.searchArchive({ query:'Hello',limit:1 })
    const second = search.searchArchive({ query:'Hello',cursor:first.nextCursor })
    assert.notEqual(first.messages[0].ref,second.messages[0].ref)
    const grant = { account_id:'one', chat_jid:chat }
    assert.equal(search.searchArchive({ query:'Hello' },grant).messages.length,1)
    const work = search.searchArchive({ accountId:'two' }).messages[0].ref
    assert.throws(() => search.messageContext(work,grant),/unavailable/)
    const web = createApp(account,{ readToken:'read',sendToken:'send',manageToken:'manage',formToken:'form' })
    const request = (path,init) => web.request('http://127.0.0.1'+path,{...init,headers:{ host:'127.0.0.1',...init?.headers }})
    for (const path of ['/archive','/integrations','/automation']) assert.equal((await request(path)).status,200,path)
    assert.equal((await request('/ui/archive/rule-pause-all',{ method:'POST' })).status,403)
    for (const retired of ['/api/v1/archive/integration','/ui/archive/grant','/ui/archive/revoke']) {
        assert.equal((await request(retired,{method:'POST',headers:{origin:'http://127.0.0.1'},body:new URLSearchParams({_csrf:'form'})})).status,404)
    }
    await automation.processRun()
    assert.equal(db.prepare('SELECT diagnostics FROM archive_attempts').get().diagnostics,'token=[redacted]')
    const proposal = db.prepare('SELECT * FROM archive_proposals').get()
    assert.equal(proposal.content,'Draft Hello دنیا & %')
    assert.equal(disconnects.length,0)
    await access.decideProposal(account,proposal.id,true)
    assert.equal(disconnects[0].options.quoted.key.id,'same')
    assert.equal(db.prepare('SELECT status FROM archive_proposals WHERE id=?').get(proposal.id).status,'sent')
    await assert.rejects(access.decideProposal(account,proposal.id,true),/pending/)
    const ref = search.searchArchive({ accountId:'one',query:'Hello',direction:'in' }).messages[0].ref
    const react = { kind:'react',ref,content:'✅',requestId:'reaction-test' }
    const r1 = access.propose(react,{actor:'fixture'})
    assert.equal(access.propose(react,{actor:'fixture'}).id,r1.id)
    await access.decideProposal(account,r1.id,true)
    assert.equal(disconnects[1].content.react.key.id,'same')
    const emitter = new EventEmitter()
    const session = account.sessions.get('one')
    session.socket.ev = emitter
    account.bindEvents(session,session.socket)
    emitter.emit('messages.update',[{ key:{ remoteJid:chat,id:'same' },update:{ message:{conversation:'Edited sample'} } }])
    emitter.emit('messages.update',[{ key:{ remoteJid:chat,id:'same' },update:{ message:{conversation:'Edited sample'} } }])
    assert.equal(db.prepare("SELECT count(*) n FROM archive_events WHERE kind='message.edited'").get().n,1)
    assert.equal(search.searchArchive({ query:'Edited sample' }).messages.length,1)
    const outboundKey = { remoteJid:chat,id:'response-1',fromMe:true }
    const senderKey = { remoteJid:'12345678901@lid',remoteJidAlt:chat,id:'reaction-one',fromMe:false }
    const targetKey = { ...outboundKey,remoteJid:senderKey.remoteJid }
    const reaction = { key:senderKey,text:'👍',senderTimestampMs:now * 1000 }
    const reactionUpdate = [{ key:targetKey,reaction }]
    emitter.emit('messages.reaction',reactionUpdate)
    emitter.emit('messages.reaction',reactionUpdate)
    const reactionEvents = automation.listWhatsAppEvents({accountId:'one',event:'message.reaction'}).events
    assert.equal(reactionEvents.length,2)
    assert.deepEqual(new Set(reactionEvents.map(event => automation.getWhatsAppEvent(event.id).payload.data.reaction.emoji)),
        new Set(['✅','👍']))
    const incoming = reactionEvents.map(event => automation.getWhatsAppEvent(event.id).payload.data)
        .find(data => data.reaction.emoji === '👍')
    assert.equal(incoming.message.id,outboundKey.id)
    assert.equal(incoming.message.text,'Draft Hello دنیا & %')
    assert.equal(incoming.message.direction,'outbound')
    assert.equal(incoming.reaction.sender.id,chat)
    assert.equal(incoming.message.reactions[0].emoji,'👍')

    const buffered = makeEventBuffer(pino({ level:'silent' }))
    session.socket.ev = buffered
    account.bindEvents(session,session.socket)
    buffered.buffer()
    buffered.emit('messages.upsert',{ type:'append',messages:[{
        key:outboundKey,messageTimestamp:now,message:{ conversation:incoming.message.text },
    }] })
    buffered.emit('messages.reaction',[{ key:outboundKey,
        reaction:{ ...reaction,key:{ ...senderKey,id:'reaction-two' },text:'',senderTimestampMs:now * 1000 + 1 } }])
    buffered.flush()
    const afterRemoval = automation.listWhatsAppEvents({accountId:'one',event:'message.reaction'}).events
    assert.equal(afterRemoval.length,3)
    const removed = afterRemoval.map(event => automation.getWhatsAppEvent(event.id).payload.data)
        .find(data => data.reaction.action === 'removed')
    assert.equal(removed.message.id,outboundKey.id)
    assert.deepEqual(removed.message.reactions,[])

    const group = '1234567890@g.us'
    const groupTarget = { remoteJid:group,id:'group-sent',participant:'923332000002@s.whatsapp.net',fromMe:true }
    account.saveMessage('one',{ key:groupTarget,messageTimestamp:now,message:{ conversation:'Group sample' } },'sent')
    emitter.emit('messages.reaction',[{ key:{ ...groupTarget,participant:undefined },reaction:{ text:'🎉',
        key:{ remoteJid:group,participant:chat,id:'group-reaction',fromMe:false },senderTimestampMs:now * 1000 } }])
    const groupReaction = automation.listWhatsAppEvents({accountId:'one',event:'message.reaction'}).events
        .map(event => automation.getWhatsAppEvent(event.id).payload.data).find(data => data.message.id === groupTarget.id)
    assert.equal(groupReaction.reaction.sender.id,chat)
    assert.equal(groupReaction.message.reactions[0].emoji,'🎉')
    emitter.emit('messages.delete',{ keys:[{ remoteJid:chat,id:'old' }] })
    assert.equal(db.prepare("SELECT count(*) n FROM archive_events WHERE kind='message.deleted'").get().n,1)
    const deletionEvent = automation.listWhatsAppEvents({accountId:'one',event:'message.deleted'}).events[0]
    assert.equal(automation.getWhatsAppEvent(deletionEvent.id).payload.data.message.text,'Old archive')
    store.deleteMessages('two',chat,'same')
    assert.equal(search.searchArchive({ accountId:'two',query:'Hello' }).messages.length,0)
    const insertion = db.prepare(`INSERT INTO messages(account_id,chat_jid,message_id,text,message_timestamp,
        captured_at,event_type,raw_json,updated_at) VALUES('one',?,?,?,?,?,'history','{}',?)`)
    const size = process.env.WHATSAPP_TEST_QUICK ? 2000 : 100_000
    db.transaction(() => {
        for (let index=0;index<size;index++) insertion.run(chat,'large-' + index,
            index%200 === 0 ? 'benchmark phrase' : 'ordinary message',now-index,'fixture','fixture')
    })()
    const begin = performance.now()
    const benchmark = search.searchArchive({query:'benchmark phrase'})
    const searchMs = performance.now()-begin
    const contextStart = performance.now()
    search.messageContext(benchmark.messages[0].ref)
    t.diagnostic(`${size.toLocaleString()}-message fixture — search ${searchMs.toFixed(1)} ms, context ${(performance.now()-contextStart).toFixed(1)} ms`)
    const output = await mkdtemp(join(tmpdir(),'wa-export-'))
    t.after(() => rm(output,{recursive:true,force:true}))
    const jobId = exports.queueExport({ accountId:'one',since:now-50_100 },{folder:output,media:'none'})
    const signal = new AbortController()
    await exports.processExport(account,signal.signal)
    db.prepare("UPDATE archive_exports SET status='paused' WHERE id=?").run(jobId)
    await exports.processExport(account,signal.signal)
    assert.equal(db.prepare('SELECT status FROM archive_exports WHERE id=?').get(jobId).status,'paused')
    db.prepare("UPDATE archive_exports SET status='queued' WHERE id=?").run(jobId)
    for (let index=0;index<210;index++) await exports.processExport(account,signal.signal)
    const record = db.prepare('SELECT * FROM archive_exports WHERE id=?').get(jobId)
    assert.equal(record.status,'completed')
    const manifest = JSON.parse(await readFile(join(JSON.parse(record.config).directory,'manifest.json'),'utf8'))
    assert.ok(manifest.written>Math.min(50_000,size-1))
    const unique = new Set()
    for (const file of manifest.files) {
        for (const line of (await readFile(join(JSON.parse(record.config).directory,file.path),'utf8')).trim().split('\n')) {
            const entry = JSON.parse(line)
            assert.equal(unique.has(entry.ref),false)
            unique.add(entry.ref)
        }
    }
    assert.equal(unique.size,manifest.written)
    db.prepare("UPDATE messages SET media_kind='image',media_status='deferred' WHERE account_id='one' AND message_id='same'").run()
    const partialId = exports.queueExport({accountId:'one',query:'Edited sample'},{folder:output,media:'cached'})
    await exports.processExport(account,signal.signal)
    await exports.processExport(account,signal.signal)
    assert.equal(db.prepare('SELECT status FROM archive_exports WHERE id=?').get(partialId).status,'partial')
    const retryId = exports.retryExportAttachments(partialId)
    assert.equal(db.prepare('SELECT count(*) n FROM archive_export_items WHERE job_id=?').get(retryId).n,1)
    db.prepare("UPDATE archive_runs SET status='running' WHERE rule_id=?").run(rule)
    const service = runtime.startArchive(account)
    await service.stop()
    assert.equal(db.prepare('SELECT status FROM archive_runs WHERE rule_id=?').get(rule).status,'uncertain')
    store.closeStore()
    store = null
    await new Promise((resolve,reject) => {
        const child = spawn(process.execPath,['--input-type=module','-e',
            "const store=await import('./src/storage/store.js');if(store.listAccounts().length!==2)process.exit(5);store.closeStore()"],
        { cwd:directory,stdio:'inherit' })
        child.on('error',reject)
        child.on('exit',(code) => code === 0 ? resolve() : reject(new Error('Encrypted fixture restart failed.')))
    })
})
