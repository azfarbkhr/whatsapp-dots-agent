import assert from 'node:assert/strict'
import { createCipheriv, createHmac, randomBytes } from 'node:crypto'
import { cp, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { getMediaKeys } from '@whiskeysockets/baileys'
import { parseReceiverCommand } from '../src/archive/receiver-command.js'

test('receiver commands preserve quoted Windows paths and literal shell characters', () => {
    assert.deepEqual(parseReceiverCommand(String.raw`"C:\Program Files\nodejs\node.exe" "workers\collect all.mjs" {{event.file}} "x & y | z"`), {
        executable: String.raw`C:\Program Files\nodejs\node.exe`,
        args: [String.raw`workers\collect all.mjs`, '{{event.file}}', 'x & y | z'],
    })
    assert.deepEqual(parseReceiverCommand(String.raw`node "C:\some folder\\" "" 'a "b"'`).args,[
        String.raw`C:\some folder` + '\\','','a "b"',
    ])
    assert.throws(() => parseReceiverCommand('node "bad'), /quoted/)
    assert.throws(() => parseReceiverCommand('worker.cmd abc'), /executable/)
    assert.throws(() => parseReceiverCommand('{{event.file}}'), /fixed executable/)
})

test('persistent receivers match multiple filters and deliver the exact inspectable event JSON', async (t) => {
    const directory = await mkdtemp(join(tmpdir(),'wa-receivers-'))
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
    const automation = await load('archive/automation.js')
    const { AccountManager } = await load('accounts/account-manager.js')
    const manager = new AccountManager()
    manager.archive = automation
    store.createAccount({ id:'a',name:'Team account' })
    store.updateAccount('a',{ phone:'923330000003' })
    store.createAccount({ id:'b',name:'Other account' })
    const groupOne = '11111@g.us', groupTwo = '22222@g.us'
    const first = '923330000001@s.whatsapp.net', second = '923330000002@s.whatsapp.net'
    const now = Math.floor(Date.now()/1000)
    const sink = join(directory,'received.json')
    await writeFile(join(directory,'receive.mjs'),`import { access, readFile, writeFile } from 'node:fs/promises';
        if(process.argv[4]) try{await access(process.argv[4])}catch{await writeFile(process.argv[4],'failed once');process.exit(7)}
        const payload=await readFile(process.argv[2],'utf8');
        await writeFile(process.argv[3],payload); console.log('fixture receiver result');`)
    const value = { name:'Capture team messages',accountId:'a',events:['message.received','message.sent'],
        command:`"${process.execPath}" receive.mjs {{event.file}} "${sink}"`,
        chatIds:[groupOne,groupTwo],senderIds:[first,second],prefix:'start' }
    const receiver = automation.saveReceiver('',value)
    assert.equal(receiver.enabled,false)
    const config = JSON.parse(store.db.prepare('SELECT config FROM archive_rules WHERE id=?').get(receiver.id).config)
    assert.equal(config.command.timeoutSeconds,3600)
    config.command.timeoutSeconds = 90
    store.db.prepare('UPDATE archive_rules SET config=? WHERE id=?').run(JSON.stringify(config),receiver.id)
    assert.deepEqual(automation.listReceivers('a')[0].events,value.events)
    automation.setReceiverEnabled(receiver.id,true)
    const message = (id,chat,sender,text, fromMe=false) => ({
        key:{ remoteJid:chat,id,participant:sender,fromMe },messageTimestamp:now,message:{ conversation:text },
    })
    manager.saveMessage('a',message('accept',groupTwo,second,'start safe & literal'),'notify')
    manager.saveMessage('a',message('reject-filter',groupOne,first,'other content'),'notify')
    manager.saveMessage('b',message('reject-account',groupOne,first,'start other account'),'notify')
    manager.saveMessage('a',message('accept',groupTwo,second,'start safe & literal'),'notify')
    const entries = automation.listWhatsAppEvents({accountId:'a',event:'message.received'}).events
    const accepted = entries.find(entry => entry.text === 'start safe & literal')
    assert.equal(accepted.results.length,1)
    assert.equal(entries.find(entry => entry.text === 'other content').results.length,0)
    assert.equal(automation.listWhatsAppEvents({accountId:'b'}).events[0].results.length,0)
    const firstPage = automation.listWhatsAppEvents({ accountId:'a',limit:1 })
    const nextPage = automation.listWhatsAppEvents({ accountId:'a',limit:1,before:firstPage.nextCursor })
    assert.notEqual(firstPage.events[0].id,nextPage.events[0].id)
    const originalSetTimeout = globalThis.setTimeout
    const scheduledTimeouts = []
    const timeoutMock = t.mock.method(globalThis,'setTimeout',(callback,delay,...args) => {
        scheduledTimeouts.push(delay)
        return originalSetTimeout(callback,delay,...args)
    })
    try {
        await automation.processRun()
    } finally {
        timeoutMock.mock.restore()
    }
    assert.ok(scheduledTimeouts.includes(3_600_000))
    const saved = automation.getWhatsAppEvent(accepted.id)
    assert.deepEqual(saved.payload,JSON.parse(await readFile(sink,'utf8')))
    assert.equal(saved.payload.data.message.chat.id,groupTwo)
    assert.equal(saved.payload.data.message.sender.id,second)
    assert.deepEqual(saved.payload.data.message.reactions,[])
    assert.equal(saved.results[0].status,'succeeded')
    assert.equal(store.db.prepare('SELECT output FROM archive_attempts WHERE run_id=?').get(saved.results[0].id).output,
        'fixture receiver result')
    assert.equal((await readdir(store.DATA_DIRECTORY)).some(name => name.startsWith('receiver-event-')),false)
    automation.saveReceiver(receiver.id,{...value,name:'Renamed receiver'})
    assert.equal(automation.getReceiver(receiver.id).enabled,true)
    assert.equal(automation.getWhatsAppEvent(accepted.id).results[0].name,value.name)

    manager.saveMessage('a',message('sent',groupTwo,'923330000003@s.whatsapp.net','start outgoing',true),'sent')
    const sent = automation.listWhatsAppEvents({accountId:'a',event:'message.sent'}).events[0]
    const sentPayload = automation.getWhatsAppEvent(sent.id).payload
    assert.deepEqual(Object.keys(sentPayload.data.message),Object.keys(saved.payload.data.message))
    assert.equal(sentPayload.data.message.direction,'outbound')
    assert.equal(sent.results.length,0)

    store.recordReaction('a',groupTwo,'accept',second,{senderJid:first,text:'👍',timestamp:now * 1000})
    automation.captureProviderEvent('message.reaction',[groupTwo,'accept',second,first,'reaction-id','👍'],
        {accountId:'a',chatId:groupTwo,senderId:first,text:'👍',reactionTimestamp:now * 1000})
    const reacted = automation.listWhatsAppEvents({accountId:'a',event:'message.reaction'}).events[0]
    const reactedPayload = automation.getWhatsAppEvent(reacted.id).payload
    assert.equal(reactedPayload.data.message.text,'start safe & literal')
    assert.equal(reactedPayload.data.message.reactions[0].emoji,'👍')
    assert.equal(reactedPayload.data.reaction.sender.id,first)
    assert.deepEqual(saved.payload.data.message.reactions,[])

    automation.saveReceiver(receiver.id,{...value,command:value.command+' "'+join(directory,'failed-once')+'"'})
    manager.saveMessage('a',message('retry',groupOne,first,'start retry'),'notify')
    await automation.processRun()
    const retryEvent = automation.listWhatsAppEvents({accountId:'a'}).events.find(event => event.text === 'start retry')
    const failed = retryEvent.results[0]
    assert.equal(failed.status,'failed')
    assert.equal(failed.exitCode,7)
    assert.equal(automation.retryReceiverRun(failed.id).status,'queued')
    await automation.processRun()
    const retried = automation.getWhatsAppEvent(retryEvent.id).results[0]
    assert.equal(retried.status,'succeeded')
    assert.equal(retried.attempt,2)
    assert.deepEqual(JSON.parse(await readFile(sink,'utf8')),automation.getWhatsAppEvent(retryEvent.id).payload)

    automation.saveReceiver(receiver.id,{...value,chatIds:[first,second],prefix:''})
    store.upsertContact('a',{id:first,name:'Auto download contact'})
    store.markContactKnown('a',first,true)
    const session = { accountId:'a',status:'connected',socket:{} }
    manager.sessions.set('a',session)
    const mediaKey = randomBytes(32)
    const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey,'image')
    const bytes = Buffer.from('synthetic attachment bytes')
    const cipher = createCipheriv('aes-256-cbc',cipherKey,iv)
    const encrypted = Buffer.concat([cipher.update(bytes),cipher.final()])
    const mac = createHmac('sha256',macKey).update(iv).update(encrypted).digest().subarray(0,10)
    const releaseDownload = Promise.withResolvers()
    const startedDownload = Promise.withResolvers()
    const fetchMedia = t.mock.method(globalThis,'fetch',async url => {
        if (url.endsWith('/failed')) return new Response(null,{status:500})
        assert.equal(url,'https://media.example.test/success')
        startedDownload.resolve()
        await releaseDownload.promise
        return new Response(Buffer.concat([encrypted,mac]))
    })
    const attachment = (id,chat) => ({ key:{ remoteJid:chat,id },messageTimestamp:now,
        message:{ imageMessage:{ url:'https://media.example.test/'+id,mediaKey,mimetype:'image/jpeg',caption:id } } })
    const eventFor = id => automation.listWhatsAppEvents({accountId:'a',event:'message.received'}).events.find(e => e.text === id)
    const downloading = manager.processMessages(session,[attachment('success',first)],'notify')
    await startedDownload.promise
    await automation.processRun()
    assert.equal(eventFor('success').results[0].status,'queued')
    releaseDownload.resolve()
    await downloading
    const complete = automation.getWhatsAppEvent(eventFor('success').id)
    const [media] = complete.payload.data.message.attachments
    assert.equal(media.status,'downloaded')
    assert.equal(new URL(media.url).origin,'http://127.0.0.1:3211')
    assert.equal(new URL(media.url).pathname,'/api/dashboard/media')
    assert.equal(new URL(media.url).searchParams.get('ref'),media.ref)
    const cached = store.getMessage('a',first,'success','')
    assert.deepEqual(await readFile(join(directory,cached.media_path)),bytes)

    const oldPayload = structuredClone(complete.payload)
    oldPayload.data.message.attachments[0].url = 'https://retired.example.test/mcp/media?ref='+encodeURIComponent(media.ref)
    store.db.prepare('UPDATE archive_event_payloads SET payload=? WHERE event_id=?').run(JSON.stringify(oldPayload),complete.id)
    assert.deepEqual(automation.getWhatsAppEvent(complete.id).payload,complete.payload)
    await automation.processRun()
    assert.deepEqual(JSON.parse(await readFile(sink,'utf8')),complete.payload)

    await manager.processMessages(session,[{ ...attachment('failed',groupOne),participant:first },
        attachment('deferred',second)],'notify')
    assert.equal(fetchMedia.mock.callCount(),2)
    assert.equal(automation.getWhatsAppEvent(eventFor('failed').id).payload.data.message.attachments[0].status,'failed')
    assert.equal(automation.getWhatsAppEvent(eventFor('deferred').id).payload.data.message.attachments[0].status,'deferred')
    manager.saveMessage('a',attachment('interrupted',first),'notify',true)
    automation.recoverPendingEventMedia()
    assert.equal(automation.getWhatsAppEvent(eventFor('interrupted').id).payload.data.message.attachments[0].status,'failed')
})
