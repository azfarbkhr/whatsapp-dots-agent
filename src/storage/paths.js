import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SERVICE_DIRECTORY = fileURLToPath(new URL('../../', import.meta.url))

export const CONTROL_DIRECTORY = join(SERVICE_DIRECTORY, '.control')
export const DATA_DIRECTORY = join(SERVICE_DIRECTORY, 'data')
export const DATABASE_FILE = join(DATA_DIRECTORY, 'whatsapp.sqlite')
export const MEDIA_DIRECTORY = join(DATA_DIRECTORY, 'media')

export function storedMediaPath(absolutePath) {
    return join('data', 'media', relative(MEDIA_DIRECTORY, absolutePath))
}

export function resolveStoredMediaPath(value) {
    const match = /^data[\\/]media[\\/](.+)$/i.exec(value || '')
    if (!match || isAbsolute(match[1])) throw new Error('Invalid media cache path.')
    const path = resolve(MEDIA_DIRECTORY, match[1])
    const delta = relative(MEDIA_DIRECTORY, path)
    if (!delta || delta === '..' || delta.startsWith('..' + sep) || isAbsolute(delta)) throw new Error('Invalid media cache path.')
    return path
}
