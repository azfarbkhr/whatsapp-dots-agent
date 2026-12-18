import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { getRequestListener } from '@hono/node-server'
import { encodeSyncdPatch, newLTHashState, proto } from '@whiskeysockets/baileys'

test('dashboard pairing is private until WhatsApp opens and console actions use live records', async (t) => {
    const root = await mkdtemp(join(tmpdir(),'wa-dashboard-'))
    let store
    t.after(async () => {
        store?.closeStore()
        await rm(root,{recursive:true,force:true,maxRetries:4,retryDelay:100})
    })
    await cp('src',join(root,'src'),{recursive:true})
    await writeFile(join(root,'package.json'),'{"type":"module"}')
    await symlink(resolve('node_modules'),join(root,'node_modules'),'junction')
    const storePath = join(root,'src','storage','store.js')
    const source = await readFile(storePath,'utf8')
    await writeFile(storePath,source.replace('await getDatabaseKey()',JSON.stringify(randomBytes(32).toString('hex'))))
    const load = (file) => import(pathToFileURL(join(root,'src',file)).href)
    store = await load('storage/store.js')
    const { AccountManager } = await load('accounts/account-manager.js')
    const { createApp } = await load('http/control-server.js')
    const manager = new AccountManager()
    const outgoing = []
    const contactSyncRequests = []
    const providerPhone = '923000000113@s.whatsapp.net'
    const providerLid = '100000000003@lid'
    const syncKey = {keyData:randomBytes(32)}
    const keyId = randomBytes(8).toString('base64')
    const providerPatch = await encodeSyncdPatch({
        type:'critical_unblock_low',index:['contact',providerPhone],apiVersion:2,
        operation:proto.SyncdMutation.SyncdOperation.SET,
        syncAction:{contactAction:{fullName:'Address book fixture',lidJid:providerLid}},
    },keyId,newLTHashState(),async()=>syncKey)
    let contactReadPatch = providerPatch.patch
    manager.restoreContactAliases = async () => {}
    manager.refreshMissingGroupMetadata = async () => {}
    manager.connectAccount = async (id) => {
        const socket = { ev:new EventEmitter(), end() {}, async logout() {}, user:{id:'923000000099@s.whatsapp.net'},
            authState:{keys:{get:async()=>({[keyId]:syncKey})}},
            async query(node) {
                contactSyncRequests.push({id,collection:node.content[0].content[0].attrs})
                return {tag:'iq',attrs:{},content:[{tag:'sync',attrs:{},content:[
                    {tag:'collection',attrs:{name:'critical_unblock_low',version:'0'},content:[
                        {tag:'patch',attrs:{},content:proto.SyncdPatch.encode(contactReadPatch).finish()},
                    ]},
                ]}]}
            },
            async sendMessage(chat,message) {
                outgoing.push(message)
                return {key:{remoteJid:chat,fromMe:true,id:'synth-' + outgoing.length},message,messageTimestamp:12345}
            } }
        const session = { accountId:id, status:'authenticating', socket }
        manager.sessions.set(id,session)
        manager.bindEvents(session,socket)
        socket.ev.emit('connection.update',{qr:'fixture-only-qr'})
    }
    const config = {readToken:'read',sendToken:'send',manageToken:'manage',formToken:'fixture-csrf'}
    const app = createApp(manager,config)
    const origin = 'http://127.0.0.1:3211'
    const get = (pathname) => app.request(origin + '/api/dashboard/' + pathname,{headers:{host:'127.0.0.1:3211'}})
    const action = (body,csrf='fixture-csrf',source=origin) => app.request(origin+'/api/dashboard/action',{
        method:'POST',headers:{host:'127.0.0.1:3211',origin:source,'x-dashboard-csrf':csrf,'content-type':'application/json'},
        body:JSON.stringify(body),
    })
    const consoleResponse = await app.request(origin,{headers:{host:'127.0.0.1:3211'}})
    assert.equal(consoleResponse.status,200)
    assert.doesNotMatch(await consoleResponse.text(),/href="#mcp"/)
    for (const path of ['/mcp','/mcp/media','/api/v2/mcp','/.well-known/oauth-protected-resource/mcp','/oauth/authorize']) {
        assert.equal((await app.request(origin+path,{headers:{host:'127.0.0.1:3211'}})).status,404,path)
    }
    assert.equal((await action({action:'pair.start',name:'Fake'},'invalid')).status,403)
    assert.equal((await action({action:'pair.start',name:'Fake'},'fixture-csrf','https://malicious.example')).status,403)
    const { id:abandoned } = await (await action({action:'pair.start',name:'Abandoned'})).json()
    manager.saveMessage(abandoned,{key:{remoteJid:'923000000111@s.whatsapp.net',id:'hidden'},
        message:{conversation:'private pending fixture'},messageTimestamp:12343},'history')
    assert.equal((await get('bootstrap').then(r=>r.json())).accounts.length,0)
    assert.deepEqual((await get('search?q=private%20pending').then(r=>r.json())).messages,[])
    assert.match((await get('pair/' + abandoned).then(r=>r.json())).qr,/^data:image\/png;base64,/)
    assert.equal((await action({action:'pair.cancel',id:abandoned})).status,200)
    assert.equal((await get('pair/' + abandoned)).status,404)
    const {id} = await (await action({action:'pair.start',name:'Fixture'})).json()
    manager.sessions.get(id).socket.ev.emit('connection.update',{connection:'open'})
    const boot = await get('bootstrap').then(r=>r.json())
    assert.equal(boot.accounts[0].id,id)
    assert.equal(boot.accounts[0].connected,true)
    assert.equal((await get('pair/' + id).then(r=>r.json())).connected,true)
    const sync = await action({action:'account.sync',accountId:id})
    assert.equal(sync.status,200)
    assert.deepEqual((await sync.json()).result,{contacts:1})
    assert.deepEqual(contactSyncRequests,[{id,collection:{
        name:'critical_unblock_low',version:'0',return_snapshot:'true',
    }}])
    const synced = await get('bootstrap').then(r=>r.json())
    assert.ok(synced.accounts[0].lastSync)
    assert.ok(synced.activity.some(item=>item.event==='Contacts synced'))
    assert.equal(store.getContact(id,providerLid).name,'Address book fixture')
    const {ev:chatEvents} = manager.sessions.get(id).socket
    const unreadTotal = async () => (await get('bootstrap').then(r=>r.json())).accounts[0].unreadCount
    await manager.processHistory(manager.sessions.get(id), {chats:[{id:providerPhone,unreadCount:4}]})
    assert.equal(await unreadTotal(),4)
    chatEvents.emit('chats.update',[{id:providerPhone,unreadCount:2}])
    chatEvents.emit('chats.update',[{id:providerPhone,unreadCount:1}])
    chatEvents.emit('chats.update',[{id:providerPhone,name:'Updated chat name'}])
    assert.equal(await unreadTotal(),7)
    chatEvents.emit('chats.upsert',[{id:providerPhone,unreadCount:3}])
    chatEvents.emit('chats.upsert',[{id:providerLid,unreadCount:-1},{id:'status@broadcast',unreadCount:8}])
    assert.equal(await unreadTotal(),3)
    chatEvents.emit('chats.update',[{id:providerLid,unreadCount:1},{id:providerPhone,unreadCount:0}])
    assert.equal(await unreadTotal(),1)
    chatEvents.emit('chats.update',[{id:providerLid,unreadCount:null}])
    assert.equal(await unreadTotal(),0)
    const groupId = '1234567890@g.us'
    await manager.processHistory(manager.sessions.get(id),{
        chats:[{id:groupId,name:'Fixture Team'}],
        messages:[
            {key:{remoteJid:groupId,id:'group-history'},participant:providerLid,
                pushName:'Public profile label',message:{conversation:'group history fixture'},messageTimestamp:12000},
            {key:{remoteJid:groupId,id:'group-unknown'},message:{conversation:'unknown group sender'},messageTimestamp:12001},
            {key:{remoteJid:groupId,id:'group-ours',fromMe:true},message:{conversation:'our group message'},messageTimestamp:12002},
        ],
    })
    assert.equal(store.getMessage(id,groupId,'group-history','').sender_jid,providerLid)
    // Simulate an archived message indexed before the top-level participant was read.
    store.db.prepare('UPDATE messages SET sender_jid=? WHERE account_id=? AND chat_jid=? AND message_id=?')
        .run(groupId,id,groupId,'group-history')
    const groupQuery = new URLSearchParams({accountId:id,chatId:groupId})
    const groupThread = await get('messages?'+groupQuery).then(r=>r.json())
    assert.deepEqual(groupThread.messages.map(row=>row.sender),['You','Unknown sender','Address book fixture'])
    assert.ok(groupThread.messages.every(row=>row.chat === 'Fixture Team'))
    const groupMessage = groupThread.messages.at(-1)
    assert.equal(groupMessage.senderId,providerLid)
    const bySender = await get('messages?'+new URLSearchParams({accountId:id,chatId:groupId,senderId:providerPhone})).then(r=>r.json())
    assert.deepEqual(bySender.messages.map(row=>row.id),['group-history'])
    const groupContext = await get('context?ref='+encodeURIComponent(groupMessage.ref)).then(r=>r.json())
    assert.equal(groupContext.messages.find(row=>row.ref===groupMessage.ref).sender,'Address book fixture')
    assert.equal((await get('chats?'+groupQuery).then(r=>r.json())).chats.find(row=>row.id===groupId).name,'Fixture Team')

    const chatId = '923000000111@s.whatsapp.net'
    await action({action:'contact.save',accountId:id,name:'Fixture Contact',phone:'923000000111',mediaHandling:'Download on Request'})
    manager.saveMessage(id,{key:{remoteJid:chatId,id:'existing'},pushName:'Different profile name',
        message:{conversation:'hello fixture'},messageTimestamp:12344},'notify')
    const message = (await get('search?q=fixture').then(r=>r.json())).messages[0]
    assert.equal(message.text,'hello fixture')
    assert.equal(message.account,id)
    assert.equal(message.sender,'Fixture Contact')
    assert.equal((await get('chats?accountId='+id+'&q=Fixture').then(r=>r.json())).chats[0].id,chatId)
    const contact = (await get('contacts?accountId='+id+'&q=Fixture%20Contact').then(r=>r.json())).contacts[0]
    assert.equal(contact.lastMessage,'hello fixture')
    assert.equal(contact.mediaHandling,'Download on Request')

    const emptyChat = '923000000114@s.whatsapp.net'
    store.upsertChat(id,{id:emptyChat,name:'Empty history',conversationTimestamp:50000})
    const previousBlank = (jid, messageId) => store.upsertMessage(id,{
        chatJid:jid,messageId,rawJson:'{}',message:{key:{fromMe:true},messageTimestamp:50000},
    })
    previousBlank(chatId,'legacy-blank')
    previousBlank(emptyChat,'blank-only')
    for (const payload of [undefined, {}, {conversation:'\u00a0 '},
        {protocolMessage:{editedMessage:{conversation:'Sync metadata'}}}]) {
        assert.equal(manager.saveMessage(id,{
            key:{remoteJid:chatId,id:'new-empty',fromMe:true},message:payload,messageTimestamp:50001,
        },'notify'),false)
    }
    assert.equal(store.getMessage(id,chatId,'new-empty'),null)
    const afterBlank = await get('bootstrap').then(r=>r.json())
    assert.equal(afterBlank.chats.some(c=>c.id===emptyChat),false)
    assert.equal(afterBlank.chats.find(c=>c.id===chatId).lastMessage,'hello fixture')
    assert.equal(afterBlank.chats.find(c=>c.id===chatId).messageCount,1)
    assert.equal(afterBlank.contacts.find(c=>c.id===chatId).lastSent,null)
    const thread = await get('messages?accountId='+id+'&chatId='+encodeURIComponent(chatId)).then(r=>r.json())
    assert.deepEqual(thread.messages.map(row=>row.id),['existing'])
    assert.equal((await get('search?q=Empty%20history').then(r=>r.json())).messages.length,0)
    manager.saveMessage(id,{key:{remoteJid:emptyChat,id:'location'},message:{
        locationMessage:{degreesLatitude:40,degreesLongitude:70},
    },messageTimestamp:50002},'history')
    const locationThread = await get('messages?accountId='+id+'&chatId='+encodeURIComponent(emptyChat)).then(r=>r.json())
    assert.deepEqual(locationThread.messages.map(row=>row.text),['Location'])

    const lid = '100000000001@lid'
    const phoneJid = '923000000112@s.whatsapp.net'
    const session = manager.sessions.get(id)
    await manager.processHistory(session, {
        chats:[{id:lid,name:','}],
        contacts:[{id:lid,name:','},{id:'1234@g.us',name:'Fixture Group'}],
    })
    session.socket.ev.emit('contacts.upsert',[{id:phoneJid,name:'Saved on phone'}])
    session.socket.ev.emit('contacts.update',[{id:lid,notify:'Public profile'}])
    await manager.processHistory(session,{contacts:[{id:phoneJid,name:'Older history label'}]})
    session.socket.ev.emit('lid-mapping.update',{lid,pn:phoneJid})
    const queryContacts = async (query = '') =>
        (await get('contacts?accountId='+id+'&q='+encodeURIComponent(query)).then(r=>r.json())).contacts
    assert.equal((await queryContacts()).filter(c=>c.id === lid || c.id === phoneJid).length,1)
    assert.equal((await queryContacts()).some(c=>c.id === '1234@g.us'),false)
    const [saved] = await queryContacts('Saved on phone')
    assert.equal(saved.name,'Saved on phone')
    assert.equal(saved.phone,'923000000112')
    assert.equal(store.getContact(id,lid).name,'Saved on phone')
    assert.equal(store.db.prepare('SELECT phone FROM contacts WHERE account_id=? AND jid=?').get(id,lid).phone,'923000000112')
    assert.equal((await get('chats?accountId='+id+'&q=Saved%20on%20phone').then(r=>r.json())).chats[0].name,'Saved on phone')
    store.markContactKnown(id,phoneJid,true)
    assert.equal(store.isKnownContact(id,lid),true)
    store.markContactKnown(id,phoneJid,false)
    assert.equal(store.isKnownContact(id,lid),false)
    session.socket.ev.emit('contacts.upsert',[{id:'100000000002@lid',name:'Another saved contact'}])
    assert.equal((await queryContacts('Another saved contact'))[0].phone,'')
    assert.ok(store.listUnmappedContactLids(id).includes('100000000002@lid'))
    store.db.prepare("UPDATE contacts SET name=',' WHERE account_id=? AND jid=?").run(id,'100000000002@lid')
    assert.equal((await queryContacts()).find(c=>c.id==='100000000002@lid').name,'Unknown contact')

    const mediaDirectory = join(store.MEDIA_DIRECTORY,id)
    await mkdir(mediaDirectory,{recursive:true})
    await writeFile(join(mediaDirectory,'fixture.jpg'),'fixture attachment')
    store.updateMedia(id,chatId,'existing',{status:'downloaded',path:join('data','media',id,'fixture.jpg')},'')
    const media = await get('media?ref='+encodeURIComponent(message.ref))
    assert.equal(media.headers.get('content-type'),'image/jpeg')
    assert.equal(await media.text(),'fixture attachment')
    const sent = await action({action:'message.send',accountId:id,chatId,text:'example',replyRef:message.ref,requestId:'same-id'}).then(r=>r.json())
    assert.equal(sent.result.provider_message_id,'synth-1')
    const retry = await action({action:'message.send',accountId:id,chatId,text:'example',replyRef:message.ref,requestId:'same-id'}).then(r=>r.json())
    assert.equal(retry.result.provider_message_id,'synth-1')
    assert.equal(outgoing.length,1)
    const data = await get('bootstrap').then(r=>r.json())
    assert.equal(data.outbox[0].messageId,'synth-1')
    assert.equal(data.outbox[0].status,'Sent')
    assert.ok(data.activity.some(item=>item.event==='Account linked'))
    assert.ok(data.activity.some(item=>item.event==='Send completed'))

    const server = createServer(getRequestListener(app.fetch))
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    try {
        const localAddress = join(root,'src','local-address.js')
        await writeFile(localAddress,(await readFile(localAddress,'utf8')).replace('3211',String(server.address().port)))
        const script = '.agents/skills/whatsapp-baileys/scripts/whatsapp.mjs'
        await mkdir(join(root,'.agents/skills/whatsapp-baileys/scripts'),{recursive:true})
        await cp(script,join(root,script),{recursive:false})
        await mkdir(join(root,'.control'),{recursive:true})
        await writeFile(join(root,'.control','control.json'),JSON.stringify(config))
        const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,[script,...args],{cwd:root})).stdout)
        assert.deepEqual((await cli('status')).storage, { database:join(root,'data','whatsapp.sqlite'), attachments:join(root,'data','media') })
        assert.equal((await cli('accounts')).accounts[0].id,id)
        const joinGroupId = '1234567891@g.us'
        const invite = 'https://chat.whatsapp.com/Synthetic_Invite-01?mode=ac_t'
        const group = {id:joinGroupId,subject:'Invite fixture',participants:[]}
        const {socket} = manager.sessions.get(id)
        const joinAttempts = []
        let participating = {}
        socket.groupGetInviteInfo = async (code) => {
            assert.equal(code,'Synthetic_Invite-01')
            return group
        }
        socket.groupFetchAllParticipating = async () => {
            socket.ev.emit('groups.update',Object.values(participating))
            return participating
        }
        const contactQuery = socket.query
        let inviteResponse = async () => {
            participating = {[joinGroupId]:group}
            return {tag:'iq',attrs:{},content:[{tag:'group',attrs:{jid:joinGroupId}}]}
        }
        socket.query = async (node) => {
            if (node.attrs.xmlns !== 'w:g2') return contactQuery(node)
            assert.equal(node.attrs.type,'set')
            joinAttempts.push(node.content[0].attrs.code)
            return inviteResponse()
        }
        const deniedJoin = await app.request(origin+`/api/v1/accounts/${id}/groups/join`,{
            method:'POST',headers:{host:'127.0.0.1:3211',authorization:'Bearer read','content-type':'application/json'},
            body:JSON.stringify({invite}),
        })
        assert.equal(deniedJoin.status,401)
        await assert.rejects(cli('group-join','--account',id,'--invite','https://chat.whatsapp.com.example/Synthetic'),
            /Provide a valid/)
        await assert.rejects(cli('group-join','--account','missing','--invite',invite),/exact, connected WhatsApp account ID/)
        assert.deepEqual(joinAttempts,[])

        const joinArgs = ['group-join','--account',id,'--invite',invite]
        assert.deepEqual(await cli(...joinArgs),{
            ok:true,accountId:id,groupId:joinGroupId,groupName:group.subject,status:'joined',
        })
        assert.equal((await cli(...joinArgs)).status,'already_member')
        assert.deepEqual(joinAttempts,['Synthetic_Invite-01'])
        assert.ok((await cli('chats','--account',id,'--type','group')).chats.some(chat=>chat.id===joinGroupId))

        participating = {}
        inviteResponse = async () => ({tag:'iq',attrs:{},content:[
            {tag:'membership_approval_request',attrs:{jid:joinGroupId}},
        ]})
        assert.equal((await cli(...joinArgs)).status,'pending_approval')
        inviteResponse = async () => undefined
        assert.equal((await cli(...joinArgs)).status,'uncertain')
        inviteResponse = async () => { throw Object.assign(new Error(invite),{data:403}) }
        await assert.rejects(cli(...joinArgs),error => {
            assert.match(error.stderr,/WhatsApp rejected the group join/)
            assert.doesNotMatch(error.stderr,/Synthetic_Invite/)
            return true
        })
        socket.groupGetInviteInfo = async () => { throw Object.assign(new Error(invite),{data:410}) }
        await assert.rejects(cli(...joinArgs),/invite link has been revoked/)

        assert.equal((await cli('account-sync','--account',id)).ok,true)
        const newPhone = '12025550119'
        const newJid = `${newPhone}@s.whatsapp.net`
        const newName = 'Synced contact fixture'
        socket.onWhatsApp = async phone => {
            assert.equal(phone,newPhone)
            return [{jid:newJid,exists:true}]
        }
        socket.addOrEditContact = async (jid, fields) => {
            assert.equal(jid,newJid)
            assert.equal(fields.saveOnPrimaryAddressbook,true)
            assert.equal(fields.fullName,newName)
            const written = await encodeSyncdPatch({
                type:'critical_unblock_low',index:['contact',jid],apiVersion:2,
                operation:proto.SyncdMutation.SyncdOperation.SET,syncAction:{contactAction:fields},
            },keyId,newLTHashState(),async()=>syncKey)
            contactReadPatch = written.patch
        }
        const syncedContact = await cli('contact-add','--account',id,'--name',newName,'--phone',`+${newPhone}`)
        assert.equal(syncedContact.status,'whatsapp_verified')
        assert.equal(syncedContact.contact.name,newName)
        assert.equal(syncedContact.contact.phone,newPhone)
        contactReadPatch = providerPatch.patch

        const firstPage = await cli('chats','--account',id,'--type','direct','--limit','1')
        assert.equal(firstPage.chats.length,1)
        const otherChats = await cli('chats','--account',id,'--type','direct','--cursor',firstPage.nextCursor)
        assert.ok(otherChats.chats.every(row=>row.id !== firstPage.chats[0].id))
        const found = await cli('contacts','--account',id,'--query','Saved on phone')
        assert.equal(found.contacts[0].name,'Saved on phone')
        const recent = await cli('messages','--account',id,'--chat',chatId,'--limit','1')
        const older = await cli('messages','--account',id,'--chat',chatId,'--limit','1','--cursor',recent.nextCursor)
        assert.notEqual(older.messages[0].ref,recent.messages[0].ref)

        const dummy = await cli('account-add','--name','CLI Fixture')
        assert.equal(dummy.status,'pending')
        assert.equal((await cli('pair-status','--id',dummy.id)).qrAvailable,true)
        manager.sessions.get(dummy.id).socket.ev.emit('connection.update',{connection:'open'})
        assert.equal((await cli('pair-status','--id',dummy.id)).connected,true)
        assert.equal((await cli('account-delete','--account',dummy.id)).ok,true)
        assert.equal((await cli('accounts')).accounts.some(row=>row.id===dummy.id),false)
        const automation = await cli('automation-add','--account',id,'--name','CLI Receiver',
            '--event','message.received','--event','message.reaction','--command','node.exe listener.mjs')
        assert.equal(automation.enabled,false)
        assert.deepEqual((await cli('automation-list','--account',id)).receivers[0].events,['message.received','message.reaction'])
        assert.equal((await cli('automation-enable','--id',automation.id)).enabled,true)
        assert.equal((await cli('automation-disable','--id',automation.id)).enabled,false)
        const sendArgs = ['send','--account',id,'--chat',chatId,'--text','Fixture CLI message','--request-id','cli-fixture']
        assert.equal((await cli(...sendArgs)).provider_message_id,'synth-2')
        assert.equal((await cli(...sendArgs)).provider_message_id,'synth-2')
        assert.equal(outgoing.length,2)

        const events = await load('archive/event-ledger.js')
        const now = Math.floor(Date.now()/1000)
        const recordMessage = (messageId,chat,content,timestamp=now,sender=providerLid) => {
            const participant = chat.endsWith('@g.us') ? sender : ''
            manager.saveMessage(id,{key:{remoteJid:chat,id:messageId,participant},message:content,messageTimestamp:timestamp},'notify')
            const messageRow = store.getMessage(id,chat,messageId,participant)
            return events.buildEventPayload(messageId,'message.received',{accountId:id,messageRow},now*1000)
        }
        recordMessage('older-than-window',groupId,{conversation:'Outdated plan'},now-86401)
        for(let index=0;index<101;index++) recordMessage('summary-'+index,groupId,{conversation:'Plan '+index},now-120+index)
        recordMessage('unrelated-chat',chatId,{conversation:'Unrelated direct conversation'},now-1)
        const summary = recordMessage('summary-command',groupId,{conversation:'/summary'})
        recordMessage('later-message',groupId,{conversation:'After the command'},now)
        const summaryArgs = ['messages','--account',id,'--chat',groupId,'--since',String(now-86400),
            '--before',summary.data.message.ref,'--limit','100']
        const summaryPage = await cli(...summaryArgs)
        assert.equal(summaryPage.messages.length,100)
        assert.equal(summaryPage.messages[0].text,'Plan 100')
        assert.ok(summaryPage.nextCursor)
        const finalSummaryPage = await cli(...summaryArgs,'--cursor',summaryPage.nextCursor)
        assert.deepEqual(finalSummaryPage.messages.map(row=>row.text),['Plan 0'])
        assert.equal(finalSummaryPage.nextCursor,null)
    } finally {
        await new Promise(resolve=>server.close(resolve))
    }
    await action({action:'pair.cancel',id})
    assert.equal(manager.getAccount(id).connected,true)
    manager.sessions.get(id).status='logged_out'
    store.updateAccount(id,{status:'logged_out'})
    assert.equal((await action({action:'pair.resume',accountId:id,repair:true})).status,202)
    assert.match((await get('pair/' + id).then(r=>r.json())).qr,/^data:image\/png;base64,/)
    await action({action:'pair.cancel',id})
    assert.equal((await get('bootstrap').then(r=>r.json())).accounts[0].id,id)
})
