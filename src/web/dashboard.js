(() => {
const $ = (selector, parent = document) => parent.querySelector(selector)
const icon=window.previewIcon
const workspace = $('#workspace'), editor = $('#editor'), search = $('#search'), detail = $('#detail')
const api=window.dashboardApi
const accounts=[], messages=[], receivers=[], runs=[], eventLog=[]
let toastTimer, pendingAccount=null, pairingTimer=null, pairingSequence=0, refreshing
let searchTimer, searchController, searchRows=[], searchCursor=null, searchKey=''
const displayStatus = (value) => String(value||'').replace(/[_-]/g,' ').replace(/\b\w/g,c=>c.toUpperCase())
const accountLabel = (id) => accounts.find(a=>a.id===id)?.name||String(id||'')
const displayTime = (value) => {
    if(!value)return '—'
    const date=new Date(typeof value==='number'&&value<1e11?value*1000:value)
    return Number.isNaN(+date)?String(value):new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Karachi'}).format(date)
}
function normalizeMessage(item) {
    const id=item.ref||item.id||item.messageId
    return {...item,id,ref:id,messageId:item.messageId||item.id,
        account:item.accountId||item.account, chatId:item.chatId||item.chatJid, chat:item.chatName||item.chat,
        sender:item.outgoing||item.fromMe?'You':item.senderName||item.sender||item.senderId||'Unknown sender',
        timestamp:item.timestamp||item.sentAt,time:item.time||displayTime(item.timestamp||item.sentAt),
        attachment:item.attachment?.name||item.attachment||item.media?.name||item.mediaKind||null,
        reactions:Array.isArray(item.reactions)?item.reactions.map(r=>({...r,sender:r.senderName||r.sender||r.senderId||'Unknown sender'})):[]}
}
const retain=(target,items)=>target.splice(0,target.length,...items)
const mergeMessages=(items)=>{
    const normalized=items.map(normalizeMessage)
    for(const m of normalized){
        if(!m.id)continue
        const index=messages.findIndex(old=>old.id===m.id)
        if(index<0)messages.push(m)
        else messages[index]=m
    }
    return normalized
}
const perform=async(name,payload)=>{
    try{return await api.action(name,payload)}
    catch(e){toast(e.message);return null}
}
async function refresh({redraw=true}={}){
    if(!refreshing)refreshing=api.bootstrap().then(data=>{
        retain(accounts,(data.accounts||[]).map(a=>{
            const connection=a.connected?'connected':a.status||'unknown'
            return {...a,connection,status:displayStatus(connection),lastSync:a.lastSync||a.lastSyncAt}
        }))
        retain(receivers,(data.receivers||[]).map(r=>({...r,account:r.accountId||r.account,events:r.events||[],status:displayStatus(r.status),last:r.last||displayTime(r.lastRunAt)})))
        retain(runs,(data.runs||[]).map(r=>({...r,receiver:r.receiverName||r.receiver||receivers.find(a=>a.id===r.receiverId)?.name||r.receiverId,
            status:displayStatus(r.status),time:displayTime(r.time||r.startedAt||r.createdAt)})))
        retain(eventLog,(data.events||[]).map(e=>({...e,kind:e.kind||e.eventType,account:e.accountId||e.account,
            context:e.context||e.payload?.data?.message?.chat?.name||e.payload?.message?.chat?.name||'',
            time:e.time||displayTime(e.occurredAt||e.createdAt)})))
        ui.hydrate(data)
    }).finally(()=>refreshing=null)
    try{await refreshing;if(redraw)render();return true}
    catch(e){toast(e.message);return false}
}
const events = {
    'message.received':'Message received', 'message.sent':'Message sent', 'message.edited':'Message edited',
    'message.reaction':'Message reaction', 'message.deleted':'Message deleted'
}
const examples = [
    { name:'Record an invoice', prefix:'/invoice', prompt:'record-invoice', effort:'low',
        help:'Use /invoice with an image or video, or send it after a voice note. Saves a local invoice record.' },
    { name:'Summarize the last 24 hours', prefix:'/summary', prompt:'summarize-chat', effort:'medium',
        help:'Send /summary in a group or direct chat. Posts a summary back to the same conversation.' },
    { name:'Respond to a message', prefix:'/draft', prompt:'draft-reply', effort:'low',
        help:'Send /draft with your message. The response is sent to the same conversation.' },
].map(example=>({...example,events:['message.received','message.sent'],
    command:`node.exe scripts/run-agent/codex.mjs --prompt-file scripts/run-agent/prompts/${example.prompt}.md --event-file {{event.file}} --reasoning-effort ${example.effort}`}))
const payloadSamples = {
    'message.received':{direction:'inbound',text:'Please confirm the invoice number.'},
    'message.sent':{direction:'outbound',text:'I sent the invoice copy.'},
    'message.edited':{direction:'inbound',text:'Please confirm the updated invoice number.'},
    'message.reaction':{direction:'inbound',text:'Invoice request',reaction:{emoji:'👍',action:'added'}},
    'message.deleted':{direction:'inbound',text:null,deleted:true},
}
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
const badge = (label) => `<span class="badge ${['Active','Enabled','Connected','Succeeded','Ready','Completed','Sent','Delivered'].includes(label)?'green':['Failed','Disconnected','Uncertain'].includes(label)?'amber':''}">${esc(label)}</span>`
const table = (heads,rows,receiverRows=[]) => {
    if (heads[0] !== '#') {
        heads = ['#', ...heads]
        rows = rows.map((row, index) => [index + 1, ...row])
    }
    const actionColumn=heads.indexOf('Actions')
    const order=heads.map((_,index)=>index)
    if(actionColumn>=0){
        order.splice(actionColumn,1)
        order.splice(heads[0]==='#'?1:0,0,actionColumn)
    }
    const columnClass=(head)=>{
        const name={'#':'row-number','Actions':'action-column','Message':'message-column'}[head]
        return name?` class="${name}"`:''
    }
    return `<div class="table-wrap"><table><thead><tr>${order.map(i=>`<th scope="col"${columnClass(heads[i])}>${heads[i]}</th>`).join('')}</tr></thead>
      <tbody>${rows.map((row,index)=>{
          const receiver=receiverRows[index]
          return `<tr ${receiver?`class="receiver-row" data-receiver-id="${esc(receiver.id)}" tabindex="0" aria-label="Edit ${esc(receiver.name)}"`:''}>
          ${order.map(i=>`<td${columnClass(heads[i])}>${row[i]}</td>`).join('')}</tr>`
      }).join('')}</tbody></table></div>`
}
const title = (name,sub,action='') => `<header class="heading"><div><h1>${name}</h1><p>${sub}</p></div>${action}</header>`
const panelHead = (name,sub='',action='') => `<header class="panel-heading"><div><h2>${name}</h2>${sub?`<p>${sub}</p>`:''}</div>${action}</header>`
const filterBar = (...controls) => `<div class="filter-bar">${controls.join('')}</div>`
const selectFilter = (label,key,selected,options) => `<label class="field">${label}<select data-filter="${key}" aria-label="Filter by ${esc(label.toLowerCase())}">
    ${options.map(([value,text])=>`<option value="${esc(value)}" ${value===selected?'selected':''}>${esc(text)}</option>`).join('')}
    </select></label>`
const accountOptions = (selected='',all=false) => `${all?'<option value="">All accounts</option>':''}${accounts.map(a=>`<option value="${esc(a.id)}" ${a.id===selected?'selected':''}>${esc(a.name)}</option>`).join('')}`
const dialogHead = (id,name,sub='') => `<header class="dialog-head"><div><h2 id="${id}-title">${name}</h2>${sub?`<p>${sub}</p>`:''}</div>${btn('✕','close',id,'quiet')}</header>`
const dialogFoot = (id,content) => `<footer class="dialog-foot">${btn('Cancel','close',id)}${content}</footer>`
const toast = (text) => {
    $('#notice').textContent=text
    clearTimeout(toastTimer)
    toastTimer=setTimeout(()=>$('#notice').textContent='',2700)
}
function renderAutomations() {
    const {status=''}=getRoute()
    const rows=receivers.filter(row=>!status||status===(row.enabled?'enabled':'paused'))
    const filter=selectFilter('Status','status',status,[['','All statuses'],['enabled','Enabled'],['paused','Paused']])
    return title('Automations','Run a local command when a selected WhatsApp event occurs.',btn('+ Add receiver','add','','primary'))+
    `<section class="panel">${filterBar(filter)}
    ${rows.length?table(['#','Receiver','Account','Subscribed events','Command','Status','Last run','Actions'],rows.map((row,index)=>[
        index+1,`<strong>${esc(row.name)}</strong>`,esc(accountLabel(row.account)),
        `<div class="line">${row.events.map(e=>badge(events[e]||e)).join('')}</div>`,
        `<code class="command" title="${esc(row.command)}">${esc(row.command)}</code>`,
        badge(row.enabled?'Enabled':'Paused'),`${row.status?badge(row.status):''}<small>${esc(row.last)}</small>`,
        `<div class="actions">${btn(row.enabled?'Pause':'Enable','toggle',row.id)}</div>`
    ]),rows):`<div class="empty">${status?'No automations match this status.':'No automations. Add a receiver to get started.'}</div>`}</section>`
}
function examplePayload(kind,accountId) {
    const sample=payloadSamples[kind]||payloadSamples['message.received']
    return {
        schemaVersion:1,eventId:'example-event',eventType:kind,occurredAt:new Date().toISOString(),
        account:{id:accountId,name:accountLabel(accountId)},
        data:{
            message:{id:'example-message',chat:{id:'example-chat',name:'Example chat'},sender:{id:'example-sender',name:'Example sender'},
                text:sample.text,reactions:[],attachments:[],sentAt:new Date().toISOString(),direction:sample.direction,deleted:sample.deleted||false},
            ...(sample.reaction?{reaction:sample.reaction}:{}),
        },
    }
}
async function inspectEvent(id) {
    const row=eventLog.find(e=>e.id===id)
    if(!row)return
    const result=await api.get('/events/'+encodeURIComponent(id)).catch(e=>{toast(e.message);return null})
    if(!result)return
    row.payload=result.payload??null
    detail.innerHTML=dialogHead('detail','Event payload',`${esc(row.id)} · ${esc(events[row.kind]||row.kind)}`)+
        `<div class="dialog-body"><pre class="sample event-json" id="event-json"></pre>
        <div class="inline-tools">${btn('Copy JSON','copy-event',row.id)}</div></div>`
    $('#event-json').textContent=JSON.stringify(row.payload,null,2)
    detail.showModal()
}
function renderEvents() {
    const {event:current='',account=''}=getRoute()
    const filter=`<label class="field">Event<select id="event-kind" aria-label="Filter event type"><option value="">All events</option>
        ${[...new Set(eventLog.map(e=>e.kind))].map(kind=>`<option value="${kind}" ${current===kind?'selected':''}>${esc(events[kind]||kind)}</option>`).join('')}</select></label>`
    const rows=eventLog.filter(e=>(!current||e.kind===current)&&(!account||e.account===account)).map(e=>{
        const linked=Array.isArray(e.results)?e.results.map(result=>({
            ...result,receiver:result.name,status:displayStatus(result.status),
            duration:result.startedAt&&result.finishedAt?((result.finishedAt-result.startedAt)/1000).toFixed(1)+' s':'',
        })):runs.filter(run=>run.eventId===e.id)
        const outcome=linked.length?`<div class="event-results">${linked.map(r=>
            `<div class="event-result">${btn('Run details','run',r.id)}<span>${esc(r.receiver)}<small>${esc(r.id)} · ${esc(r.duration)}</small></span>${badge(r.status)}</div>`
        ).join('')}</div>`:'<small>No automations triggered</small>'
        return [btn('Inspect JSON','inspect-event',e.id),`<strong>${esc(events[e.kind]||e.kind)}</strong>`,esc(accountLabel(e.account)),
            `<strong>${esc(e.context)}</strong>${e.text?`<small>${esc(e.text)}</small>`:''}`,esc(e.time),outcome]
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
const ui=window.createWorkspace({ $, accounts, messages, esc, btn, badge, table, title, panelHead, filterBar, selectFilter, dialogHead,
    dialogFoot, toast, editor, detail, setPage, getRoute, render, accountOptions, icon, api, perform, refresh, accountLabel, displayStatus, displayTime, mergeMessages })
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
    const focusedFilter=page===lastRoute?document.activeElement?.dataset.filter:null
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
    if(focusedFilter)$(`[data-filter="${CSS.escape(focusedFilter)}"]`,workspace)?.focus({preventScroll:true})
}
function openReceiver(row={},example=false) {
    if(!accounts.length){toast('Link a WhatsApp account before adding a receiver.');return}
    const eventNames=row.events || ['message.received']
    editor.innerHTML=dialogHead('editor',row.id?'Edit receiver':'Add receiver','Choose which events to receive and the local command to run.')+
        `<form id="receiver-form" data-id="${esc(row.id)}"><div class="dialog-body">
        ${row.id?'':`<details class="starter-picker" ${example?'':'open'}><summary>Starter examples</summary><div class="templates">
            ${examples.map((item,i)=>`<button type="button" class="template" data-action="example" data-id="${i}">
            <span>${esc(item.name)}<small>${esc(item.help)}</small></span>${icon('arrow-right')}</button>`).join('')}</div></details>`}
        <section class="editor-section"><div class="form-grid">
        <label class="field">Receiver name<input name="name" required maxlength="80" value="${esc(row.name)}" placeholder="e.g. Summarize the last 24 hours"></label>
        <label class="field">WhatsApp account<select name="account">${accountOptions(row.account||accounts[0]?.id)}</select></label></div></section>
        <section class="editor-section"><h3>Subscribed events</h3><div class="checks">${Object.entries(events).map(([id,label])=>
            `<label class="check"><input type="checkbox" name="event" value="${id}" ${eventNames.includes(id)?'checked':''}>${label}</label>`).join('')}</div>
        <details class="lower" ${row.chat||row.chatIds?.length||row.senderIds?.length?'open':''}><summary>Chat and sender filters</summary>
        ${ui.filtersMarkup()}<label class="field lower">Message starts with<input name="prefix" value="${esc(row.prefix)}" placeholder="e.g. /summary"></label></details></section>
        <section class="editor-section"><h3>Command</h3>
        <label class="field">Command to run<input class="mono" name="command" required value="${esc(row.command)}" placeholder="python triage.py {{event.file}}">
        <small>Insert the event file variable as an argument to pass that execution’s JSON file to your program.</small></label>
        <div class="inline-tools">${btn('Insert {{event.file}}','insert-file')}${btn('Show payload','payload')}<small>Payload fields depend on the event.</small></div>
        <div id="payload-preview" hidden></div></section></div>
        ${dialogFoot('editor','<button class="primary" type="submit">'+(row.id?'Save changes':'Add receiver')+'</button>')}</form>`
    if(!editor.open)editor.showModal()
    ui.initFilters({...row,account:row.account||accounts[0]?.id})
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
    $('#sample-json').textContent=JSON.stringify(examplePayload(kind,$('#receiver-form').elements.account.value),null,2)
}
function openSearch() {
    searchRows=[]
    searchCursor=null
    search.innerHTML=dialogHead('search','Search messages','Search stored messages across connected accounts.')+
        `<div class="dialog-body"><div class="form-grid">
        <input type="search" class="search-input" id="global-query" placeholder="Search messages" aria-label="Search messages" autofocus>
        <label class="field"><select id="search-account" aria-label="Limit search to an account">${accountOptions('',true)}</select></label>
        </div><div id="results" aria-live="polite" class="lower"></div></div>`
    if(!search.open)search.showModal()
    $('#global-query').focus()
    void searchResults()
}
function highlighted(text,query) {
    const i=query ? text.toLowerCase().indexOf(query) : -1
    return i<0 ? esc(text) : esc(text.slice(0,i))+`<mark>${esc(text.slice(i,i+query.length))}</mark>`+esc(text.slice(i+query.length))
}
function paintSearch(query) {
    const results=$('#results')
    if(!results)return
    results.innerHTML=searchRows.length?searchRows.map(m=>`<button class="result" data-action="message" data-id="${esc(m.id)}">
        <strong>${esc(m.chat||'Conversation')}</strong><small>${esc(accountLabel(m.account))} · ${esc(m.sender)} · ${esc(m.time)}</small>
        <p>${highlighted(m.text||m.attachment||'',query.toLowerCase())}</p></button>`).join('')+
        (searchCursor?`<div class="inline-tools">${btn('More results','search-more')}</div>`:''):
        `<p class="muted">${query?'No messages match this search.':'Enter a search term.'}</p>`
}
async function searchResults(more=false) {
    if(!search.open)return
    const query=$('#global-query').value.trim()
    const accountId=$('#search-account').value
    const nextKey=JSON.stringify([query,accountId])
    if(!more||nextKey!==searchKey){
        searchRows=[];searchCursor=null
        if(query)$('#results').innerHTML='<p class="muted">Searching…</p>'
    }
    searchKey=nextKey
    searchController?.abort()
    if(!query){paintSearch(query);return}
    const controller=new AbortController()
    searchController=controller
    $('#results').setAttribute('aria-busy','true')
    try{
        const result=await api.get('/search',{q:query,accountId,cursor:searchCursor},controller.signal)
        if(controller.signal.aborted||!search.open)return
        searchRows.push(...mergeMessages(result.messages||[]))
        searchCursor=result.nextCursor
        paintSearch(query)
    }catch(error){
        if(error.name!=='AbortError'&&search.open)$('#results').textContent=error.message
    }finally{
        if(searchController===controller)$('#results')?.removeAttribute('aria-busy')
    }
}
search.addEventListener('close',()=>{clearTimeout(searchTimer);searchController?.abort()})
function openAccountForm(name='') {
    editor.innerHTML=dialogHead('editor','Add account','Enter a name you’ll recognize in the account list.')+
        `<form id="account-form" class="pairing-flow"><div class="dialog-body">
        <label class="field">Account name<input name="name" value="${esc(name)}" required maxlength="80" autocomplete="off" autofocus></label></div>
        ${dialogFoot('editor','<button class="primary" type="submit">Continue to QR code</button>')}</form>`
    if(!editor.open)editor.showModal()
    $('#account-form input').focus()
}
async function showPairing(name, accountId=null, repair=false, pendingId=null) {
    const sequence=++pairingSequence
    const form=$('#account-form')
    if(form)form.querySelector('[type=submit]').disabled=true
    if(accountId||pendingId){
        editor.innerHTML=dialogHead('editor','Link WhatsApp',esc(name))+'<p class="dialog-body" role="status">Preparing the QR code…</p>'
        if(!editor.open)editor.showModal()
    }
    const result=pendingId?{id:pendingId}:accountId?await perform('pair.resume',{accountId,repair}):await perform('pair.start',{name})
    if(!result?.id){
        if(form?.isConnected)form.querySelector('[type=submit]').disabled=false
        else if(accountId&&editor.open)editor.close()
        return
    }
    if(sequence!==pairingSequence||!editor.open){
        await perform('pair.cancel',{id:result.id})
        return
    }
    pendingAccount={id:result.id,name,accountId}
    editor.innerHTML=dialogHead('editor','Link WhatsApp',esc(name))+
        `<div class="pairing-flow"><div class="dialog-body">
        <p>On your phone, open WhatsApp and go to <strong>Linked devices → Link a device</strong>. Scan the code below.</p>
        <div class="pairing-code" id="pairing-code"><p class="muted">Preparing the QR code…</p></div>
        <p class="pairing-status" role="status"><span class="pairing-dot" aria-hidden="true"></span><span id="pairing-status">Connecting…</span></p></div>
        <footer class="dialog-foot">${accountId?btn('Close','close','editor'):btn('Back','pairing-back')}</footer></div>`
    $('#editor-title').tabIndex=-1
    $('#editor-title').focus()
    let lastQr=null
    const poll=async()=>{
        const current=pendingAccount
        if(!current||current.id!==result.id||!editor.open)return
        try{
            const status=await api.get('/pair/'+encodeURIComponent(current.id))
            if(pendingAccount!==current||!editor.open)return
            if(status.connected){
                pendingAccount=null
                editor.close()
                await refresh()
                toast('WhatsApp account connected.')
                return
            }
            if(['cancelled','expired','failed','logged_out','recovery_required'].includes(String(status.status).toLowerCase())){
                $('#pairing-status').textContent=status.error||'Pairing ended. Go back to start again.'
                return
            }
            const qr=status.qrDataUrl||status.qr
            if(typeof qr==='string'&&/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(qr)&&qr!==lastQr){
                const image=document.createElement('img')
                image.src=qr
                image.width=220
                image.height=220
                image.alt='WhatsApp pairing QR code'
                $('#pairing-code').replaceChildren(image)
                lastQr=qr
            }
            $('#pairing-status').textContent=lastQr?'Waiting for a scan':'Preparing the QR code…'
        }catch(error){
            if(pendingAccount!==current||!editor.open)return
            $('#pairing-status').textContent=error.message
        }
        pairingTimer=setTimeout(poll,1250)
    }
    void poll()
}
async function cancelPairing() {
    ++pairingSequence
    clearTimeout(pairingTimer)
    const current=pendingAccount
    pendingAccount=null
    if(current)await perform('pair.cancel', {id:current.id})
    return current
}
editor.addEventListener('close',()=>{if(!editor.open)void cancelPairing()})
async function copy(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard.') }
    catch { toast('Clipboard unavailable. You can select and copy the value.') }
}
const openRun = async (id) => {
    const stored=eventLog.flatMap(e=>e.results||[]).find(r=>r.id===id)
    const run=runs.find(r=>r.id===id)||(stored?{...stored,receiver:stored.name,status:displayStatus(stored.status),
        time:displayTime(stored.finishedAt||stored.startedAt)}:null)
    if(!run)return
    const failed=run.status==='Failed'
    detail.innerHTML=dialogHead('detail',esc(run.receiver),`${esc(run.id)} · ${esc(events[run.event]||run.event||run.status)}`)+
        `<div class="dialog-body"><div class="line">${badge(run.status)}<small>${esc(run.time)} · ${run.duration}</small></div>
        <pre class="sample" data-run-output="${esc(id)}">${esc(run.error||run.output||run.result||`Status: ${run.status}`)}</pre>
        ${failed?`<div class="inline-tools">${btn('Retry','retry',id,'primary')}</div>`:''}</div>`
    detail.showModal()
    try {
        const {output,diagnostics}=await api.get('/runs/'+encodeURIComponent(id))
        const result=detail.querySelector('[data-run-output]')
        if(detail.open&&result?.dataset.runOutput===id&&(output||diagnostics)){
            result.textContent=[run.error,output||diagnostics].filter(Boolean).join('\n\n')
        }
    } catch (error) {
        if(detail.open&&detail.querySelector('[data-run-output]')?.dataset.runOutput===id) toast(error.message)
    }
}
document.addEventListener('click',async(e)=>{
    const button=e.target.closest('[data-action]')
    if(!button){
        const tr=e.target.closest('[data-receiver-id]')
        if(tr&&!e.target.closest('a,button,input,select'))openReceiver(receivers.find(r=>r.id===tr.dataset.receiverId))
        return
    }
    const { action,id }=button.dataset
    if(await ui.chooseAction(action,id))return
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
        case 'example':openReceiver({...examples[Number(id)],account:$('#receiver-form').elements.account.value},true);break
        case 'toggle':{
            const receiver=row()
            if(receiver&&await perform('receiver.toggle',{id:receiver.id,enabled:!receiver.enabled}))await refresh()
            break
        }
        case 'payload':showPayload();break
        case 'insert-file':{
            const field=$('#receiver-form input[name=command]')
            if(!field.value.includes('{{event.file}}'))field.value=(field.value+' {{event.file}}').trim()
            field.focus();break
        }
        case 'run':openRun(id);break
        case 'retry':
            if(await perform('receiver.retry',{id})){detail.close();await refresh()}
            break
        case 'search-more':void searchResults(true);break
        case 'message':search.close();ui.showMessageFromSearch(id);break
        case 'add-account':openAccountForm();break
        case 'pair-resume':{
            const account=accounts.find(a=>a.id===id)
            if(account){
                document.getElementById('account-menu-'+id)?.hidePopover()
                await showPairing(account.name,account.id,account.needsPairing)
            }
            break
        }
        case 'pairing-back':{const name=pendingAccount?.name;await cancelPairing();if(editor.open)openAccountForm(name);break}
    }
})
document.addEventListener('input',(e)=>{if(!ui.input(e.target)&&e.target.id==='global-query'){clearTimeout(searchTimer);searchTimer=setTimeout(searchResults,220)}})
document.addEventListener('change',(e)=>{
    if(ui.change(e.target))return
    if(e.target.id==='event-kind'){setPage('events',{account:getRoute().account,event:e.target.value});return}
    if(e.target.id==='search-account')searchResults()
    if(e.target.id==='sample-kind'||(e.target.name==='account'&&e.target.form?.id==='receiver-form'))updatePayload()
    if(e.target.name==='event'&&$('#payload-preview')&&!$('#payload-preview').hidden){$('#payload-preview').hidden=true;showPayload()}
})
document.addEventListener('submit',async(e)=>{
    e.preventDefault()
    const form=e.target
    if(await ui.submit(form))return
    const data=new FormData(form)
    const name=data.get('name')?.trim()
    if(!name){toast('Enter a name.');return}
    if(form.id==='receiver-form'){
        const selected=data.getAll('event')
        if(!selected.length){toast('Select at least one event.');return}
        const values={name,account:data.get('account'),events:selected,command:data.get('command').trim(),
            ...ui.selectedFilters(),chat:'',sender:'',prefix:data.get('prefix')}
        if(!values.command){toast('Enter a command.');return}
        const receiver={...values,id:form.dataset.id||undefined,accountId:values.account}
        if(await perform('receiver.save',{receiver})){editor.close();await refresh();toast('Receiver saved.')}
    } else if(form.id==='account-form'){
        if(accounts.some(account=>account.name.toLowerCase()===name.toLowerCase())){
            toast('An account already uses that name.');return
        }
        await showPairing(name)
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
function openPendingPairing() {
    const {page,pair}=getRoute()
    if(page!=='accounts'||!/^[a-f\d-]{36}$/i.test(pair||'')||editor.open)return
    history.replaceState(null,'','#accounts')
    void showPairing('New account',null,false,pair)
}
window.addEventListener('hashchange',()=>{render();openPendingPairing()})
workspace.innerHTML='<p class="empty" role="status">Connecting to the local WhatsApp service…</p>'
void refresh().then(ok=>{
    if(ok)openPendingPairing()
    else workspace.innerHTML='<p class="empty">Unable to load the dashboard. Reload to try again.</p>'
})
setInterval(async()=>{
    const page=getRoute().page||'accounts'
    if(document.hidden||(page!=='accounts'&&(document.querySelector('dialog[open], :popover-open')||
        document.activeElement?.matches('input,textarea,select,button,a'))))return
    if(await refresh({redraw:false}))void ui.syncPage(page)
},10000)
})()
