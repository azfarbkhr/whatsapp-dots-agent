window.createWorkspace = ({ $, accounts, messages, esc, btn, badge, table, title, panelHead, filterBar, selectFilter, dialogHead, dialogFoot, toast, editor, detail, setPage, getRoute, render, accountOptions, icon, api, perform, refresh, accountLabel, displayStatus, displayTime, mergeMessages }) => {
    const picker = $('#picker')
const contacts=[], chats=[], outbox=[], activity=[]
const discoveredChats=new Map(), discoveredContacts=new Map(), searchTimers=new Map(), searchControllers=new Map()
const syncingAccounts=new Set()
let threadPage={key:'',ids:[],cursor:null,loading:false,loaded:false}, listPage={key:'',ids:[],cursor:null,loading:false,loaded:false}
const byId=id=>messages.find(m=>m.id===id)
const mediaPolicy=value=>value===true||value==='always'||value==='Always Download'?'Always Download':'Download on Request'
const contactRow=c=>[c.id,c.accountId||c.account,c.name||c.displayName||c.id,c.phone||c.phoneNumber||'',
    mediaPolicy(c.mediaHandling??c.known),c.lastMessage,c.lastReceived,c.lastSent]
function chatRow(c) {
    const account=c.accountId||c.account
    const old=chats.find(row=>row.id===c.id&&row.account===account)
    return {...c,account,name:c.name||c.title||c.id,type:String(c.type).toLowerCase()==='group'||c.isGroup?'Group':'Direct',
        members:old?.members||c.members,membersLoaded:old?.membersLoaded}
}
function carry(rows,extra,key,refresh=false){
    const known=new Set(rows.map(key))
    for(const [id,row] of extra){
        const account=Array.isArray(row)?row[1]:row.account
        if(refresh&&!accounts.some(a=>a.id===account)){extra.delete(id);continue}
        if(!known.has(id)){rows.push(row);known.add(id)}
    }
}
function hydrate(data){
    contacts.splice(0,contacts.length,...(data.contacts||[]).map(contactRow))
    carry(contacts,discoveredContacts,row=>JSON.stringify([row[1],row[0]]),true)
    const nextChats=(data.chats||[]).map(chatRow)
    chats.splice(0,chats.length,...nextChats)
    carry(chats,discoveredChats,row=>JSON.stringify([row.account,row.id]),true)
    outbox.splice(0,outbox.length,...(data.outbox||[]).map(o=>({...o,account:o.accountId||o.account,
        chat:o.chatName||o.chat, text:o.text||o.content||'', status:displayStatus(o.status),
        time:displayTime(o.time||o.createdAt||o.timestamp)})))
    activity.splice(0,activity.length,...(data.activity||[]).map(a=>({...a,account:a.accountId||a.account,
        event:a.event||a.action,details:a.details||a.description,source:a.source||'Console',
        status:displayStatus(a.status),time:displayTime(a.time||a.createdAt||a.timestamp)})))
}
function lookupChat(account,id){return chats.find(c=>c.id===id&&c.account===account)}
const getThreadKey=(chat)=>JSON.stringify([chat?.account,chat?.id,threadQuery])
const getListKey=()=>{const {account,chat,sender}=getRoute();return JSON.stringify([account,chat,sender,filterQuery])}
function resetThread(){threadPage={key:'',ids:[],cursor:null,loading:false,loaded:false}}
function resetList(){listPage={key:'',ids:[],cursor:null,loading:false,loaded:false}}
let threadSearchTimer
async function loadThread(chat,{more=false,reset=false}={}){
    if(!chat)return
    const key=getThreadKey(chat)
    if(reset||threadPage.key!==key)threadPage={key,ids:[],cursor:null,loading:false,loaded:false}
    const state=threadPage
    if(state.loading||(!more&&state.loaded))return
    state.loading=true
    const params={accountId:chat.account,chatId:chat.id,q:threadQuery,cursor:more?state.cursor:null}
    try{
        const response=await api.get('/messages',params)
        if(threadPage!==state||getRoute().page!=='chats'||getThreadKey(getSelectedChat())!==key)return
        const found=mergeMessages(response.messages||[])
        state.ids=[...new Set([...state.ids,...found.map(m=>m.id)])]
        state.cursor=response.nextCursor||null
        state.loaded=true
        const body=$('#thread-body')
        if(body){
            const size=body.scrollHeight
            const scroll=body.scrollTop
            body.innerHTML=chatMessages(chat)
            if(more)body.scrollTop=body.scrollHeight-size+scroll
            else positionThread()
        }
    }catch(error){
        if(threadPage===state){state.loaded=true;state.error=error.message;if($('#thread-body'))$('#thread-body').innerHTML=empty(error.message)}
    }finally{state.loading=false}
}
async function loadList({more=false,reset=false}={}){
    const key=getListKey()
    if(reset||listPage.key!==key)listPage={key,ids:[],cursor:null,loading:false,loaded:false}
    const state=listPage
    if(state.loading||(!more&&state.loaded))return
    state.loading=true
    const {account,chat,sender}=getRoute()
    const params={accountId:account,chatId:chat,senderId:sender,q:filterQuery,cursor:more?state.cursor:null}
    try{
        const response=await api.get(chat&&!sender?'/messages':'/search',params)
        if(listPage!==state||getRoute().page!=='messages'||getListKey()!==key)return
        const found=mergeMessages(response.messages||[])
        state.ids=[...new Set([...state.ids,...found.map(m=>m.id)])]
        state.cursor=response.nextCursor||null
        state.loaded=true
        const panel=$('#message-results')
        if(panel)panel.innerHTML=messageListRows()
    }catch(error){
        if(listPage===state){state.loaded=true;state.error=error.message;if($('#message-results'))$('#message-results').innerHTML=empty(error.message)}
    }finally{state.loading=false}
}
function positionThread(){
    const {message}=getRoute(),panel=$('#thread-body')
    if(!panel)return
    if(message&&document.getElementById('msg-'+message))document.getElementById('msg-'+message).scrollIntoView({block:'center'})
    else panel.scrollTop=panel.scrollHeight
}
    let filterQuery='', chatQuery='', threadQuery='', membersFor=null
    let selection = {}, pickerField = null
    const scoped = (rows,account) => rows.filter(x=>!account||x.account===account)
    const requestId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,'0')).join('')
    const currentChat = (account,name) => chats.find(c=>c.account===account&&c.name===name)
    const timeZone='Asia/Karachi'
    const dayKey=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})
    const dateLabel=new Intl.DateTimeFormat('en-GB',{timeZone,day:'numeric',month:'short',year:'numeric'})
    const clockLabel=new Intl.DateTimeFormat('en-US',{timeZone,hour:'numeric',minute:'2-digit'})
    const timestamp = message => message?.timestamp
    const chronological = (a,b) => (Date.parse(timestamp(a))||0)-(Date.parse(timestamp(b))||0)
    function formatTime(iso,{alwaysDate=false,stack=false}={}) {
        if(!iso||Number.isNaN(Date.parse(iso)))return '—'
        const date=new Date(iso)
        const displayDate=alwaysDate||dayKey.format(date)!==dayKey.format(new Date())
        const calendar=displayDate?dateLabel.format(date):''
        const clock=clockLabel.format(date)
        return `<time datetime="${esc(iso)}" title="${esc(dateLabel.format(date)+' · '+clock)}">${calendar?
            stack?`<span class="date-part">${esc(calendar)}</span>`:`${esc(calendar)} · `:''
        }<span class="time-part">${esc(clock)}</span></time>`
    }
    const thread = (chat) => messages.filter(m=>chat&&m.account===chat.account&&(m.chatId===chat.id||m.chat===chat.name)).sort(chronological)
    const accountFilter = (value) => `<label class="field">Account<select data-filter="account" aria-label="Filter by account">${accountOptions(value,true)}</select></label>`
    const queryBox = (label,id,value='',placeholder='') => `<label class="field">${label}<input type="search" id="${id}" value="${esc(value)}" placeholder="${placeholder}"></label>`
    const link = (page,params,label,style='text-link') => `<a class="${style}" href="#${page}${Object.keys(params).length?'?'+new URLSearchParams(params):''}">${esc(label)}</a>`
    const iconLink = (page,params,label,symbol='arrow-up-right') => `<a class="button-link icon-action" aria-label="${esc(label)}" title="${esc(label)}" href="#${page}?${new URLSearchParams(params)}">${icon(symbol)}</a>`
    const empty = (label) => `<div class="empty">${esc(label)}</div>`
    const section = (content) => `<section class="panel">${content}</section>`
    const grid = (headers,rows,fallback) => rows.length?table(headers,rows):empty(fallback)
    const ref = (chat,message) => ({account:chat.account,chat:chat.id,...(message?{message}: {})})
    const filterText = (value,...strings) => strings.some(x=>String(x??'').toLowerCase().includes(value.toLowerCase()))
function accountMenu(account) {
    const id=`account-menu-${account.id}`
    const destinations=[
        ['messages','Messages','list'],['outbox','Outbox','send'],
        ['activity','Application activity','clipboard-list'],['events','WhatsApp events','radio']
    ]
    return `<button type="button" class="icon-action" popovertarget="${esc(id)}" aria-label="More actions for ${esc(account.name)}"
        title="More actions">${icon('ellipsis')}</button>
        <div popover id="${esc(id)}" class="account-menu" aria-label="Actions for ${esc(account.name)}">
        <button type="button" data-action="sync-account" data-id="${esc(account.id)}"
            ${account.contactSyncAvailable?'':'title="Restart the local service to enable contact sync."'}
            ${!account.contactSyncAvailable||account.status!=='Connected'||syncingAccounts.has(account.id)?'disabled':''}>${icon('history')}<span>${syncingAccounts.has(account.id)?'Syncing…':'Sync'}</span></button>
        ${destinations.map(([page,label,symbol])=>`<a href="#${page}?${new URLSearchParams({account:account.id})}">${icon(symbol)}<span>${label}</span></a>`).join('')}
        ${account.status!=='Connected'&&(account.qrAvailable||account.needsPairing)?`<button type="button" data-action="pair-resume" data-id="${esc(account.id)}">${icon('contact-round')}<span>${account.needsPairing?'Pair again':'Show pairing QR'}</span></button>`:''}
        ${account.status!=='Connected'&&!account.needsPairing?`<button type="button" data-action="reconnect" data-id="${esc(account.id)}">${icon('history')}<span>Reconnect</span></button>`:''}
        <button type="button" class="menu-danger" data-action="delete-account" data-id="${esc(account.id)}">${icon('trash-2')}<span>Delete account</span></button></div>`
}
document.addEventListener('toggle',event=>{
    const menu=event.target
    if(!(menu instanceof HTMLElement)||!menu.classList.contains('account-menu')||event.newState!=='open')return
    const anchor=document.querySelector(`button[popovertarget="${CSS.escape(menu.id)}"]`)
    if(!anchor)return
    const target=anchor.getBoundingClientRect()
    const rect=menu.getBoundingClientRect()
    const inset=8, gap=5
    const x=Math.min(Math.max(target.left,inset),innerWidth-rect.width-inset)
    const above=target.top-rect.height-gap
    const below=target.bottom+gap
    menu.style.left=`${x}px`
    menu.style.top=`${below+rect.height<=innerHeight-inset?below:Math.max(inset,above)}px`
},true)
    function showAccounts() {
        const {connection=''}=getRoute()
        const states=new Set(['connected','disconnected',...accounts.map(a=>a.connection)])
        if(connection)states.add(connection)
        const filter=selectFilter('Connection','connection',connection,[['','All connections'],
            ...[...states].map(state=>[state,displayStatus(state)])])
        const rows=accounts.filter(a=>!connection||a.connection===connection).map((a,index)=>{
            const syncProgress=Number.isFinite(a.syncProgress)&&['syncing','paused'].includes(a.syncStatus)
                ? ` ${Math.round(a.syncProgress)}%` : ''
            return [
                index+1,`<strong>${link('chats',{account:a.id},a.name)}</strong>`,esc(a.phone||'—'),
                badge(a.status)+(a.lastError?`<small>${esc(a.lastError)}</small>`:''),
                formatTime(a.lastConnectedAt,{alwaysDate:true}),formatTime(a.lastSync,{alwaysDate:true}),
                a.syncStatus?badge(displayStatus(a.syncStatus)+syncProgress):'—',
                formatTime(a.createdAt,{alwaysDate:true}),`<span data-unread-account="${esc(a.id)}">${esc(a.unreadCount??0)}</span>`,
                `<div class="actions">${iconLink('chats',{account:a.id},'View chats','messages-square')}${iconLink('contacts',{account:a.id},'View contacts','contact')}
                    ${accountMenu(a)}</div>`
            ]
        })
        return title('Accounts','Manage WhatsApp accounts and open their conversations.',btn('＋ Add account','add-account','','primary'))+
            section(filterBar(filter)+grid(['#','Account','Number','Connection','Last connected','Last sync','History sync','Added','Unread messages','Actions'],
                rows,connection?'No accounts match this connection status.':'No accounts. Add an account to get started.'))
    }
    function chatList(selected) {
        const {account}=getRoute()
        return chats.filter(c=>(!account||c.account===account)
            &&(chatQuery.trim()||c.id===selected||c.type==='Group'||c.messageCount>0)
            &&filterText(chatQuery,c.name,accountLabel(c.account),(c.members||[]).map(m=>typeof m==='string'?m:m.name).join(' '))).map(c=>{
            const last=thread(c).at(-1)
            const summary=last?.text||c.lastMessage||'No stored messages'
            const updated=last?.timestamp||c.lastAt
            return `<a class="chat-row" href="#chats?${new URLSearchParams({account:c.account,chat:c.id})}" ${c.id===selected?'aria-current="true"':''}>
                <span class="chat-summary"><strong>${esc(c.name)}</strong>
                <small>${esc(accountLabel(c.account))} · ${esc(c.type)} · ${esc(c.messageCount??thread(c).length)} stored</small><span class="last-line">${esc(summary)}</span></span>
                <small class="chat-time">${updated?formatTime(updated,{stack:true}):''}</small></a>`
        }).join('')||empty('No conversations match.')
    }
function reactionChips(m) {
    const counts = new Map()
    for(const {emoji} of m.reactions||[])counts.set(emoji,(counts.get(emoji)||0)+1)
    return [...counts].map(([emoji,n])=>`<button class="reaction-chip" type="button" data-action="reactions" data-id="${esc(m.id)}"
        aria-label="${esc(emoji)} ${n} ${n===1?'reaction':'reactions'}, view senders"><span aria-hidden="true">${esc(emoji)}</span><span>${n}</span></button>`).join('')
}
function memberRows(chat) {
    if(!chat.membersLoaded)return empty(chat.membersError||'Loading group members…')
    return (chat.members||[]).map(member=>{
        const name=typeof member==='string'?member:member.name
        const contactId=member.id||contacts.find(row=>row[1]===chat.account&&row[2]===name)?.[0]
        return `<div class="member-row">
        <span><strong>${esc(name)}</strong><small>${esc(displayStatus(member.role||'member'))}</small></span>
        ${contactId?iconLink('messages',{account:chat.account,sender:contactId},'Messages from '+name,'arrow-up-right'):''}</div>`
    }).join('')||empty('No stored group members.')
}
function membersPanel(chat) {
    if(chat?.type!=='Group')return ''
    return `<aside id="group-members" class="members-panel" aria-label="Group members" ${membersFor===chat.id?'':'hidden'}>
        ${panelHead('Members',esc(chat.name),btn('Hide members','members',chat.id,'quiet'))}
        <div class="member-list">${memberRows(chat)}</div></aside>`
}
async function toggleMembers(id) {
    const chat=getSelectedChat(), panel=$('#group-members'), toggle=$('[data-action="members"]')
    if(!chat||chat.id!==id||!panel||!toggle)return
    const open=panel.hidden
    panel.hidden=!open
    membersFor=open?id:null
    panel.parentElement.classList.toggle('with-members',open)
    toggle.setAttribute('aria-expanded',String(open))
    const label=open?'Hide members':'Show members'
    toggle.setAttribute('aria-label',label)
    toggle.title=label
    if(!open||chat.membersLoaded)return
    try{
        const result=await api.get('/members',{accountId:chat.account,chatId:chat.id})
        chat.members=result.members||[]
        chat.membersLoaded=true
        delete chat.membersError
    }catch(error){chat.membersError=error.message}
    if(membersFor===id&&getSelectedChat()?.account===chat.account&&$('#group-members .member-list')){
        $('#group-members .member-list').innerHTML=memberRows(chat)
    }
}
    const mediaUrl=ref=>'/api/dashboard/media?'+new URLSearchParams({ref})
    const inlineMedia=(m)=> {
        const url=esc(mediaUrl(m.ref))
        const kind=typeof m.media==='string'?m.media:m.media?.kind
        if(kind==='image'||/\.(png|jpe?g|webp|gif)$/i.test(m.attachment||''))return `<img src="${url}" alt="${esc(m.attachment||'WhatsApp image')}" loading="lazy">`
        if(kind==='video')return `<video controls preload="metadata" src="${url}"></video>`
        if(kind==='audio'||kind==='voice')return `<audio controls preload="metadata" src="${url}"></audio>`
        return `<a href="${url}" target="_blank" rel="noopener noreferrer">Open attachment</a>`
    }
    function bubble(m,selected) {
        const ready=m.mediaStatus==='downloaded'||m.mediaStatus==='available'||m.mediaStatus==='cached'
        const media=m.attachment?`<div class="attachment"><strong>${esc(m.attachment)}</strong>
            ${ready?inlineMedia(m):btn('Load file','media',m.id)}</div>`:''
        return `<article id="msg-${esc(m.id)}" class="bubble ${m.sender==='You'?'outgoing':''} ${m.id===selected?'target-message':''}">
            <div class="bubble-label"><strong>${esc(m.sender)}</strong><small>${formatTime(timestamp(m))}</small></div>
            ${m.quoted?`<blockquote class="quoted-message">${esc(m.quoted)}</blockquote>`:''}
            <p>${esc(m.text)}</p>${media}
            <div class="inline-tools">${reactionChips(m)}
            ${btn('React','react',m.id,'quiet')}${btn('Reply','reply',m.id,'quiet')}</div></article>`
    }
    function chatMessages(chat) {
        const {message}=getRoute()
        if(threadPage.key!==getThreadKey(chat)||!threadPage.loaded)return empty('Loading messages…')
        const found=threadPage.ids.map(byId).filter(Boolean).sort(chronological)
        return found.map(m=>bubble(m,message)).join('')||empty(threadPage.error||'No messages to show.')
    }
    function getSelectedChat() {
        const {account,chat:id}=getRoute()
        return chats.find(c=>c.id===id&&(!account||c.account===account))||scoped(chats,account)[0]
    }
    function showChats() {
        const {account}=getRoute()
        const chat=getSelectedChat()
        if(membersFor!==chat?.id)membersFor=null
        return title('Chats','Browse conversations and read the latest messages.')+
            `<section class="panel chat-workspace ${membersFor?'with-members':''}"><aside class="chat-sidebar">
            ${panelHead('Conversations',account?esc(accountLabel(account))+' account':'All accounts')}${filterBar(queryBox('Find a conversation','chat-query',chatQuery,'Name or participant'))}
            <div id="chat-list" class="chat-list">${chatList(chat?.id)}</div></aside>
            <section class="thread" aria-label="Selected conversation">${chat?
                `<header class="thread-head"><div><h2>${esc(chat.name)}</h2><small>${esc(accountLabel(chat.account))} · ${chat.type==='Group'?'Group chat':'Direct chat'}</small></div>
                <div class="line">${chat.type==='Group'?btn(membersFor?'Hide members':'Show members','members',chat.id,'',`aria-controls="group-members" aria-expanded="${Boolean(membersFor)}"`):''}${iconLink('messages',ref(chat),'Stored messages','list')}</div></header>
                <div class="thread-tools">${queryBox('Search in conversation','thread-query',threadQuery,'Find in this chat')}${btn('Load older messages','older',chat.id)}</div>
                <div class="thread-body" id="thread-body">${chatMessages(chat)}</div>
                <form id="compose-form" data-id="${esc(chat.id)}" class="compose"><input type="hidden" name="reply"><label class="field">
                <span id="compose-label">Message</span><textarea name="message" maxlength="4096" required placeholder="Write a message" aria-label="Write a message"></textarea></label>
                <button class="primary" type="submit">Send</button></form>`:empty('Select a conversation.')}</section>${membersPanel(chat)}</section>`
    }
    function showContacts() {
        const {account}=getRoute()
        const rows=contacts.filter(c=>(!account||c[1]===account)&&filterText(filterQuery,c[2],c[3]))
        return title('Contacts','Find saved contacts and their conversations.',btn('＋ Add contact','add-contact','','primary'))+
            section(filterBar(accountFilter(account),queryBox('Search contacts','page-query',filterQuery,'Name or phone'))+
            grid(['Contact','Account','Phone','Media handling','Last message','Last received','Last sent','Actions'],rows.map(([id,ac,name,phone,media,lastMessage,lastReceived,lastSent])=>{
                const chat=chats.find(c=>c.account===ac&&c.type==='Direct'&&(c.id===id||c.name===name))
                const history=thread(chat)
                const latest=history.at(-1)
                const received=history.findLast(m=>m.sender===name)
                const sent=history.findLast(m=>m.sender==='You')
                const snippet=lastMessage||latest?.text||latest?.attachment||''
                const mediaSelect=`<select class="inline-select" data-contact-media="${esc(id)}" data-account="${esc(ac)}" aria-label="Media handling for ${esc(name)}">
                    ${['Always Download','Download on Request'].map(t=>`<option ${t===media?'selected':''}>${t}</option>`).join('')}</select>`
                return [`<strong>${esc(name)}</strong>`,esc(accountLabel(ac)),esc(phone),mediaSelect,
                    snippet?`<span class="contact-last-message" title="${esc(snippet)}">${esc(snippet)}</span>`:'—',
                    formatTime(lastReceived||timestamp(received),{alwaysDate:true}),formatTime(lastSent||timestamp(sent),{alwaysDate:true}),
                    `<div class="actions">${iconLink('messages',{account:ac,sender:id},'View messages from '+name,'list')}
                    ${chat?iconLink('chats',ref(chat),'View in chat'):''}</div>`]
            }),'No contacts match.'))
    }
    const rowMessageLink = (m,label) => {
        const chat=lookupChat(m.account,m.chatId)||currentChat(m.account,m.chat)
        return chat?iconLink('chats',ref(chat,m.id),label):''
    }
    const MESSAGE_PREVIEW_LIMIT = 500
    const truncateMessage = (value, limit = MESSAGE_PREVIEW_LIMIT) => {
        const chars = Array.from(String(value ?? ''))
        return chars.length <= limit ? chars.join('') : chars.slice(0, limit - 1).join('').trimEnd() + '…'
    }
    function messageListRows(){
        if(listPage.key!==getListKey()||!listPage.loaded)return empty('Loading messages…')
        const rows=listPage.ids.map(byId).filter(Boolean).sort((a,b)=>chronological(b,a))
        return grid(['Account','Conversation','Sender','Message','Reactions','Time','Actions'],rows.map(m=>{
            const fullText=String(m.text??'')
            const preview=truncateMessage(fullText)
            const messageCell=`<div class="message-cell"${preview!==fullText?` title="${esc(fullText)}"`:''}>${esc(preview)}${m.attachment?`<small>${esc(m.attachment)}</small>`:''}</div>`
            return [
                esc(accountLabel(m.account)),esc(m.chat),esc(m.sender),messageCell,
                `<div class="line">${reactionChips(m)}</div>`,formatTime(timestamp(m)),
                `<div class="actions">${rowMessageLink(m,'View in chat')}${m.attachment?btn('Media','media',m.id):''}</div>`
            ]
        }),listPage.error||'No messages match.')+(listPage.cursor?`<div class="filter-bar">${btn('Load more messages','list-more')}</div>`:'')
    }
    function showMessages() {
        const {account,chat,sender}=getRoute()
        const contact=contacts.find(row=>row[0]===sender&&(!account||row[1]===account))
        const senderLabel=contact?`<div class="active-filter"><span>Sender: <strong>${esc(contact[2])}</strong></span>
            ${iconLink('messages',{...(account?{account}:{}),...(chat?{chat}:{})},'Clear sender filter','x')}</div>`:''
        return title('Messages','Review stored messages, attachments and reactions.')+
            section(filterBar(accountFilter(account),queryBox('Search messages','page-query',filterQuery,'Text, sender, conversation or attachment'),senderLabel)+
                `<div id="message-results">${messageListRows()}</div>`)
    }
    function showOutbox() {
        const {account}=getRoute()
        const rows=scoped(outbox,account).filter(o=>filterText(filterQuery,o.text,o.chat,o.source,o.status))
        return title('Outbox','Messages dispatched through the console and automations.')+
            section(filterBar(accountFilter(account),queryBox('Search outbox','page-query',filterQuery,'Recipient, message, source or status'))+
            grid(['Account','Recipient','Message','Source','Status','Time','Actions'],rows.map(o=>[
                esc(accountLabel(o.account)),esc(lookupChat(o.account,o.chatId)?.name||o.chat),esc(o.text),esc(o.source),badge(o.status),esc(o.time),`<div class="actions">
                    ${(()=>{const c=lookupChat(o.account,o.chatId)||currentChat(o.account,o.chat);return c?iconLink('chats',ref(c,o.ref),'View in chat'):''})()}
                    ${o.status==='Queued'?btn('Cancel queued message','cancel-outbox',o.id):''}
                    ${['Queued','Uncertain','Failed','Cancelled'].includes(o.status)?btn('Delete outbox record','delete-outbox',o.id,'danger'):''}</div>`
            ]),'No outbound messages match.'))
    }
    function showActivity() {
        const {account,event=''}=getRoute()
        const events=[...new Set(activity.map(a=>a.event))].sort()
        const rows=scoped(activity,account).filter(a=>(!event||a.event===event)&&filterText(filterQuery,a.event,a.details,a.source,a.status))
        return title('Application activity','Review operations performed by the console, automations and sync service.')+
            section(filterBar(accountFilter(account),`<label class="field">Operation<select aria-label="Filter activity operation" data-filter="event">
                <option value="">All operations</option>${events.map(t=>`<option ${t===event?'selected':''}>${esc(t)}</option>`).join('')}</select></label>`,
                queryBox('Search activity','page-query',filterQuery,'Event, details or source'))+
            grid(['Account','Operation','Details','Source','Result','Time'],rows.map(a=>[
                esc(accountLabel(a.account)),`<strong>${esc(a.event)}</strong>`,esc(a.details),esc(a.source),badge(a.status),esc(a.time)
            ]),'No activity matches.'))
    }
    const filtersMarkup = () => `<div class="form-grid">
        <div class="field"><span>Chats</span><div class="line" id="chosen-chats"></div>${btn('Find chats','open-picker','chat')}
        <small>Find a conversation by name, then select one or more results. Leave empty to include all chats.</small></div>
        <div class="field"><span>Senders</span><div class="line" id="chosen-senders"></div>${btn('Find senders','open-picker','sender')}
        <small>Find a sender by name or number. Leave empty to include all senders.</small></div></div>
        <p class="muted filter-help">Selections match exact identities. Any selected chat and any selected sender can match. Both filters apply when both have selections.</p>`
    function pickerItems(field,account) {
        return field==='chat'?scoped(chats,account).map(c=>({id:c.id,name:c.name,subtitle:`${c.type} · ${c.id}`})):
            contacts.filter(c=>c[1]===account).map(([id,,name,phone])=>({id,name,subtitle:`${phone} · ${id}`}))
    }
    function initFilters(row) {
        const find=(field,id,name)=>pickerItems(field,row.account).find(o=>o.id===id||o.name===name)?.id
        selection={
            chat:new Set((row.chatIds||[find('chat',null,row.chat)]).filter(Boolean)),
            sender:new Set((row.senderIds||[find('sender',null,row.sender)]).filter(Boolean))
        }
        displayChips()
    }
    function displayChips() {
        const form=$('#receiver-form')
        if(!form)return
        const account=form.elements.account.value
        for(const field of ['chat','sender']){
            const valid=pickerItems(field,account)
            const container=$(field==='chat'?'#chosen-chats':'#chosen-senders')
            if(container)container.innerHTML=[...(selection[field]||[])].map(id=>{
                const choice=valid.find(o=>o.id===id)
                return choice?`<button type="button" class="chip" data-action="remove-filter" data-id="${esc(field+'|'+id)}" aria-label="Remove ${esc(choice.name)}">${esc(choice.name)} ×</button>`:''
            }).join('')||'<small>Any</small>'
        }
    }
    function openPicker(field) {
        pickerField=field
        const plural=field==='chat'?'chats':'senders'
        picker.innerHTML=dialogHead('picker',`Select ${plural}`,'Search, select multiple results, then choose Done.')+
            `<div class="dialog-body"><input class="search-input" id="picker-query" type="search" placeholder="${field==='chat'?'Conversation name':'Name or phone number'}" aria-label="Find ${plural}" autofocus>
            <div id="picker-results" class="picker-results"></div></div><footer class="dialog-foot">${btn('Done','close','picker','primary')}</footer>`
        picker.showModal()
        updatePicker()
    }
    function updatePicker() {
        const val=$('#picker-query').value, account=$('#receiver-form').elements.account.value
        const results=pickerItems(pickerField,account).filter(o=>filterText(val,o.name,o.subtitle))
        $('#picker-results').innerHTML=results.map(o=>`<label class="check picker-row">
            <input type="checkbox" data-pick="${esc(o.id)}" ${selection[pickerField].has(o.id)?'checked':''}>
            <span><strong>${esc(o.name)}</strong><small>${esc(o.subtitle)}</small></span></label>`).join('')||empty('No matching records.')
    }
    function afterRender(page) {
        if(page==='messages'){void loadList();return}
        if(page!=='chats')return
        const chat=getSelectedChat()
        if(!chat)return
        const target=getRoute().message
        if(target&&!threadPage.ids.includes(target)&&!threadPage.loading){
            void loadContext(chat,target)
            return
        }
        if(threadPage.key===getThreadKey(chat)&&threadPage.loaded)positionThread()
        else void loadThread(chat)
    }
    async function loadContext(chat,message){
        if(!chat)return
        const state=threadPage={key:getThreadKey(chat),ids:[],cursor:null,loaded:false,loading:true}
        try{
            const result=await api.get('/context',{ref:message})
            if(threadPage!==state||getRoute().page!=='chats'||getRoute().message!==message)return
            state.ids=mergeMessages(result.messages||[]).map(m=>m.id)
            state.loaded=true
            if($('#thread-body'))$('#thread-body').innerHTML=chatMessages(chat)
            positionThread()
        }catch(error){
            if(threadPage===state){state.loaded=true;state.error=error.message;if($('#thread-body'))$('#thread-body').innerHTML=empty(error.message)}
        }finally{state.loading=false}
    }
    function showMessageFromSearch(id) {
        const m=byId(id)
        if(!m)return
        let chat=lookupChat(m.account,m.chatId)||currentChat(m.account,m.chat)
        if(!chat&&m.chatId){
            chat={id:m.chatId,account:m.account,name:m.chat||m.chatId,type:m.chatId.endsWith('@g.us')?'Group':'Direct'}
            chats.push(chat)
        }
        if(chat)setPage('chats',ref(chat,id))
    }
    function openContactForm() {
        editor.innerHTML=dialogHead('editor','Add contact','Add a contact to a linked account.')+
            `<form id="contact-form"><div class="dialog-body form-grid">
            <label class="field">Name<input name="name" required ></label>
            <label class="field">Phone<input name="phone" type="tel" required ></label>
            <label class="field">Account<select name="account">${accountOptions(getRoute().account)}</select></label>
            <label class="field">Media handling<select name="media"><option>Always Download</option><option selected>Download on Request</option></select></label></div>
            ${dialogFoot('editor','<button class="primary" type="submit">Save contact</button>')}</form>`
        editor.showModal()
    }
    async function showMedia(id) {
        const m=byId(id)
        if(!m?.attachment)return
        if(!['downloaded','available','cached'].includes(m.mediaStatus)){
            if(!await perform('media.download',{ref:m.ref}))return
            m.mediaStatus='downloaded'
        }
        detail.innerHTML=dialogHead('detail',esc(m.attachment),'WhatsApp attachment')+
            `<div class="dialog-body">${inlineMedia(m)}</div>`
        detail.showModal()
    }
    function react(id) {
        const m=messages.find(x=>x.id===id)
        detail.innerHTML=dialogHead('detail','React to message',esc(m.text))+
            `<div class="dialog-body line">${['👍','❤️','✅','🎉'].map(emoji=>btn(emoji,'save-reaction',`${id}|${emoji}`)).join('')}${btn('Remove my reaction','save-reaction',`${id}|`)}</div>`
        detail.showModal()
    }
    function showReactions(id) {
        const m=messages.find(x=>x.id===id)
        detail.innerHTML=dialogHead('detail','Message reactions',esc(m.text))+
            `<div class="dialog-body">${grid(['Sender','Reaction'],(m.reactions||[]).map(r=>[esc(r.sender),esc(r.emoji)]),'No reactions.')}</div>`
        detail.showModal()
    }
    function deleteAccount(id) {
        const a=accounts.find(item=>item.id===id)
        detail.innerHTML=dialogHead('detail',`Delete ${esc(a.name)}?`,'This removes the local account, its chats, and all stored messages.')+
            dialogFoot('detail',btn('Delete account','confirm-delete',id,'danger'))
        detail.showModal()
    }
    const removeWhere = (items,match) => {
        for(let i=items.length-1;i>=0;i--)if(match(items[i]))items.splice(i,1)
    }
function outboxChange(id,mode) {
    const item=outbox.find(row=>row.id===id)
    if(!item||!['Queued','Uncertain','Failed','Cancelled'].includes(item.status))return
    if(mode==='cancel'&&item.status!=='Queued')return
    const cancel=mode==='cancel'
    detail.innerHTML=dialogHead('detail',cancel?'Cancel queued message?':'Delete outbox record?',
        cancel?'The queued message will stay in Outbox as cancelled.':'This removes the local outbox record. It does not delete a message from WhatsApp.')+
        dialogFoot('detail',`<button type="button" class="danger" data-action="${cancel?'confirm-cancel-outbox':'confirm-delete-outbox'}" data-id="${esc(id)}">${cancel?'Cancel message':'Delete record'}</button>`)
    detail.showModal()
}
    async function chooseAction(action,id) {
        switch(action){
            case 'open-picker':openPicker(id);return true
            case 'remove-filter':{
                const split=id.indexOf('|'),field=id.slice(0,split),key=id.slice(split+1)
                selection[field].delete(key);displayChips();return true
            }
            case 'list-more':await loadList({more:true});return true
            case 'members':await toggleMembers(id);return true
            case 'media':await showMedia(id);return true
            case 'reactions':showReactions(id);return true
            case 'react':react(id);return true
            case 'save-reaction':{
                const split=id.lastIndexOf('|'),m=byId(id.slice(0,split)),emoji=id.slice(split+1)
                if(!m)return true
                const response=await perform('message.react',{accountId:m.account,ref:m.ref,emoji,requestId:requestId()})
                if(response){
                    detail.close()
                    if(response.result?.status==='uncertain')toast('Reaction delivery is uncertain. Check the outbox before trying again.')
                    else toast('Reaction sent.')
                    if(getRoute().page==='chats')await loadThread(getSelectedChat(),{reset:true})
                    else await loadList({reset:true})
                }
                return true
            }
            case 'reply':{
                const m=messages.find(x=>x.id===id), form=$('#compose-form')
                if(!form)return true
                form.elements.reply.value=m.id
                $('#compose-label').textContent=`Replying to ${m.sender}`
                form.elements.message.focus()
                return true
            }
            case 'older':{
                const chat=getSelectedChat()
                if(!chat)return true
                if(threadPage.cursor){await loadThread(chat,{more:true});return true}
                if(await perform('message.history',{accountId:chat.account,chatId:chat.id})){
                    toast('Older history requested from your linked device.')
                    setTimeout(()=>{if(getRoute().page==='chats'&&getSelectedChat()?.id===chat.id)void loadThread(chat,{reset:true})},1800)
                }
                return true
            }
            case 'cancel-outbox':outboxChange(id,'cancel');return true
            case 'delete-outbox':outboxChange(id,'delete');return true
            case 'confirm-cancel-outbox':
            case 'confirm-delete-outbox':{
                const item=outbox.find(row=>row.id===id)
                if(item&&await perform(action==='confirm-cancel-outbox'?'outbox.cancel':'outbox.delete',{accountId:item.account,id})){
                    detail.close();await refresh()
                }
                return true
            }
            case 'delete-account':
                document.getElementById('account-menu-'+id)?.hidePopover()
                deleteAccount(id);return true
            case 'confirm-delete':{
                if(await perform('account.delete',{accountId:id})){detail.close();await refresh()}
                return true
            }
            case 'reconnect':{
                if(await perform('account.reconnect',{accountId:id})){await refresh();toast('Reconnect requested.')}
                return true
            }
            case 'sync-account':{
                if(syncingAccounts.has(id))return true
                syncingAccounts.add(id)
                toast('Syncing WhatsApp contacts…')
                render()
                try{
                    if(await perform('account.sync',{accountId:id})){
                        for(const [key,row] of discoveredContacts)if(row[1]===id)discoveredContacts.delete(key)
                        if(await refresh({redraw:false}))toast('WhatsApp contacts synced.')
                    }
                }finally{
                    syncingAccounts.delete(id)
                    render()
                }
                return true
            }
            case 'add-contact':openContactForm();return true
            default:return false
        }
    }
    async function submit(form) {
        const data=new FormData(form)
        if(form.id==='contact-form'){
            const name=data.get('name').trim(),phone=data.get('phone').trim()
            if(!name||!phone){toast('Enter a contact name and phone.');return true}
            if(await perform('contact.save',{accountId:data.get('account'),name,phone,mediaHandling:data.get('media')})){
                editor.close();await refresh()
            }
            return true
        }
        if(form.id==='compose-form'){
            const text=data.get('message').trim(),chat=getSelectedChat()
            if(!text||!chat)return true
            const sendButton=form.querySelector('[type=submit]')
            sendButton.disabled=true
            try{
                const response=await perform('message.send',{accountId:chat.account,chatId:chat.id,text,
                    replyRef:data.get('reply')||undefined,requestId:requestId()})
                if(response){
                    form.reset()
                    if($('#compose-label'))$('#compose-label').textContent='Message'
                    if(response.result?.status==='uncertain')toast('Delivery is uncertain. Check the outbox before trying again.')
                    else toast('Message sent.')
                    await refresh({redraw:false})
                    if(getRoute().page==='chats'&&getSelectedChat()?.id===chat.id)setPage('chats',{account:chat.account,chat:chat.id})
                    resetThread()
                    if(getRoute().page==='chats')await loadThread(getSelectedChat(),{reset:true})
                }
            }finally{sendButton.disabled=false}
            return true
        }
        return false
    }
    function change(target) {
        if(target.matches('[data-filter]')){
            const {page,account,chat,event,sender,connection,status}=getRoute()
            const key=target.dataset.filter
            const params={account,chat,event,sender,connection,status}
            params[key]=target.value
            if(key==='account'){delete params.chat;delete params.sender;chatQuery='';threadQuery=''}
            setPage(page||'accounts',params);return true
        }
        if(target.dataset.contactMedia){
            const accountId=target.dataset.account
            const id=target.dataset.contactMedia
            const contact=contacts.find(row=>row[0]===id&&row[1]===accountId)
            const mediaHandling=target.value
            target.disabled=true
            void perform('contact.save',{accountId,id,mediaHandling}).then(result=>{
                target.disabled=false
                if(!result&&contact)target.value=contact[4]
                if(result&&contact){contact[4]=mediaHandling;toast('Media handling updated.')}
            })
            return true
        }
        if(target.dataset.pick){
            const selected=selection[pickerField]
            if(target.checked)selected.add(target.dataset.pick)
            else selected.delete(target.dataset.pick)
            displayChips();return true
        }
        if(target.name==='account'&&target.form?.id==='receiver-form'){selection={chat:new Set(),sender:new Set()};displayChips()}
        return false
    }
    function extendedSearch(view,kind,q,accountId,stillCurrent,redraw) {
        clearTimeout(searchTimers.get(view))
        searchControllers.get(view)?.abort()
        if(!q.trim())return
        searchTimers.set(view,setTimeout(async()=>{
            const controller=new AbortController()
            searchControllers.set(view,controller)
            try{
                const result=await api.get('/'+kind,{accountId,q},controller.signal)
                if(!stillCurrent()||controller.signal.aborted)return
                const isChat=kind==='chats'
                const extra=isChat?discoveredChats:discoveredContacts
                const rows=isChat?chats:contacts
                const key=isChat?row=>JSON.stringify([row.account,row.id]):row=>JSON.stringify([row[1],row[0]])
                for(const item of result[kind]||[]){
                    const row=(isChat?chatRow:contactRow)(item)
                    extra.set(key(row),row)
                }
                while(extra.size>1000)extra.delete(extra.keys().next().value)
                carry(rows,extra,key)
                redraw()
            }catch(error){if(error.name!=='AbortError'&&stillCurrent())toast(error.message)}
        },200))
    }
    function input(target) {
        if(target.id==='picker-query'){
            updatePicker()
            const query=target.value, field=pickerField, accountId=$('#receiver-form').elements.account.value
            extendedSearch('picker',field==='chat'?'chats':'contacts',query,accountId,
                ()=>picker.open&&pickerField===field&&$('#picker-query')?.value===query&&$('#receiver-form')?.elements.account.value===accountId,updatePicker)
            return true
        }
        if(target.id==='chat-query'){
            const query=chatQuery=target.value, accountId=getRoute().account
            const redraw=()=>{$('#chat-list').innerHTML=chatList(getSelectedChat()?.id)}
            redraw()
            extendedSearch('chats','chats',query,accountId,()=>getRoute().page==='chats'&&getRoute().account===accountId&&chatQuery===query,redraw)
            return true
        }
        if(target.id==='thread-query'){threadQuery=target.value;clearTimeout(threadSearchTimer);threadSearchTimer=setTimeout(()=>{if(getRoute().page==='chats')void loadThread(getSelectedChat(),{reset:true})},200);return true}
        if(target.id==='page-query'){
            filterQuery=target.value
            const caret=target.selectionStart
            if(getRoute().page==='messages'){clearTimeout(threadSearchTimer);threadSearchTimer=setTimeout(()=>{if(getRoute().page==='messages')void loadList({reset:true})},200);return true}
            const redraw=()=>{render();const restored=$('#page-query');restored.focus();if(caret!==null)restored.setSelectionRange(caret,caret)}
            redraw()
            if(getRoute().page==='contacts'){
                const accountId=getRoute().account,q=filterQuery
                extendedSearch('contacts','contacts',q,accountId,()=>getRoute().page==='contacts'&&getRoute().account===accountId&&filterQuery===q,redraw)
            }
            return true
        }
        return false
    }
    async function syncPage(page){
        if((getRoute().page||'accounts')!==page)return
        if(page==='accounts'){
            for(const cell of document.querySelectorAll('[data-unread-account]')){
                const account=accounts.find(a=>a.id===cell.dataset.unreadAccount)
                if(account)cell.textContent=account.unreadCount??0
            }
        }
        if(document.querySelector('dialog[open], :popover-open')||
            document.activeElement?.matches('input,textarea,select,button,a'))return
        if(page==='chats'){
            const chat=getSelectedChat(), body=$('#thread-body')
            if($('#chat-list'))$('#chat-list').innerHTML=chatList(chat?.id)
            if(body&&!threadQuery&&!getRoute().message&&!threadPage.loading&&threadPage.ids.length<=50&&
                body.scrollHeight-body.scrollTop-body.clientHeight<35)await loadThread(chat,{reset:true})
        }else if(page==='messages'){
            if(listPage.ids.length<=50)await loadList({reset:true})
        }else render()
    }
    return { pages:{accounts:showAccounts,chats:showChats,contacts:showContacts,messages:showMessages,outbox:showOutbox,activity:showActivity},
        filtersMarkup,initFilters,selectedFilters:()=>({chatIds:[...selection.chat],senderIds:[...selection.sender]}),
        afterRender,showMessageFromSearch,chooseAction,submit,change,input,hydrate,syncPage,
        resetQueries:()=>{filterQuery='';chatQuery='';threadQuery='';membersFor=null;resetThread();resetList()}
    }
}
