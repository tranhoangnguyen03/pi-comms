import { sendToSession } from '../core/session-send.ts';
import type { Envelope } from '../core/schema.ts';
import type { IntercomClient } from './broker/client.ts';

/** The only production send path. Never calls the legacy fuzzy/addressed send. */
export function sendExactSession(client: IntercomClient, approved: (id: string) => boolean, id: string, envelope: Envelope, policy: 'async' | 'live_only' = 'async') {
  return sendToSession(id, envelope, approved, async exact => {
    const matches = (await client.listSessions()).filter(p => p.id === exact);
    if (matches.length > 1) throw new Error('IDENTITY_CONFLICT');
    const peer = matches[0];
    return peer?.endpointEpoch ? { id: peer.id, epoch: peer.endpointEpoch } : policy === 'async' ? { id: exact, epoch: '' } : null;
  }, async (target, payload) => {
    const result = await client.sendExact(target.id, target.epoch || undefined, { messageId: payload.id, text: JSON.stringify(payload) }, policy);
    return { outcome: result.delivered ? 'accepted' : result.outcomeKnown ? 'rejected' : 'unknown', code: result.code, ...(result.delivered ? { delivery: result.delivery as 'queued' | 'socket_delivered' | 'receiver_recorded' } : {}) };
  });
}
