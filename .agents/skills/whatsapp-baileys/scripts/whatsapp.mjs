import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { CONSOLE_URL } from '../../../../src/local-address.js'

const root = new URL('../../../../',import.meta.url)
const controlFile = new URL('.control/control.json',root)
const launcher = new URL('src/launch.mjs',root)
const listing = ['account','query','limit','cursor']
const commands = {
    start:[], stop:[], status:[], accounts:[],
    'account-add':['name'], 'pair-status':['id'], 'pair-cancel':['id'],
    'account-delete':['account'], 'account-sync':['account'],
    chats:[...listing,'type'], contacts:listing,
    'contact-add':['account','name','phone'],
    'group-join':['account','invite'],
    messages:[...listing,'chat','sender','direction','media','since','until','before'],
    'media-download':['account','ref'], send:['account','chat','text','request-id'], outbox:['account','request-id'],
    'automation-list':['account','limit','cursor'],
    'automation-add':['account','name','event','command','command-file','chat','sender','prefix','enable'],
    'automation-enable':['id'], 'automation-disable':['id'],
}
const help = `Usage: node .agents/skills/whatsapp-baileys/scripts/whatsapp.mjs <command> [options]

  start | stop | status | accounts
  account-add --name NAME
  pair-status | pair-cancel --id PAIRING_ID
  account-sync | account-delete --account ACCOUNT_ID
  chats --account ACCOUNT_ID [--query TEXT] [--type direct|group] [--limit 100] [--cursor CURSOR]
  group-join --account ACCOUNT_ID --invite INVITE_URL
  contacts --account ACCOUNT_ID [--query TEXT] [--limit 100] [--cursor CURSOR]
  contact-add --account ACCOUNT_ID --name NAME --phone INTERNATIONAL_NUMBER
  messages --account ACCOUNT_ID --chat CHAT_ID [--query TEXT] [--sender SENDER_ID]
      [--direction in|out] [--media KIND] [--since DATE] [--until DATE] [--before MESSAGE_REF] [--limit 100] [--cursor CURSOR]
  media-download --account ACCOUNT_ID --ref MESSAGE_REF
  send --account ACCOUNT_ID --chat CHAT_ID --text TEXT --request-id UNIQUE_ID
  outbox --account ACCOUNT_ID [--request-id UNIQUE_ID]
  automation-list [--account ACCOUNT_ID] [--limit 100] [--cursor CURSOR]
  automation-add --account ACCOUNT_ID --name NAME --event EVENT [--event EVENT...]
      --command COMMAND (or --command-file PATH) [--chat CHAT_ID...] [--sender SENDER_ID...] [--prefix TEXT] [--enable]
  automation-enable | automation-disable --id AUTOMATION_ID

Outputs JSON. See SKILL.md for pairing, filters, and retry behavior.`

class OfflineError extends Error {}
class StartingError extends Error {}
class RequestTimeoutError extends Error {}

async function request(path, { method = 'GET', scope = 'read', body, timeout = 90_000, interruptedMessage } = {}) {
    let token
    try {
        const config = JSON.parse(await readFile(controlFile,'utf8'))
        token = config[scope+'Token']
    } catch (error) {
        if (error.code !== 'ENOENT') throw new Error('Cannot read this installation’s local control configuration.')
    }
    let response
    try {
        response = await fetch(new URL(path,CONSOLE_URL),{
            method, redirect:'error', signal:AbortSignal.timeout(timeout),
            headers:{Connection:'close',...(token && {Authorization:'Bearer '+token}),...(body && {'Content-Type':'application/json'})},
            body:body && JSON.stringify(body),
        })
    } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') throw new OfflineError('WhatsApp is stopped. Run the start command.')
        const RequestError = error.name === 'TimeoutError' ? RequestTimeoutError : Error
        throw new RequestError(interruptedMessage || 'The local request did not finish. Check status or the outbox before attempting a write again.')
    }
    const result = await response.json().catch(() => null)
    if (response.status === 503) throw new StartingError('WhatsApp is starting.')
    if (response.status === 401) throw new Error('This installation could not authenticate to the service on port 3211.')
    if (response.status === 404 && !result) throw new Error('This command needs the current WhatsApp build. Restart the service.')
    if (!response.ok || !result || result.ok === false) {
        throw new Error(result?.error || `Local request failed (HTTP ${response.status}).`)
    }
    return result
}

const status = () => request('/api/v1/status',{timeout:2000})
const post = (path,body,scope='manage') => request(path,{method:'POST',body,scope})
const action = (name,body) => post('/api/v1/local/action',{action:name,...body})

async function start() {
    let launchNeeded = false
    try {
        return {status:'running',alreadyRunning:true,...await status()}
    } catch (error) {
        if (error instanceof OfflineError) launchNeeded = true
        else if (!(error instanceof StartingError || error instanceof RequestTimeoutError)) throw error
    }
    let failed = false
    if (launchNeeded) {
        const child = spawn(process.execPath,[fileURLToPath(launcher),'--no-browser'],{
            cwd:fileURLToPath(root),detached:true,stdio:'ignore',windowsHide:true,
        })
        child.on('error',()=>{failed=true})
        child.on('exit',code=>{failed=code !== 0})
        child.unref()
    }
    const deadline = Date.now()+180_000
    while (Date.now()<deadline && !failed) {
        await delay(500)
        try {
            return {status:'running',...await status()}
        } catch (error) {
            if (!(error instanceof OfflineError || error instanceof StartingError || error instanceof RequestTimeoutError)) throw error
        }
    }
    throw new Error('WhatsApp did not start. Open Start WhatsApp.cmd to see the startup error.')
}

async function stop() {
    try {
        await request('/api/v1/service/stop',{method:'POST',scope:'manage'})
    } catch (error) {
        if (error instanceof OfflineError) return {status:'stopped',alreadyStopped:true}
        throw error
    }
    const deadline = Date.now()+30_000
    while (Date.now()<deadline) {
        await delay(250)
        try { await status() } catch (error) {
            if (error instanceof OfflineError) return {status:'stopped'}
            throw error
        }
    }
    throw new Error('Shutdown was requested. The service has not exited yet.')
}

function dateSeconds(value,end) {
    if (!value || /^\d+$/.test(value)) return value
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('Dates must use YYYY-MM-DD or Unix seconds.')
    const date = new Date(value + (end ? 'T23:59:59Z' : 'T00:00:00Z'))
    if (!Number.isFinite(+date) || date.toISOString().slice(0,10) !== value) throw new Error('Invalid date.')
    return String(+date/1000)
}

function page(collection, filters) {
    const query = new URLSearchParams(Object.entries(filters).filter(([,value])=>value !== undefined))
    return request('/api/v1/local/'+collection+'?'+query)
}

async function run(command, options) {
    function required(name) {
        const value = options[name]
        if (!value || (Array.isArray(value) ? !value.length : !value.trim())) throw new Error('Supply --'+name+'.')
        return value
    }
    const accountPath = () => '/api/v1/accounts/'+encodeURIComponent(required('account'))
    const listFilters = () => ({accountId:required('account'),q:options.query,limit:options.limit,cursor:options.cursor})
    switch (command) {
        case 'start': return start()
        case 'stop': return stop()
        case 'status': return status()
        case 'accounts': return request('/api/v1/accounts')
        case 'account-add': {
            const {id} = await action('pair.start',{name:required('name')})
            return {id,status:'pending',pairingUrl:new URL('#accounts?'+new URLSearchParams({pair:id}),CONSOLE_URL).href}
        }
        case 'pair-status': return request('/api/v1/local/pair/'+encodeURIComponent(required('id')),{scope:'manage'})
        case 'pair-cancel': return action('pair.cancel',{id:required('id')})
        case 'account-delete': {
            const path = accountPath()
            const {accounts} = await request('/api/v1/accounts')
            if (!accounts.some(account=>account.id===options.account)) throw new Error('Use an exact linked account ID from accounts.')
            return request(path,{scope:'manage',method:'DELETE'})
        }
        case 'account-sync': return action('account.sync',{accountId:required('account')})
        case 'chats': return page('chats',{...listFilters(),type:options.type})
        case 'group-join': return request(accountPath()+'/groups/join',{
            method:'POST', scope:'manage', body:{invite:required('invite')}, timeout:250_000,
            interruptedMessage:'The local request did not finish. Check WhatsApp for group membership or a pending request before retrying.',
        })
        case 'contacts': return page('contacts',listFilters())
        case 'contact-add': return request(accountPath()+'/contacts',{
            method:'POST', scope:'manage',
            body:{name:required('name'),phone:required('phone'),syncToPhone:true},
            timeout:250_000,
            interruptedMessage:'The contact save did not finish. Check the contact before retrying.',
        })
        case 'messages':
            if (options.direction && !['in','out'].includes(options.direction)) throw new Error('Choose --direction in or out.')
            return page('messages',{...listFilters(),chatId:required('chat'),senderId:options.sender,
                direction:options.direction,media:options.media,since:dateSeconds(options.since),until:dateSeconds(options.until,true),
                before:options.before})
        case 'media-download':
            return (await action('media.download',{accountId:required('account'),ref:required('ref')})).result
        case 'send': {
            const chat = required('chat')
            if (!/^\d+(?:[:-]\d+)?@(s\.whatsapp\.net|lid|g\.us)$/.test(chat)) throw new Error('Use the exact chat ID from chats.')
            const id = required('request-id')
            if (id.length > 120) throw new Error('Use a request ID of at most 120 characters.')
            return post(accountPath()+'/send',{target:chat,text:required('text'),idempotencyKey:'cli:'+id},'send')
        }
        case 'outbox': return request(accountPath()+'/outbox' + (options['request-id']
            ? '?' + new URLSearchParams({requestId:options['request-id']}) : ''))
        case 'automation-list': return page('receivers',{accountId:options.account,limit:options.limit,cursor:options.cursor})
        case 'automation-add': {
            if (Boolean(options.command) === Boolean(options['command-file'])) throw new Error('Supply either --command or --command-file.')
            const line = options.command ?? (await readFile(options['command-file'],'utf8')).replace(/^\uFEFF/,'').trim()
            const {result} = await action('receiver.save',{receiver:{accountId:required('account'),name:required('name'),
                events:required('event'),command:line,chatIds:options.chat,senderIds:options.sender,prefix:options.prefix}})
            if (!options.enable) return result
            try {
                return (await action('receiver.toggle',{id:result.id,enabled:true})).result
            } catch (error) {
                throw new Error(`Automation ${result.id} was saved. Could not verify that it was enabled. ${error.message}`)
            }
        }
        case 'automation-enable':
        case 'automation-disable':
            return (await action('receiver.toggle',{id:required('id'),enabled:command==='automation-enable'})).result
    }
}

try {
    const [command,...args] = process.argv.slice(2)
    if (!command || ['help','--help','-h'].includes(command) || args.includes('--help')) console.log(help)
    else {
        if (!Object.hasOwn(commands,command)) throw new Error('Unknown command. Run help for usage.')
        const multiple = command === 'automation-add' ? ['event','chat','sender'] : []
        const {values} = parseArgs({args,options:Object.fromEntries(commands[command].map(key=>
            [key,{type:key==='enable'?'boolean':'string',multiple:multiple.includes(key)}]))})
        console.log(JSON.stringify(await run(command,values),null,2))
    }
} catch (error) {
    console.error(JSON.stringify({ok:false,error:error.message}))
    process.exitCode = 1
}
