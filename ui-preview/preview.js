(() => {
const $ = (selector, parent = document) => parent.querySelector(selector)
const icon=window.previewIcon
const workspace = $('#workspace'), editor = $('#editor'), search = $('#search'), detail = $('#detail')
const accounts = [
    { id:'WA-01', name:'Work', phone:'+92 ••• ••• 0192', status:'Connected', lastSync:'2026-12-12T11:40:00+05:00', unreadCount:8 },
    { id:'WA-02', name:'Personal', phone:'+92 ••• ••• 2841', status:'Connected', lastSync:'2026-12-12T10:55:00+05:00', unreadCount:0 },
    { id:'WA-03', name:'Support', phone:'+92 ••• ••• 4260', status:'Disconnected', lastSync:'2026-12-11T16:09:00+05:00', unreadCount:3 },
]
const events = {
    'message.received':'Message received', 'message.sent':'Message sent', 'message.edited':'Message edited',
    'message.reaction':'Message reaction', 'message.deleted':'Message deleted'
}
const examples = [
    { name:'Triage support messages', account:'Support', events:['message.received'], command:'python triage.py {{event.file}}',
        chat:'Support Inbox', sender:'Mariam Khan', prefix:'/triage', help:'Pass new support messages to a Python script.' },
    { name:'Save invoice requests', account:'Support', events:['message.received'], command:'node save-invoices.mjs {{event.file}}',
        chat:'Support Inbox', sender:'Mariam Khan', prefix:'/triage', help:'Save an incoming invoice request for processing.' },
    { name:'Collect customer reactions', account:'Work', events:['message.reaction','message.edited'], command:'python reactions.py {{event.file}}',
        chat:'Customer Updates', sender:'Zara Ali', prefix:'', help:'Capture reactions and edits for a selected chat.' }
]
const receivers = examples.map((row,i) => ({ ...row,id:'CMD-00'+(i+1),enabled:i<2,status:i===0?'Succeeded':i===1?'Failed':'', last:i===0?'Today, 10:42 AM':i===1?'Today, 10:42 AM':'—' }))
const runs = [
    { id:'RUN-033', eventId:'EVT-062', receiver:'Save invoice requests', event:'message.received', status:'Failed', time:'Today, 10:42 AM', duration:'0.6 s' },
    { id:'RUN-032', eventId:'EVT-062', receiver:receivers[0].name, event:'message.received', status:'Succeeded', time:'Today, 10:42 AM', duration:'1.2 s' },
    { id:'RUN-030', eventId:'EVT-060', receiver:receivers[0].name, event:'message.received', status:'Succeeded', time:'Yesterday, 4:09 PM', duration:'0.9 s' },
]

const eventLog = [
    {id:'EVT-067',kind:'message.deleted',account:'Support',context:'Support Inbox · Duplicate billing message removed',messageId:'MSG-13',change:{scope:'everyone'},time:'Today, 11:51 AM'},
    {id:'EVT-066',kind:'message.edited',account:'Work',context:'Customer Updates · Invoice export note edited',messageId:'MSG-06',
        change:{previousText:'The invoice export is ready.',newText:'The invoice export passed the test. Please add it to the release notes.'},time:'Today, 11:48 AM'},
    {id:'EVT-065',kind:'message.sent',account:'Support',context:'Support Inbox · September invoice copy',messageId:'MSG-12',time:'Today, 11:45 AM'},
    {id:'EVT-064',kind:'message.received',account:'Work',context:'Omar Saleem · Release checklist',messageId:'MSG-11',time:'Today, 11:38 AM'},
    {id:'EVT-063',kind:'message.sent',account:'Work',context:'Launch Planning · Friday review',messageId:'MSG-10',time:'Today, 10:44 AM'},
    {id:'EVT-062',kind:'message.received',account:'Support',context:'Mariam Khan · Invoice request',messageId:'MSG-03',time:'Today, 10:42 AM'},
    {id:'EVT-061',kind:'message.reaction',account:'Work',context:'Omar Saleem · Launch QA summary',messageId:'MSG-09',change:{emoji:'👍',sender:'Omar Saleem',action:'added'},time:'Today, 10:41 AM'},
    {id:'EVT-060',kind:'message.received',account:'Support',context:'Support Inbox · Billing question',messageId:'MSG-13',time:'Yesterday, 4:09 PM',occurredAt:'2026-12-11T16:09:00+05:00'},
]
let nextEvent=67
const messages = [
    { id:'MSG-01',account:'Work',chat:'Launch Planning',sender:'Omar Saleem',time:'10:32 AM',text:'Can you send the revised launch checklist? We need it before the Friday review.' },
    { id:'MSG-02',account:'Work',chat:'Launch Planning',sender:'Zara Ali',time:'10:36 AM',text:'The launch checklist now includes the partner announcement and the dashboard QA.' },
    { id:'MSG-03',account:'Support',chat:'Support Inbox',sender:'Mariam Khan',time:'10:42 AM',text:'/triage Customer needs an invoice copy for the September renewal.' },
    { id:'MSG-04',account:'Support',chat:'Support Inbox',sender:'Hassan Raza',time:'10:45 AM',text:'I found the invoice in the billing notes. I will attach it to the ticket.' },
    { id:'MSG-05',account:'Personal',chat:'Weekend Plans',sender:'Sara Ahmed',time:'11:06 AM',text:'I booked a table for Friday. Meet at the café at seven?' },
    { id:'MSG-06',account:'Work',chat:'Customer Updates',sender:'Zara Ali',time:'11:28 AM',text:'The invoice export passed the test. Please add it to the release notes.' },
]
const payloadSamples = {
    'message.received':{messageId:'MSG-03'},
    'message.sent':{messageId:'MSG-10'},
    'message.edited':{messageId:'MSG-06',change:{previousText:'The invoice export is ready.',newText:'The invoice export passed QA.'}},
    'message.reaction':{messageId:'MSG-09',change:{emoji:'👍',sender:'Omar Saleem'}},
    'message.deleted':{messageId:'MSG-03',change:{scope:'everyone'}}
}
let next = 4, nextRun = 34, nextAccount = 4, toastTimer, pendingAccount=null
const esc = (x='') => String(x ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
const actionIcons={
    toggle:{Pause:'pause',Enable:'play'},run:'info','delete-account':'trash-2',
    members:'users-round',older:'history',media:{'Load image':'image',Media:'paperclip','Open sample file':'image','Load file':'file-text'},
    react:'smile-plus',reply:'reply','inspect-event':'code-xml','cancel-outbox':'circle-x','delete-outbox':'trash-2',
    close:{'✕':'x'}
}
const btn = (label,action,id='',style='',attributes='') => {
    const symbol=typeof actionIcons[action]==='object'?actionIcons[action][label]:actionIcons[action]
    const accessible=label==='✕'?'Close dialog':label
    return `<button type="button" class="${style}${symbol?' icon-action':''}" data-action="${action}" data-id="${esc(id)}" ${attributes}
        ${symbol?`aria-label="${esc(accessible)}" title="${esc(accessible)}"`:''}>${symbol?icon(symbol):label}</button>`
}
const badge = (label) => `<span class="badge ${['Active','Enabled','Connected','Succeeded','Ready','Completed','Sent','Delivered'].includes(label)?'green':['Failed','Disconnected','Uncertain'].includes(label)?'amber':''}">${label}</span>`
const table = (heads,rows,receiverIds=[]) => {
    const actionColumn=heads.indexOf('Actions')
    const order=[0,...heads.map((_,index)=>index+1)]
    if(actionColumn>=0)order.unshift(order.splice(actionColumn+1,1)[0])
    const headers=['ID',...heads]
    return `<div class="table-wrap"><table><thead><tr>${order.map(i=>`<th scope="col" ${headers[i]==='Actions'?'class="action-column"':''}>${headers[i]}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((row,index)=>`<tr ${receiverIds[index]?`class="receiver-row" data-receiver-id="${esc(receiverIds[index])}" tabindex="0" aria-label="Edit ${esc(receivers[index].name)}"`:''}>
      ${order.map(i=>`<td ${headers[i]==='Actions'?'class="action-column"':''}>${row[i]}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}
const title = (name,sub,action='') => `<header class="heading"><div><h1>${name}</h1><p>${sub}</p></div>${action}</header>`
const panelHead = (name,sub='',action='') => `<header class="panel-heading"><div><h2>${name}</h2>${sub?`<p>${sub}</p>`:''}</div>${action}</header>`
const accountOptions = (selected='',all=false) => `${all?'<option value="">All accounts</option>':''}${accounts.map(a=>`<option ${a.name===selected?'selected':''}>${esc(a.name)}</option>`).join('')}`
const dialogHead = (id,name,sub='') => `<header class="dialog-head"><div><h2 id="${id}-title">${name}</h2>${sub?`<p>${sub}</p>`:''}</div>${btn('✕','close',id,'quiet')}</header>`
const dialogFoot = (id,content) => `<footer class="dialog-foot">${btn('Cancel','close',id)}${content}</footer>`
const toast = (text) => {
    $('#notice').textContent=text
    clearTimeout(toastTimer)
    toastTimer=setTimeout(()=>$('#notice').textContent='',2700)
}
const renderAutomations = () => title('Automations','Run a local command when a selected WhatsApp event occurs.',btn('+ Add receiver','add','','primary'))+
    `<section class="panel">${panelHead('Command receivers','Choose which WhatsApp events each command receives.')}
    ${table(['Receiver','Account','Subscribed events','Command','Status','Last run','Actions'],receivers.map(row=>[
        esc(row.id), `<strong>${esc(row.name)}</strong>`,esc(row.account),
        `<div class="line">${row.events.map(e=>badge(events[e])).join('')}</div>`,
        `<code class="command" title="${esc(row.command)}">${esc(row.command)}</code>`,
        badge(row.enabled?'Enabled':'Paused'),`${row.status?badge(row.status):''}<small>${row.last}</small>`,
        `<div class="actions">${btn(row.enabled?'Pause':'Enable','toggle',row.id)}</div>`
    ]),receivers.map(r=>r.id))}</section>`
function sampleTimestamp(time) {
    const match=/^(\d+):(\d+)\s+(AM|PM)$/.exec(time||'')
    if(!match)return null
    const hour=String(Number(match[1])%12+(match[3]==='PM'?12:0)).padStart(2,'0')
    return `2026-12-12T${hour}:${match[2]}:00+05:00`
}
function eventPayload({id,kind,account,messageId,occurredAt,change}) {
    const m=messages.find(item=>item.id===messageId)||{id:null,chat:null,sender:null,text:null}
    const identity=ui.payloadIdentity(m.account||account,m.chat,m.sender)
    const accountRecord=accounts.find(a=>a.name===(m.account||account))
    return {
        schemaVersion:1, eventId:id, eventType:kind, occurredAt:occurredAt||null,
        account:{id:accountRecord?.id||null,name:m.account||account},
        data:{
            message:{
                id:m.id, chat:identity.chat, sender:identity.sender,
                text:kind==='message.edited'&&change?.newText!==undefined?change.newText:m.text,
                reactions:(m.reactions||[]).map(r=>({emoji:r.emoji,sender:ui.payloadIdentity(m.account,m.chat,r.sender).sender})),
                attachments:m.attachment?[{name:m.attachment,type:m.attachment.endsWith('.png')?'image':'document'}]:[],
                sentAt:m.timestamp||sampleTimestamp(m.time),
                direction:m.sender?(m.sender==='You'?'outbound':'inbound'):null,
                replyTo:m.replyTo||null, deliveryStatus:m.sender==='You'?'sent':null,
                deleted:kind==='message.deleted',
            },
            ...(kind==='message.reaction'?{reaction:{emoji:change?.emoji||null,action:change?.action||'added',
                sender:ui.payloadIdentity(m.account||account,m.chat,change?.sender).sender}}:{}),
            ...(kind==='message.edited'?{edit:{previousText:change?.previousText??m.text}}:{}),
            ...(kind==='message.deleted'?{deletion:{scope:change?.scope||'everyone'}}:{}),
        },
    }
}
function recordEvent(kind,account,context,messageId,change) {
    const row={id:`EVT-${++nextEvent}`,kind,account,context,messageId,time:'Just now',occurredAt:new Date().toISOString(),change}
    row.payload=eventPayload(row)
    eventLog.unshift(row)
}
function inspectEvent(id) {
    const row=eventLog.find(e=>e.id===id)
    if(!row)return
    detail.innerHTML=dialogHead('detail','Event payload',`${row.id} · ${events[row.kind]}`)+
        `<div class="dialog-body"><pre class="sample event-json" id="event-json"></pre>
        <div class="inline-tools">${btn('Copy JSON','copy-event',row.id)}</div></div>`
    $('#event-json').textContent=JSON.stringify(row.payload,null,2)
    detail.showModal()
}
function renderEvents() {
    const {event:current='',account=''}=getRoute()
    const filter=`<label class="field">Event<select id="event-kind" aria-label="Filter event type"><option value="">All events</option>
        ${[...new Set(eventLog.map(e=>e.kind))].map(kind=>`<option value="${kind}" ${current===kind?'selected':''}>${events[kind]}</option>`).join('')}</select></label>`
    const rows=eventLog.filter(e=>(!current||e.kind===current)&&(!account||e.account===account)).map(e=>{
        const linked=runs.filter(run=>run.eventId===e.id)
        const outcome=linked.length?`<div class="event-results">${linked.map(r=>
            `<div class="event-result">${btn('Run details','run',r.id)}<span>${esc(r.receiver)}<small>${esc(r.id)} · ${esc(r.duration)}</small></span>${badge(r.status)}</div>`
        ).join('')}</div>`:'<small>No automations triggered</small>'
        return [esc(e.id),btn('Inspect JSON','inspect-event',e.id),`<strong>${events[e.kind]}</strong>`,esc(e.account),
            esc(e.context),esc(e.time),outcome]
    })
    return title('WhatsApp events','Inspect the payload and receiver results for events from WhatsApp accounts.')+
        `<section class="panel"><div class="filter-bar"><label class="field">Account<select data-filter="account" aria-label="Filter by account">${accountOptions(account,true)}</select></label>${filter}</div>
        ${rows.length?table(['Actions','Event','Account','Context','When','Resulting automations'],rows):'<p class="empty">No matching WhatsApp events.</p>'}</section>`
}
function getRoute() {
    const [page, query=''] = location.hash.slice(1).split('?')
    return { ...Object.fromEntries(new URLSearchParams(query)), page }
}
function setPage(page, params={}) {
    const query=new URLSearchParams(Object.entries(params).filter(([,value])=>value))
    const next='#'+page+(query.size?'?'+query:'')
    if(location.hash===next)render()
    else location.hash=next
}
const ui=window.createWorkspace({ $, accounts, messages, esc, btn, badge, table, title, panelHead, dialogHead,
    dialogFoot, toast, editor, detail, setPage, getRoute, render, accountOptions, recordEvent, icon, sampleTimestamp })
for(const row of eventLog){row.occurredAt||=sampleTimestamp(row.time.replace('Today, ',''));row.payload=eventPayload(row)}
const drawer=$('#navigation-drawer')
const sidebar=$('#sidebar')
const narrow=matchMedia('(max-width: 650px)')
function arrangeNavigation() {
    if(narrow.matches)drawer.append(sidebar)
    else{
        if(drawer.open)drawer.close()
        document.body.insertBefore(sidebar,workspace)
    }
}
narrow.addEventListener('change',arrangeNavigation)
drawer.addEventListener('close',()=>$('#menu-toggle').setAttribute('aria-expanded','false'))
drawer.addEventListener('click',e=>{if(e.target===drawer)drawer.close()})
sidebar.addEventListener('click',e=>{if(e.target.closest('a')&&drawer.open)drawer.close()})
for(const el of document.querySelectorAll('[data-icon]'))el.innerHTML=icon(el.dataset.icon)
arrangeNavigation()
let lastRoute=''
function render() {
    const requested=getRoute().page
    const pages={...ui.pages,automations:renderAutomations,events:renderEvents}
    const page=Object.hasOwn(pages,requested)?requested:'accounts'
    if(page!==lastRoute)ui.resetQueries()
    lastRoute=page
    workspace.innerHTML=pages[page]()
    $('#mobile-title').textContent=$('h1',workspace)?.textContent||'WhatsApp'
    if(drawer.open)drawer.close()
    for(const link of document.querySelectorAll('nav a')){
        if(link.hash==='#'+page)link.setAttribute('aria-current','page')
        else link.removeAttribute('aria-current')
    }
    ui.afterRender(page)
}
function openReceiver(row={},example=false) {
    const eventNames=row.events || ['message.received']
    editor.innerHTML=dialogHead('editor',row.id?'Edit receiver':'Add receiver','Choose which events to receive and the local command to run.')+
        `<form id="receiver-form" data-id="${esc(row.id)}"><div class="dialog-body">
        ${row.id?'':`<details class="starter-picker" ${example?'':'open'}><summary>Starter examples</summary><div class="templates">
            ${examples.map((item,i)=>`<button type="button" class="template" data-action="example" data-id="${i}">
            <span>${esc(item.name)}<small>${esc(item.help)}</small></span>${icon('arrow-right')}</button>`).join('')}</div></details>`}
        <section class="editor-section"><div class="form-grid">
        <label class="field">Receiver name<input name="name" required maxlength="80" value="${esc(row.name)}" placeholder="e.g. Triage support messages"></label>
        <label class="field">WhatsApp account<select name="account">${accountOptions(row.account)}</select></label></div></section>
        <section class="editor-section"><h3>Subscribed events</h3><div class="checks">${Object.entries(events).map(([id,label])=>
            `<label class="check"><input type="checkbox" name="event" value="${id}" ${eventNames.includes(id)?'checked':''}>${label}</label>`).join('')}</div>
        <details class="lower" ${row.chat||row.chatIds?.length||row.senderIds?.length?'open':''}><summary>Chat and sender filters</summary>
        ${ui.filtersMarkup()}<label class="field lower">Message starts with<input name="prefix" value="${esc(row.prefix)}" placeholder="e.g. /triage"></label></details></section>
        <section class="editor-section"><h3>Command</h3>
        <label class="field">Command to run<input class="mono" name="command" required value="${esc(row.command)}" placeholder="python triage.py {{event.file}}">
        <small>Insert the event file variable as an argument to pass that execution’s JSON file to your program.</small></label>
        <div class="inline-tools">${btn('Insert {{event.file}}','insert-file')}${btn('Show payload','payload')}<small>Payload fields depend on the event.</small></div>
        <div id="payload-preview" hidden></div></section></div>
        ${dialogFoot('editor','<button class="primary" type="submit">'+(row.id?'Save changes':'Add receiver')+'</button>')}</form>`
    if(!editor.open)editor.showModal()
    ui.initFilters(row)
    $('#receiver-form [name="name"]').focus()
    if(example)toast('Example loaded. Edit it before saving.')
}
function showPayload() {
    const form=$('#receiver-form')
    const holder=$('#payload-preview')
    if(!holder.hidden){holder.hidden=true;return}
    const subscribed=new FormData(form).getAll('event')
    if(!subscribed.length){toast('Select an event to view its payload.');return}
    holder.hidden=false
    holder.innerHTML=`<label class="field lower">Sample event<select id="sample-kind">${subscribed.map(k=>`<option value="${k}">${events[k]}</option>`).join('')}</select></label><pre class="sample" id="sample-json"></pre>`
    updatePayload()
}
function updatePayload() {
    const current=$('#sample-kind')
    if(!current)return
    const kind=current.value
    $('#sample-json').textContent=JSON.stringify(eventPayload({id:'EVT-SAMPLE',kind,
        occurredAt:'2026-12-12T10:42:00+05:00',...payloadSamples[kind]}),null,2)
}
function openSearch() {
    if(search.open){$('#global-query').focus();return}
    if(document.querySelector('dialog[open]'))return
    search.innerHTML=dialogHead('search','Search messages','Find messages across all linked accounts.')+
        `<div class="dialog-body"><div class="form-grid">
        <input class="search-input" id="global-query" type="search" aria-label="Search messages" placeholder="Try invoice, launch, or Friday" autofocus>
        <label class="field"><select id="search-account" aria-label="Limit search to an account">${accountOptions('',true)}</select></label>
        </div><div id="results" aria-live="polite" class="lower"></div></div>`
    search.showModal()
    searchResults()
}
function highlighted(text,query) {
    const i=query ? text.toLowerCase().indexOf(query) : -1
    return i<0 ? esc(text) : esc(text.slice(0,i))+`<mark>${esc(text.slice(i,i+query.length))}</mark>`+esc(text.slice(i+query.length))
}
function searchResults() {
    const query=$('#global-query').value.trim().toLowerCase()
    const account=$('#search-account').value
    const found=messages.filter(m=>(!account||account===m.account)&&`${m.text} ${m.chat} ${m.sender}`.toLowerCase().includes(query))
    $('#results').innerHTML=`<p class="muted">${query?`${found.length} ${found.length===1?'match':'matches'}`:'Recent messages'}</p>`+
        (found.length ? found.map(m=>`<button class="result" data-action="message" data-id="${m.id}"><strong>${esc(m.chat)}</strong>
        <small>${esc(m.account)} · ${esc(m.sender)} · ${esc(m.time)}</small><p>${highlighted(m.text,query)}</p></button>`).join(''):'<p>No messages match this search.</p>')
}
function openAccountForm(name='') {
    pendingAccount=null
    editor.innerHTML=dialogHead('editor','Add account','Enter a name you’ll recognize in the account list.')+
        `<form id="account-form" class="pairing-flow"><div class="dialog-body">
        <label class="field">Account name<input name="name" value="${esc(name)}" required maxlength="80" autocomplete="off" autofocus></label></div>
        ${dialogFoot('editor','<button class="primary" type="submit">Continue to QR code</button>')}</form>`
    if(!editor.open)editor.showModal()
    $('#account-form input').focus()
}
function showPairing(name) {
    pendingAccount=name
    editor.innerHTML=dialogHead('editor','Link WhatsApp',esc(name))+
        `<div class="pairing-flow"><div class="dialog-body">
        <p>On your phone, open WhatsApp and go to <strong>Linked devices → Link a device</strong>. Scan the code below.</p>
        <div class="pairing-code"><img src="sample-pairing-qr.png" width="200" height="200" alt="Sample QR code for the account pairing preview"></div>
        <p class="pairing-status" role="status"><span class="pairing-dot" aria-hidden="true"></span> Waiting for a scan</p>
        <p class="muted">This sample code won’t link a device. Use the simulation to try the success step.</p></div>
        <footer class="dialog-foot">${btn('Back','pairing-back')}${btn('Simulate successful scan','pairing-success','','primary')}</footer></div>`
    $('#editor-title').tabIndex=-1
    $('#editor-title').focus()
}
function completePairing() {
    if(!pendingAccount)return
    const name=pendingAccount
    pendingAccount=null
    accounts.push({name,id:'WA-'+String(nextAccount++).padStart(2,'0'),phone:'—',
        status:'Connected',lastSync:null,unreadCount:0})
    ui.withActivity(name,'Account added',name)
    render()
    editor.close()
    toast('Sample account connected.')
}
editor.addEventListener('close',()=>{pendingAccount=null})
async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard.') }
    catch { toast('Clipboard unavailable. You can select and copy the value.') }
}
const openRun = (id) => {
    const run=runs.find(r=>r.id===id)
    const failed=run.status==='Failed'
    detail.innerHTML=dialogHead('detail',esc(run.receiver),`${run.id} · ${events[run.event]}`)+
        `<div class="dialog-body"><div class="line">${badge(run.status)}<small>${esc(run.time)} · ${run.duration}</small></div>
        <pre class="sample">${failed?'Exit code 1\nExample: script path could not be found.':'Exit code 0\nSample event processed successfully.'}</pre>
        ${failed?`<div class="inline-tools">${btn('Simulate retry','retry',id,'primary')}</div>`:''}</div>`
    detail.showModal()
}
document.addEventListener('click',(e)=>{
    const button=e.target.closest('[data-action]')
    if(!button){
        const tr=e.target.closest('[data-receiver-id]')
        if(tr&&!e.target.closest('a,button,input,select'))openReceiver(receivers.find(r=>r.id===tr.dataset.receiverId))
        return
    }
    const { action,id }=button.dataset
    if(ui.chooseAction(action,id))return
    const row=()=>receivers.find(r=>r.id===id)
    switch(action) {
        case 'open-menu':
            arrangeNavigation();drawer.showModal();$('#menu-toggle').setAttribute('aria-expanded','true');break
        case 'close-menu':drawer.close();break
        case 'inspect-event':inspectEvent(id);break
        case 'copy-event':copy(JSON.stringify(eventLog.find(e=>e.id===id).payload,null,2));break
        case 'search':if(drawer.open)drawer.close();openSearch();break
        case 'close':document.getElementById(id).close();break
        case 'add':openReceiver();break
        case 'example':openReceiver(examples[Number(id)],true);break
        case 'toggle':{
            const receiver=row()
            receiver.enabled=!receiver.enabled
            ui.withActivity(receiver.account,receiver.enabled?'Receiver enabled':'Receiver paused',receiver.name)
            render();toast(receiver.enabled?'Receiver enabled in preview.':'Receiver paused in preview.');break
        }
        case 'payload':showPayload();break
        case 'insert-file':{
            const field=$('#receiver-form input[name=command]')
            if(!field.value.includes('{{event.file}}'))field.value=(field.value+' {{event.file}}').trim()
            field.focus();break
        }
        case 'run':openRun(id);break
        case 'retry':{
            const old=runs.find(r=>r.id===id)
            runs.unshift({...old,id:'RUN-'+String(nextRun++).padStart(3,'0'),status:'Succeeded',time:'Just now'})
            detail.close();render();toast('Sample retry completed.');break
        }
        case 'message':search.close();ui.showMessageFromSearch(id);break
        case 'add-account':openAccountForm();break
        case 'pairing-back':openAccountForm(pendingAccount||'');break
        case 'pairing-success':completePairing();break
    }
})
document.addEventListener('input',(e)=>{if(!ui.input(e.target)&&e.target.id==='global-query')searchResults()})
document.addEventListener('change',(e)=>{
    if(ui.change(e.target))return
    if(e.target.id==='event-kind'){setPage('events',{account:getRoute().account,event:e.target.value});return}
    if(e.target.id==='search-account')searchResults()
    if(e.target.id==='sample-kind'||(e.target.name==='account'&&e.target.form?.id==='receiver-form'))updatePayload()
    if(e.target.name==='event'&&$('#payload-preview')&&!$('#payload-preview').hidden){$('#payload-preview').hidden=true;showPayload()}
})
document.addEventListener('submit',(e)=>{
    e.preventDefault()
    const form=e.target
    if(ui.submit(form))return
    const data=new FormData(form)
    const name=data.get('name')?.trim()
    if(!name){toast('Enter a name.');return}
    if(form.id==='receiver-form'){
        const selected=data.getAll('event')
        if(!selected.length){toast('Select at least one event.');return}
        const values={name,account:data.get('account'),events:selected,command:data.get('command').trim(),
            ...ui.selectedFilters(),chat:'',sender:'',prefix:data.get('prefix')}
        if(!values.command){toast('Enter a command.');return}
        const existing=receivers.find(r=>r.id===form.dataset.id)
        if(existing)Object.assign(existing,values)
        else receivers.push({...values,id:'CMD-'+String(next++).padStart(3,'0'),enabled:false,status:'',last:'—'})
        ui.withActivity(values.account,existing?'Receiver updated':'Receiver added',values.name)
        editor.close();render();toast(existing?'Receiver updated in preview.':'Receiver added in preview.')
    } else if(form.id==='account-form'){
        if(accounts.some(account=>account.name.toLowerCase()===name.toLowerCase())){
            toast('An account already uses that name.');return
        }
        showPairing(name)
    }
})
document.addEventListener('keydown',(e)=>{
    if((e.key==='Enter'||e.key===' ')&&e.target.matches('[data-receiver-id]')){
        e.preventDefault();openReceiver(receivers.find(r=>r.id===e.target.dataset.receiverId));return
    }
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){e.preventDefault();openSearch()}
    if(e.key==='Enter'&&search.open&&e.target.id==='global-query'){
        const first=$('#results .result')
        if(first){e.preventDefault();first.click()}
    }
})
window.addEventListener('hashchange',render)
render()
})()
