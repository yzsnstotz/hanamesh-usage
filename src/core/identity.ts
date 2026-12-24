import { createHash } from 'node:crypto';
import { NS_USAGE } from './pins.js';
import { repositoryKey } from './source-cards.js';

function uuidBytes(value: string): Buffer {
  const hex = value.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new TypeError('INVALID_UUID_NAMESPACE');
  return Buffer.from(hex, 'hex');
}

function uuidv5(name: string): string {
  const bytes = createHash('sha1').update(uuidBytes(NS_USAGE)).update(name, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/** Package names are shared, so an install from a repository is identified by that repository and folder as well.
 * Everything else, and every record made before that, has the id without a source. */
export function eventIdForLoader(deviceId: string, action: 'install' | 'uninstall', hanaRef: string, version: string, sourceKey?: string): string {
  const repository = repositoryKey(sourceKey, hanaRef);
  return uuidv5(JSON.stringify([deviceId, action, hanaRef, version, ...(repository ? [repository] : [])]));
}
export function eventIdForSeat(deviceId: string, sourcePlugin: string, idempotencyKey: string): string {
  return uuidv5(JSON.stringify([deviceId, sourcePlugin, idempotencyKey]));
}
/** Event nonce is identity-scoped, not a request authentication nonce. Same fact,
 * independent buffers: same nonce. Different event id: separate nonce. */
export function eventNonceForSeat(eventId: string): string {
  return `n${createHash('sha256').update(JSON.stringify(['hanamesh-usage:seat-event-nonce:v1', eventId])).digest('base64url')}`;
}
