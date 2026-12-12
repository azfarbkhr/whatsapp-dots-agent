window.createWorkspace = ({ $, accounts, messages, esc, btn, badge, table, title, panelHead, dialogHead, dialogFoot, toast, editor, detail, setPage, getRoute, render, accountOptions, recordEvent, icon, sampleTimestamp }) => {
    const picker = $('#picker')
    const contacts = [
        ['CT-01','Work','Omar Saleem','+92 ••• ••• 0930','Always Download'],
        ['CT-02','Work','Zara Ali','+92 ••• ••• 1271','Always Download'],
        ['CT-03','Support','Mariam Khan','+92 ••• ••• 0780','Always Download'],
        ['CT-04','Support','Hassan Raza','+92 ••• ••• 9376','Download on Request'],
        ['CT-05','Personal','Sara Ahmed','+92 ••• ••• 1671','Always Download'],
        ['CT-06','Work','Bilal Noor','+92 ••• ••• 1882','Download on Request'],
    ]
    const chats = [
        { id:'CH-01',account:'Work',name:'Launch Planning',type:'Group',members:['Omar Saleem','Zara Ali','Bilal Noor'] },
        { id:'CH-02',account:'Work',name:'Customer Updates',type:'Group',members:['Zara Ali','Omar Saleem'] },
        { id:'CH-03',account:'Support',name:'Support Inbox',type:'Group',members:['Mariam Khan','Hassan Raza'] },
        { id:'CH-04',account:'Personal',name:'Weekend Plans',type:'Group',members:['Sara Ahmed'] },
        { id:'CH-05',account:'Work',name:'Omar Saleem',type:'Direct',members:['Omar Saleem'] },
        { id:'CH-06',account:'Work',name:'Zara Ali',type:'Direct',members:['Zara Ali'] },
        { id:'CH-07',account:'Personal',name:'Sara Ahmed',type:'Direct',members:['Sara Ahmed'] },
    ]
    messages.unshift(
        {id:'MSG-07',account:'Work',chat:'Launch Planning',sender:'Omar Saleem',time:'9:12 AM',text:'I finished the partner checklist and added the release owners.',older:true},
        {id:'MSG-08',account:'Work',chat:'Launch Planning',sender:'You',time:'9:18 AM',text:'Thanks. I’ll send the QA summary once the dashboard checks finish.',older:true})
    messages.push(
        {id:'MSG-09',account:'Work',chat:'Launch Planning',sender:'Zara Ali',time:'10:40 AM',text:'Here’s the QA summary for today’s review.',attachment:'Launch QA summary.png',reactions:[{emoji:'👍',sender:'Omar Saleem'},{emoji:'👍',sender:'You'}]},
        {id:'MSG-10',account:'Work',chat:'Launch Planning',sender:'You',time:'10:44 AM',text:'Thanks, I’ll add this to the Friday review.',reactions:[{emoji:'✅',sender:'Zara Ali'}]},
        {id:'MSG-11',account:'Work',chat:'Omar Saleem',sender:'Omar Saleem',time:'11:38 AM',text:'The release checklist is ready for the next review.'},
        {id:'MSG-12',account:'Support',chat:'Support Inbox',sender:'You',time:'11:45 AM',text:'I sent the September invoice copy to the customer.',attachment:'Invoice Sep.pdf'},
        {id:'MSG-13',account:'Support',chat:'Support Inbox',sender:'Mariam Khan',time:'4:09 PM',timestamp:'2026-12-11T16:09:00+05:00',text:'Could you confirm the billing contact for this renewal?',older:true},
        {id:'MSG-14',account:'Work',chat:'Omar Saleem',sender:'You',time:'2:18 PM',timestamp:'2026-12-11T14:18:00+05:00',text:'Please send over the updated release checklist when it is ready.'},
        {id:'MSG-15',account:'Work',chat:'Zara Ali',sender:'Zara Ali',time:'9:34 AM',timestamp:'2026-11-21T09:34:00+05:00',text:'I’ve shared the November QA notes with the team.'},
        {id:'MSG-16',account:'Personal',chat:'Sara Ahmed',sender:'Sara Ahmed',time:'6:15 PM',timestamp:'2026-12-11T18:15:00+05:00',text:'Saturday afternoon works for me.'},
        {id:'MSG-17',account:'Personal',chat:'Sara Ahmed',sender:'You',time:'5:45 PM',timestamp:'2026-11-30T17:45:00+05:00',text:'Let me know when you are free next month.'})
    const outbox = [
        {id:'OUT-022',account:'Work',chat:'Launch Planning',text:'Here is the draft partner announcement.',source:'Console',status:'Queued',time:'Today, 11:52 AM'},
        {id:'OUT-021',account:'Support',chat:'Support Inbox',text:'I sent the September invoice copy to the customer.',source:'Console',status:'Sent',time:'Today, 11:45 AM',ref:'MSG-12'},
        {id:'OUT-020',account:'Work',chat:'Launch Planning',text:'Thanks, I’ll add this to the Friday review.',source:'Console',status:'Delivered',time:'Today, 10:44 AM',ref:'MSG-10'},
        {id:'OUT-019',account:'Support',chat:'Support Inbox',text:'Your invoice copy is ready.',source:'Automation',status:'Uncertain',time:'Today, 10:38 AM'},
        {id:'OUT-018',account:'Work',chat:'Launch Planning',text:'Thanks. I’ll send the QA summary once the dashboard checks finish.',source:'Console',status:'Delivered',time:'Today, 9:18 AM',ref:'MSG-08'},
    ]
    const activity = [
        {id:'ACT-048',account:'Support',event:'Send completed',details:'Support Inbox · September invoice copy',source:'Console',status:'Completed',time:'Today, 11:45 AM'},
        {id:'ACT-047',account:'Work',event:'History indexed',details:'Stored 128 messages · Launch Planning',source:'Sync service',status:'Completed',time:'Today, 11:40 AM'},
        {id:'ACT-046',account:'Work',event:'Message indexed',details:'Omar Saleem · Release checklist',source:'Sync service',status:'Completed',time:'Today, 11:38 AM'},
        {id:'ACT-045',account:'Work',event:'Send completed',details:'Launch Planning · Friday review',source:'Console',status:'Completed',time:'Today, 10:44 AM'},
        {id:'ACT-044',account:'Work',event:'Media loaded',details:'Launch QA summary.png',source:'Console',status:'Completed',time:'Today, 10:40 AM'},
        {id:'ACT-043',account:'Personal',event:'Account added',details:'Personal WhatsApp account',source:'Console',status:'Completed',time:'Yesterday, 3:05 PM'},
    ]
    let seq=100, backfill=new Set(), revealed=new Set(), filterQuery='', chatQuery='', threadQuery='', membersFor=null
    let selection = {}, pickerField = null
    const nextId = (prefix) => `${prefix}-${++seq}`
    const scoped = (rows,account) => rows.filter(x=>!account||x.account===account)
    const currentChat = (account,name) => chats.find(c=>c.account===account&&c.name===name)
    const timeZone='Asia/Karachi'
    const dayKey=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'})
    const dateLabel=new Intl.DateTimeFormat('en-GB',{timeZone,day:'numeric',month:'short',year:'numeric'})
    const clockLabel=new Intl.DateTimeFormat('en-US',{timeZone,hour:'numeric',minute:'2-digit'})
    const timestamp = (message) => message?.timestamp||sampleTimestamp(message?.time)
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
    const thread = (chat) => messages.filter(m=>chat&&m.account===chat.account&&m.chat===chat.name).sort(chronological)
    const accountFilter = (value) => `<label class="field">Account<select data-filter="account" aria-label="Filter by account">${accountOptions(value,true)}</select></label>`
    const filterBar = (...controls) => `<div class="filter-bar">${controls.join('')}</div>`
    const queryBox = (label,id,value='',placeholder='') => `<label class="field">${label}<input type="search" id="${id}" value="${esc(value)}" placeholder="${placeholder}"></label>`
    const link = (page,params,label,style='text-link') => `<a class="${style}" href="#${page}${Object.keys(params).length?'?'+new URLSearchParams(params):''}">${esc(label)}</a>`
    const iconLink = (page,params,label,symbol='arrow-up-right') => `<a class="button-link icon-action" aria-label="${esc(label)}" title="${esc(label)}" href="#${page}?${new URLSearchParams(params)}">${icon(symbol)}</a>`
    const empty = (label) => `<div class="empty">${esc(label)}</div>`
    const section = (content) => `<section class="panel">${content}</section>`
    const grid = (headers,rows,fallback) => rows.length?table(headers,rows):empty(fallback)
    const withActivity = (account,event,details,source='Console',status='Completed') =>
        activity.unshift({id:nextId('ACT'),account,event,details,source,status,time:'Just now'})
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
        ${destinations.map(([page,label,symbol])=>`<a href="#${page}?${new URLSearchParams({account:account.name})}">${icon(symbol)}<span>${label}</span></a>`).join('')}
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
        return title('Accounts','Manage WhatsApp accounts and open their conversations.',btn('＋ Add account','add-account','','primary'))+
            section(grid(['Account','Number','Connection','Last sync','Unread messages','Actions'],accounts.map(a=>[
                esc(a.id),`<strong>${link('chats',{account:a.name},a.name)}</strong>`,esc(a.phone),badge(a.status),formatTime(a.lastSync,{alwaysDate:true}),a.unreadCount??0,
                `<div class="actions">${iconLink('chats',{account:a.name},'View chats','messages-square')}${iconLink('contacts',{account:a.name},'View contacts','contact')}
                    ${accountMenu(a)}</div>`
            ]),'No accounts. Add an account to get started.'))
    }
    function chatList(selected) {
        const {account}=getRoute()
        return chats.filter(c=>(!account||c.account===account)&&filterText(chatQuery,c.name,c.account,c.members.join(' '))).map(c=>{
            const items=thread(c)
            const last=items.at(-1)
            return `<a class="chat-row" href="#chats?${new URLSearchParams({...(account?{account}:{}),chat:c.id})}" ${c.id===selected?'aria-current="true"':''}>
                <span class="row-id">${c.id}</span><span class="chat-summary"><strong>${esc(c.name)}</strong>
                <small>${esc(c.account)} · ${c.type} · ${items.length} stored</small><span class="last-line">${esc(last?.text||'No stored messages')}</span></span>
                <small class="chat-time">${last?formatTime(timestamp(last),{stack:true}):''}</small></a>`
        }).join('')||empty('No conversations match.')
    }
function reactionChips(m) {
    const counts = new Map()
    for(const {emoji} of m.reactions||[])counts.set(emoji,(counts.get(emoji)||0)+1)
    return [...counts].map(([emoji,n])=>`<button class="reaction-chip" type="button" data-action="reactions" data-id="${esc(m.id)}"
        aria-label="${esc(emoji)} ${n} ${n===1?'reaction':'reactions'}, view senders"><span aria-hidden="true">${esc(emoji)}</span><span>${n}</span></button>`).join('')
}
function membersPanel(chat) {
    if(chat?.type!=='Group')return ''
    return `<aside id="group-members" class="members-panel" aria-label="Group members" ${membersFor===chat.id?'':'hidden'}>
        ${panelHead('Members',`${chat.members.length} in ${esc(chat.name)}`,btn('Hide members','members',chat.id,'quiet'))}
        <div class="member-list">${chat.members.map((name,i)=>{
            const c=contacts.find(row=>row[1]===chat.account&&row[2]===name)
            return `<div class="member-row"><span class="row-id">${c?esc(c[0]):i+1}</span>
            <span><strong>${esc(name)}</strong><small>${i===0?'Admin':'Member'}</small></span>
            ${c?iconLink('messages',{account:chat.account,sender:c[0]},'Messages from '+name,'arrow-up-right'):''}</div>`
        }).join('')}</div></aside>`
}
function toggleMembers(id) {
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
}
    function bubble(m,selected) {
        const media=m.attachment?`<div class="attachment"><strong>${esc(m.attachment)}</strong>
            ${revealed.has(m.id)&&m.attachment.endsWith('.png')?`<img src="sample-attachment.png" alt="Sample launch QA summary" width="280" height="134">`:''}
            ${btn(revealed.has(m.id)?'Open sample file':m.attachment.endsWith('.png')?'Load image':'Load file','media',m.id)}</div>`:''
        return `<article id="msg-${esc(m.id)}" class="bubble ${m.sender==='You'?'outgoing':''} ${m.id===selected?'target-message':''}">
            <div class="bubble-label"><strong>${esc(m.sender)}</strong><small>${formatTime(timestamp(m))}</small></div>
            ${m.quoted?`<blockquote class="quoted-message">${esc(m.quoted)}</blockquote>`:''}
            <p>${esc(m.text)}</p>${media}
            <div class="inline-tools">${reactionChips(m)}
            ${btn('React','react',m.id,'quiet')}${btn('Reply','reply',m.id,'quiet')}</div></article>`
    }
    function chatMessages(chat) {
        const {message}=getRoute()
        const found=thread(chat).filter(m=>(backfill.has(chat.id)||!m.older||m.id===message)&&filterText(threadQuery,m.text,m.sender,m.attachment))
        return found.map(m=>bubble(m,message)).join('')||empty('No messages to show.')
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
            ${panelHead('Conversations',account?esc(account)+' account':'All accounts')}${filterBar(queryBox('Find a conversation','chat-query',chatQuery,'Name or participant'))}
            <div id="chat-list" class="chat-list">${chatList(chat?.id)}</div></aside>
            <section class="thread" aria-label="Selected conversation">${chat?
                `<header class="thread-head"><div><h2>${esc(chat.name)}</h2><small>${esc(chat.account)} · ${chat.type==='Group'?`${chat.members.length} sample members`:'Direct chat'}</small></div>
                <div class="line">${chat.type==='Group'?btn(membersFor?'Hide members':'Show members','members',chat.id,'',`aria-controls="group-members" aria-expanded="${Boolean(membersFor)}"`):''}${iconLink('messages',ref(chat),'Stored messages','list')}</div></header>
                <div class="thread-tools">${queryBox('Search in conversation','thread-query',threadQuery,'Find in this chat')}${btn('Load older messages','older',chat.id)}</div>
                <div class="thread-body" id="thread-body">${chatMessages(chat)}</div>
                <form id="compose-form" data-id="${chat.id}" class="compose"><input type="hidden" name="reply"><label class="field">
                <span id="compose-label">Message</span><textarea name="message" maxlength="4096" required placeholder="Write a message" aria-label="Write a message"></textarea></label>
                <button class="primary" type="submit">Send</button></form>`:empty('Select a conversation.')}</section>${membersPanel(chat)}</section>`
    }
    function showContacts() {
        const {account}=getRoute()
        const rows=contacts.filter(c=>(!account||c[1]===account)&&filterText(filterQuery,c[2],c[3]))
        return title('Contacts','Find saved contacts and their conversations.',btn('＋ Add contact','add-contact','','primary'))+
            section(filterBar(accountFilter(account),queryBox('Search contacts','page-query',filterQuery,'Name or phone'))+
            grid(['Contact','Account','Phone','Media handling','Last message','Last received','Last sent','Actions'],rows.map(([id,ac,name,phone,media])=>{
                const chat=chats.find(c=>c.account===ac&&c.type==='Direct'&&c.members.includes(name))
                const history=thread(chat)
                const latest=history.at(-1)
                const received=history.findLast(m=>m.sender===name)
                const sent=history.findLast(m=>m.sender==='You')
                const snippet=latest?.text||latest?.attachment||''
                const mediaSelect=`<select class="inline-select" data-contact-media="${esc(id)}" aria-label="Media handling for ${esc(name)}">
                    ${['Always Download','Download on Request'].map(t=>`<option ${t===media?'selected':''}>${t}</option>`).join('')}</select>`
                return [esc(id),`<strong>${esc(name)}</strong>`,esc(ac),esc(phone),mediaSelect,
                    snippet?`<span class="contact-last-message" title="${esc(snippet)}">${esc(snippet)}</span>`:'—',
                    formatTime(timestamp(received),{alwaysDate:true}),formatTime(timestamp(sent),{alwaysDate:true}),
                    `<div class="actions">${iconLink('messages',{account:ac,sender:id},'View messages from '+name,'list')}
                    ${chat?iconLink('chats',ref(chat),'View in chat'):''}</div>`]
            }),'No contacts match.'))
    }
    const rowMessageLink = (m,label) => {
        const chat=currentChat(m.account,m.chat)
        return chat?iconLink('chats',ref(chat,m.id),label):''
    }
    function showMessages() {
        const {account,chat,sender}=getRoute()
        const contact=contacts.find(row=>row[0]===sender)
        const senderLabel=contact?`<div class="active-filter"><span>Sender: <strong>${esc(contact[2])}</strong></span>
            ${iconLink('messages',{...(account?{account}:{}),...(chat?{chat}:{})},'Clear sender filter','x')}</div>`:''
        const rows=scoped(messages,account).filter(m=>(!sender||(contact&&m.account===contact[1]&&m.sender===contact[2]))&&(!chat||currentChat(m.account,m.chat)?.id===chat)&&filterText(filterQuery,m.text,m.sender,m.chat,m.attachment)).sort((a,b)=>chronological(b,a))
        return title('Messages','Review stored messages, attachments and reactions.')+
            section(filterBar(accountFilter(account),queryBox('Search messages','page-query',filterQuery,'Text, sender, conversation or attachment'),senderLabel)+
            grid(['Account','Conversation','Sender','Message','Reactions','Time','Actions'],rows.map(m=>[
                esc(m.id),esc(m.account),esc(m.chat),esc(m.sender),`${esc(m.text)}${m.attachment?`<small>${esc(m.attachment)}</small>`:''}`,`<div class="line">${reactionChips(m)}</div>`,formatTime(timestamp(m)),
                `<div class="actions">${rowMessageLink(m,'View in chat')}${m.attachment?btn('Media','media',m.id):''}</div>`
            ]),'No messages match.'))
    }
    function showOutbox() {
        const {account}=getRoute()
        const rows=scoped(outbox,account).filter(o=>filterText(filterQuery,o.text,o.chat,o.source,o.status))
        return title('Outbox','Messages dispatched through the console and automations.')+
            section(filterBar(accountFilter(account),queryBox('Search outbox','page-query',filterQuery,'Recipient, message, source or status'))+
            grid(['Account','Recipient','Message','Source','Status','Time','Actions'],rows.map(o=>[
                esc(o.id),esc(o.account),esc(o.chat),esc(o.text),esc(o.source),badge(o.status),esc(o.time),`<div class="actions">
                    ${(()=>{const c=currentChat(o.account,o.chat);return c?iconLink('chats',ref(c,o.ref),'View in chat'):''})()}
                    ${['Queued','Pending','Scheduled'].includes(o.status)?btn('Cancel queued message','cancel-outbox',o.id):''}
                    ${!['Sent','Delivered'].includes(o.status)?btn('Delete outbox record','delete-outbox',o.id,'danger'):''}</div>`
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
                esc(a.id),esc(a.account),`<strong>${esc(a.event)}</strong>`,esc(a.details),esc(a.source),badge(a.status),esc(a.time)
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
                return choice?`<button type="button" class="chip" data-action="remove-filter" data-id="${field}:${id}" aria-label="Remove ${esc(choice.name)}">${esc(choice.name)} ×</button>`:''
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
            <input type="checkbox" data-pick="${o.id}" ${selection[pickerField].has(o.id)?'checked':''}>
            <span><strong>${esc(o.name)}</strong><small>${esc(o.subtitle)}</small></span></label>`).join('')||empty('No matching records.')
    }
    function afterRender(page) {
        if(page!=='chats')return
        const {message}=getRoute()
        const panel=$('#thread-body')
        if(!panel)return
        if(message&&document.getElementById('msg-'+message))document.getElementById('msg-'+message).scrollIntoView({block:'center'})
        else panel.scrollTop=panel.scrollHeight
    }
    function showMessageFromSearch(id) {
        const m=messages.find(item=>item.id===id)
        const chat=m&&currentChat(m.account,m.chat)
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
    function showMedia(id) {
        const m=messages.find(item=>item.id===id)
        if(!m?.attachment)return
        if(getRoute().page==='chats'&&m.attachment.endsWith('.png')&&!revealed.has(id)){
            revealed.add(id)
            const panel=$('#thread-body')
            const previous=panel.scrollTop
            panel.innerHTML=chatMessages(getSelectedChat())
            panel.scrollTop=previous
            document.getElementById('msg-'+id)?.scrollIntoView({block:'nearest'})
            withActivity(m.account,'Media loaded',m.attachment)
            return
        }
        detail.innerHTML=dialogHead('detail',esc(m.attachment),'Sample attachment')+`<div class="dialog-body">${m.attachment.endsWith('.png')?
            '<img class="image-preview" src="sample-attachment.png" alt="Launch QA summary showing 24 checks passed, 2 in review">':
            '<article class="mock-file"><h3>September invoice</h3><p>Example customer · Sample PDF preview</p><p>Invoice #INV-1048</p></article>'}</div>`
        detail.showModal()
        withActivity(m.account,'Media loaded',m.attachment)
    }
    function react(id) {
        const m=messages.find(x=>x.id===id)
        detail.innerHTML=dialogHead('detail','React to message',esc(m.text))+
            `<div class="dialog-body line">${['👍','❤️','✅','🎉'].map(emoji=>btn(emoji,'save-reaction',`${id}:${emoji}`)).join('')}${btn('Remove my reaction','save-reaction',`${id}:`)}</div>`
        detail.showModal()
    }
    function showReactions(id) {
        const m=messages.find(x=>x.id===id)
        detail.innerHTML=dialogHead('detail','Message reactions',esc(m.text))+
            `<div class="dialog-body">${grid(['Sender','Reaction'],(m.reactions||[]).map((r,i)=>[i+1,esc(r.sender),esc(r.emoji)]),'No reactions.')}</div>`
        detail.showModal()
    }
    function deleteAccount(id) {
        const a=accounts.find(item=>item.id===id)
        detail.innerHTML=dialogHead('detail',`Delete ${esc(a.name)}?`,'This removes the sample account, its chats and stored messages from this preview.')+
            dialogFoot('detail',btn('Delete account','confirm-delete',id,'danger'))
        detail.showModal()
    }
    const removeWhere = (items,match) => {
        for(let i=items.length-1;i>=0;i--)if(match(items[i]))items.splice(i,1)
    }
function outboxChange(id,mode) {
    const item=outbox.find(row=>row.id===id)
    if(!item||['Sent','Delivered'].includes(item.status))return
    if(mode==='cancel'&&!['Queued','Pending','Scheduled'].includes(item.status))return
    const cancel=mode==='cancel'
    detail.innerHTML=dialogHead('detail',cancel?'Cancel queued message?':'Delete outbox record?',
        cancel?'The queued sample message will stay in Outbox as cancelled.':'This removes the local outbox record. It does not delete a message from WhatsApp.')+
        dialogFoot('detail',`<button type="button" class="danger" data-action="${cancel?'confirm-cancel-outbox':'confirm-delete-outbox'}" data-id="${esc(id)}">${cancel?'Cancel message':'Delete record'}</button>`)
    detail.showModal()
}
function payloadIdentity(account,chatName,senderName) {
    const chat=currentChat(account,chatName)
    const contact=contacts.find(row=>row[1]===account&&row[2]===senderName)
    const owner=accounts.find(row=>row.name===account)
    return {
        chat:chatName?{id:chat?.id||null,name:chatName,type:chat?.type.toLowerCase()||null}:null,
        sender:senderName?{id:senderName==='You'?owner?.id||null:contact?.[0]||null,name:senderName}:null,
    }
}
    function chooseAction(action,id) {
        switch(action){
            case 'open-picker':openPicker(id);return true
            case 'remove-filter':{
                const [field,key]=id.split(':')
                selection[field].delete(key);displayChips();return true
            }
            case 'members':toggleMembers(id);return true
            case 'media':showMedia(id);return true
            case 'reactions':showReactions(id);return true
            case 'react':react(id);return true
            case 'save-reaction':{
                const [message,emoji]=id.split(':')
                const m=messages.find(x=>x.id===message)
                const previous=m.reactions?.find(r=>r.sender==='You')
                m.reactions=(m.reactions||[]).filter(r=>r.sender!=='You')
                if(emoji)m.reactions.push({emoji,sender:'You'})
                detail.close()
                withActivity(m.account,emoji?'Reaction added':'Reaction removed',m.chat)
                if(emoji||previous)recordEvent('message.reaction',m.account,m.chat+' · '+(emoji||previous.emoji),id,
                    {emoji:emoji||previous.emoji,action:emoji?'added':'removed',sender:'You'})
                render();return true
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
                if(backfill.has(id)){toast('No more sample messages for this conversation.');return true}
                backfill.add(id);$('#thread-body').innerHTML=chatMessages(getSelectedChat());$('#thread-body').scrollTop=0;return true
            }
            case 'cancel-outbox':outboxChange(id,'cancel');return true
            case 'delete-outbox':outboxChange(id,'delete');return true
            case 'confirm-cancel-outbox':
            case 'confirm-delete-outbox':{
                const item=outbox.find(row=>row.id===id)
                if(!item||['Sent','Delivered'].includes(item.status))return true
                if(action==='confirm-cancel-outbox'){
                    if(!['Queued','Pending','Scheduled'].includes(item.status))return true
                    item.status='Cancelled'
                    withActivity(item.account,'Queued send cancelled',item.chat)
                }else{
                    removeWhere(outbox,row=>row.id===id)
                    withActivity(item.account,'Outbox record deleted',item.chat)
                }
                detail.close();render();return true
            }
            case 'delete-account':
                document.getElementById('account-menu-'+id)?.hidePopover()
                deleteAccount(id);return true
            case 'confirm-delete':{
                const a=accounts.find(x=>x.id===id)
                if(!a)return true
                for(const rows of [chats,messages,outbox])removeWhere(rows,row=>row.account===a.name)
                removeWhere(contacts,row=>row[1]===a.name)
                removeWhere(accounts,x=>x.id===id)
                withActivity(a.name,'Account deleted',a.name);detail.close();render();return true
            }
            case 'add-contact':openContactForm();return true
            default:return false
        }
    }
    function submit(form) {
        const data=new FormData(form)
        if(form.id==='contact-form'){
            const id=nextId('CT')
            const newContact=[id,data.get('account'),data.get('name').trim(),data.get('phone').trim(),data.get('media')]
            if(!newContact[2]||!newContact[3]){toast('Enter a contact name and phone.');return true}
            contacts.push(newContact)
            withActivity(newContact[1],'Contact added',newContact[2])
            editor.close();render();return true
        }
        if(form.id==='compose-form'){
            const text=data.get('message').trim(), chat=chats.find(c=>c.id===form.dataset.id)
            if(!text||!chat)return true
            const id=nextId('MSG')
            const quoted=messages.find(m=>m.id===data.get('reply'))
            messages.push({id,account:chat.account,chat:chat.name,sender:'You',time:'Just now',timestamp:new Date().toISOString(),text,quoted:quoted?.text,replyTo:quoted?.id})
            outbox.unshift({id:nextId('OUT'),account:chat.account,chat:chat.name,text,source:'Console',status:'Sent',time:'Just now',ref:id})
            withActivity(chat.account,'Send completed',chat.name+' · '+text)
            recordEvent('message.sent',chat.account,chat.name+' · '+text,id)
            render();toast('Sample message added to Outbox.');return true
        }
        return false
    }
    function change(target) {
        if(target.matches('[data-filter]')){
            const {page,account,chat,event,sender}=getRoute()
            const key=target.dataset.filter
            const params={account,chat,event,sender}
            params[key]=target.value
            if(key==='account'){delete params.chat;delete params.sender;chatQuery='';threadQuery=''}
            setPage(page,params);return true
        }
        if(target.dataset.contactMedia){
            const contact=contacts.find(row=>row[0]===target.dataset.contactMedia)
            if(contact){contact[4]=target.value;withActivity(contact[1],'Media handling updated',contact[2]);toast('Media handling updated.')}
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
    function input(target) {
        if(target.id==='picker-query'){updatePicker();return true}
        if(target.id==='chat-query'){chatQuery=target.value;$('#chat-list').innerHTML=chatList(getSelectedChat()?.id);return true}
        if(target.id==='thread-query'){threadQuery=target.value;$('#thread-body').innerHTML=chatMessages(getSelectedChat());return true}
        if(target.id==='page-query'){
            filterQuery=target.value
            const caret=target.selectionStart
            render();const restored=$('#page-query');restored.focus();if(caret!==null)restored.setSelectionRange(caret,caret)
            return true
        }
        return false
    }
    return { pages:{accounts:showAccounts,chats:showChats,contacts:showContacts,messages:showMessages,outbox:showOutbox,activity:showActivity},
        filtersMarkup,initFilters,selectedFilters:()=>({chatIds:[...selection.chat],senderIds:[...selection.sender]}),
        afterRender,showMessageFromSearch,chooseAction,submit,change,input,withActivity,
        payloadIdentity,
        resetQueries:()=>{filterQuery='';chatQuery='';threadQuery='';membersFor=null}
    }
}
