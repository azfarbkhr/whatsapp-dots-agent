import {
    decodePatches,
    decodeSyncdSnapshot,
    extractSyncdPatches,
    newLTHashState,
    processSyncAction,
    S_WHATSAPP_NET,
} from '@whiskeysockets/baileys'

const CONTACT_COLLECTION = 'critical_unblock_low'

export async function readSavedContacts(socket, logger) {
    const keys = socket.authState.keys
    const getSyncKey = async id => (await keys.get('app-state-sync-key', [id]))[id]
    let state = newLTHashState()
    const mutations = new Map()
    // Replay the contact collection without changing the regular sync cursor or
    // re-emitting other app-state mutations from the snapshot.
    for (let page = 0; page < 20; page++) {
        const response = await socket.query({
            tag: 'iq',
            attrs: { to: S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' },
            content: [{ tag: 'sync', attrs: {}, content: [{
                tag: 'collection', attrs: {
                    name: CONTACT_COLLECTION,
                    version: String(state.version),
                    return_snapshot: String(page === 0),
                },
            }] }],
        })
        const collection = (await extractSyncdPatches(response, {}))[CONTACT_COLLECTION]
        if (!collection) throw new Error('WhatsApp returned no contact sync collection.')
        if (collection.snapshot) {
            const decoded = await decodeSyncdSnapshot(CONTACT_COLLECTION, collection.snapshot, getSyncKey, undefined, true, logger)
            state = decoded.state
            mutations.clear()
            for (const entry of Object.entries(decoded.mutationMap)) mutations.set(...entry)
        }
        if (collection.patches.length) {
            const decoded = await decodePatches(CONTACT_COLLECTION, collection.patches, state, getSyncKey, {}, undefined, logger, true)
            state = decoded.state
            for (const entry of Object.entries(decoded.mutationMap)) mutations.set(...entry)
        }
        if (!collection.hasMorePatches) {
            const contacts = []
            for (const mutation of mutations.values()) {
                const action = mutation.syncAction.value
                if (action?.contactAction || action?.lidContactAction) {
                    const events = { emit: (event, entries) => {
                        if (event !== 'contacts.upsert') return
                        const syncToPhone = action.contactAction?.saveOnPrimaryAddressbook
                        contacts.push(...entries.map(contact => ({ ...contact, syncToPhone })))
                    } }
                    processSyncAction(mutation, events, socket.user, undefined, logger)
                }
            }
            return contacts
        }
    }
    throw new Error('WhatsApp contact sync did not finish downloading.')
}
