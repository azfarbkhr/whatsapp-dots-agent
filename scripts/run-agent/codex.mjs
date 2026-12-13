import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

const efforts = ['minimal','low','medium','high','xhigh']
const usage = 'Usage: node scripts/run-agent/codex.mjs --prompt-file PATH --event-file PATH'
    + ' [--reasoning-effort minimal|low|medium|high|xhigh]'

function readInput() {
    const { values } = parseArgs({
        options: {
            'prompt-file': { type: 'string' },
            'event-file': { type: 'string' },
            'reasoning-effort': { type: 'string', default: 'low' },
            help: { type: 'boolean', short: 'h' },
        },
    })
    if (values.help) {
        console.log(usage)
        process.exit(0)
    }

    const { 'prompt-file': promptFile, 'event-file': eventFile, 'reasoning-effort': effort } = values
    if (!promptFile?.trim() || !eventFile?.trim()) {
        throw new Error('Both --prompt-file and --event-file are required.')
    }

    const prompt = readFileSync(promptFile, 'utf8').replace(/^\uFEFF/, '').trim()
    if (!prompt) throw new Error(`Prompt file is empty: ${promptFile}`)

    if (!efforts.includes(effort)) throw new Error('Choose a supported reasoning effort.')
    return { prompt, eventFile: resolve(eventFile), effort }
}

let input
try {
    input = readInput()
} catch (error) {
    console.error(error.message)
    console.error(usage)
    process.exit(2)
}

const effortConfig = `model_reasoning_effort="${input.effort}"`
runPrompt()

function runPrompt() {
    const codex = spawn('codex', [
        'exec', '--dangerously-bypass-approvals-and-sandbox', '-c', effortConfig,
        '--skip-git-repo-check', '--color', 'never', '-',
    ], {
        stdio: ['pipe', 'inherit', 'pipe'],
        timeout: 60 * 60 * 1000,
    })

    let diagnostics = ''
    let runError
    codex.stderr.setEncoding('utf8').on('data', (chunk) => {
        diagnostics = (diagnostics + chunk).slice(-65_536)
    })
    codex.on('error', (error) => {
        runError = error
    })
    codex.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') runError ??= error
    })
    codex.once('close', (code, signal) => {
        if (code === 0 && !runError) return

        if (diagnostics) process.stderr.write(diagnostics)
        if (runError) console.error(`Could not run Codex: ${runError.message}`)
        if (signal) console.error(`Codex was stopped (${signal}).`)
        process.exitCode = code || 1
    })
    codex.stdin.end([
        input.prompt,
        'Read the WhatsApp event at the following path and use it as input data for the task above.',
        JSON.stringify(input.eventFile),
    ].join('\n\n'))
}
