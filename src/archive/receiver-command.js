// Tokenize a command line without expanding environment variables or shell syntax.
export function parseReceiverCommand(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 10_000 || /[\x00-\x1f]/.test(text)) {
        throw new Error('Enter a single command line.')
    }
    const args = []
    let token = '', quote = '', active = false
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]
        if (ch === '"' || ch === "'") {
            if (!quote) {
                quote = ch
                active = true
                continue
            }
            if (quote === ch) {
                quote = ''
                continue
            }
        }
        if (ch === '\\' && quote !== "'") {
            // Windows paths ending in backslashes use paired backslashes before a quote.
            let count = 1
            for (;text[i + count] === '\\';count += 1) { /* scan the run */ }
            if (text[i + count] === '"') {
                token += '\\'.repeat(Math.floor(count / 2))
                i += count - 1
                if (count % 2) { token += '"'; i += 1 }
                active = true
                continue
            }
        }
        if (!quote && /\s/.test(ch)) {
            if (active) args.push(token)
            token = ''
            active = false
        } else {
            token += ch
            active = true
        }
    }
    if (quote) throw new Error('Close the quoted argument in the command.')
    if (active) args.push(token)
    const executable = args.shift()
    if (!executable || executable.includes('{{') || args.length > 64 || args.some(arg => arg.length > 4000)) {
        throw new Error('Use a fixed executable and up to 64 arguments.')
    }
    if (/\.(?:bat|cmd)$/i.test(executable)) {
        throw new Error('Use an executable such as node.exe or python.exe for your script.')
    }
    return { executable, args }
}
