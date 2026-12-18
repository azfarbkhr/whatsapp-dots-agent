import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import {
    chatModificationToAppPatch,
    decodePatches,
    encodeSyncdPatch,
    newLTHashState,
    proto,
} from '@whiskeysockets/baileys'

test('Baileys preserves the phone address book choice in an encrypted contact patch', async () => {
    const jid = '12025550119@s.whatsapp.net'
    const keyId = randomBytes(8).toString('base64')
    const key = { keyData: randomBytes(32) }
    const getKey = async (id) => id === keyId ? key : undefined

    for (const saveOnPrimaryAddressbook of [true, false]) {
        const contact = { fullName: 'Phone Sync Fixture', pnJid: jid, saveOnPrimaryAddressbook }
        // addOrEditContact uses this same conversion and app-state encoding.
        const request = chatModificationToAppPatch({ contact }, jid)
        assert.equal(request.type, 'critical_unblock_low')
        assert.equal(request.operation, proto.SyncdMutation.SyncdOperation.SET)
        const initial = newLTHashState()
        const { patch, state } = await encodeSyncdPatch(request, keyId, initial, getKey)

        const wire = proto.SyncdPatch.encode(patch).finish()
        const decoded = proto.SyncdPatch.decode(wire)
        // The app-state response supplies the patch version separately from the bytes.
        decoded.version = { version: state.version }
        const { mutationMap } = await decodePatches(request.type, [decoded], initial, getKey, {})
        const [mutation] = Object.values(mutationMap)
        assert.deepEqual(mutation?.index, ['contact', jid])
        const saved = mutation.syncAction.value.contactAction
        assert.equal(saved.fullName, contact.fullName)
        assert.equal(saved.pnJid, jid)
        assert.equal(saved.saveOnPrimaryAddressbook, saveOnPrimaryAddressbook)
    }
})
