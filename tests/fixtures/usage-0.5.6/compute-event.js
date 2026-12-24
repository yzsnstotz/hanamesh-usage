// Usage v0.5.6 src/core/compute-event.ts, compiled and never edited: what a downgraded client runs.
import { computeRouteId, computeTokenFields, tokenCount } from './compute.js';
import { eventIdForSeat, eventNonceForSeat } from './identity.js';
import { isObject, UsageError } from './privacy.js';
const selfReported = { level: 'self-reported', scheme: null, ref: null, receipt: null };
const measurement = (value) => value === null ? { state: 'unavailable', value: null } : { state: 'reported', value };
const measured = ({ state, value }) => ({ state, value });
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const baseFields = ['useEventId', 'provider', 'model', 'calls', 'inputTokens', 'cacheWriteTokens', 'cacheReadTokens', 'outputTokens', 'reasoningTokens'];
const extraFields = ['cacheWrite5mTokens', 'cacheWrite1hTokens'];
export const maxComputeTokensPerEvent = 2147483647;
export function validUsageCompute(value) {
    if (!isObject(value) || typeof value.useEventId !== 'string' || !uuid.test(value.useEventId)
        || !computeRouteId(value.provider, 64) || !computeRouteId(value.model, 128)
        || !baseFields.every(field => Object.hasOwn(value, field)))
        return false;
    const withTtl = extraFields.some(field => Object.hasOwn(value, field));
    const fields = [...baseFields, ...(withTtl ? extraFields : []), ...(Object.hasOwn(value, 'promptTokens') ? ['promptTokens'] : [])];
    if (Object.keys(value).length !== fields.length)
        return false;
    for (const key of ['calls', ...computeTokenFields, 'promptTokens']) {
        if (!fields.includes(key))
            continue;
        const field = value[key];
        if (!isObject(field) || Object.keys(field).length !== 2
            || !(field.state === 'reported' && tokenCount(field.value) !== null && Number(field.value) <= maxComputeTokensPerEvent
                || field.state === 'unavailable' && field.value === null))
            return false;
    }
    const compute = value;
    const shortWrite = compute.cacheWrite5mTokens?.value, longWrite = compute.cacheWrite1hTokens?.value;
    const knownWrites = (shortWrite ?? 0) + (longWrite ?? 0);
    if (compute.cacheWriteTokens.value !== null && knownWrites > compute.cacheWriteTokens.value)
        return false;
    return !(typeof shortWrite === 'number' && typeof longWrite === 'number' && compute.cacheWriteTokens.value !== null
        && shortWrite + longWrite !== compute.cacheWriteTokens.value)
        && !(compute.outputTokens.value !== null && compute.reasoningTokens.value !== null
            && compute.reasoningTokens.value > compute.outputTokens.value);
}
/** C-USAGE caps sum only billable buckets. Ignore overlap with reasoning/TTL detail. */
export function computeTokensForCap(data) {
    const writes = data.cacheWriteTokens.value ?? ((data.cacheWrite5mTokens?.value ?? 0) + (data.cacheWrite1hTokens?.value ?? 0));
    return (data.inputTokens.value ?? 0) + writes + (data.cacheReadTokens.value ?? 0) + (data.outputTokens.value ?? data.reasoningTokens.value ?? 0);
}
export function computeEventForTurn(use, turnKey, occurredAt, usage) {
    const { deviceId, hanaRef, channel } = use;
    const eventId = eventIdForSeat(deviceId, hanaRef, 'compute:' + channel + ':' + turnKey);
    const generation = channel === 'dsh' ? '' : /^g[a-f0-9-]{36}\./.exec(use.nonce)?.[0] ?? '';
    const { calls, inputTokens, cacheWriteTokens, cacheWrite5mTokens, cacheWrite1hTokens, cacheReadTokens, outputTokens, reasoningTokens } = usage;
    const compute = {
        useEventId: use.eventId, provider: usage.provider, model: usage.model,
        calls: measurement(calls), inputTokens: measurement(inputTokens), cacheWriteTokens: measurement(cacheWriteTokens),
        ...(cacheWrite5mTokens !== null && cacheWrite1hTokens !== null
            ? { cacheWrite5mTokens: measurement(cacheWrite5mTokens), cacheWrite1hTokens: measurement(cacheWrite1hTokens) } : {}),
        cacheReadTokens: measurement(cacheReadTokens), outputTokens: measurement(outputTokens), reasoningTokens: measurement(reasoningTokens),
        ...(typeof usage.promptTokens === 'number' ? { promptTokens: measurement(usage.promptTokens) } : {}),
    };
    if (!validUsageCompute(compute) || computeTokensForCap(compute) > maxComputeTokensPerEvent || !uuid.test(eventId)
        || use.eventId === eventId || (channel !== 'dsh' && !generation))
        throw new UsageError('INVALID_COMPUTE_USAGE');
    const source = use.channel === 'dsh' ? { channel: use.channel } : {
        channel: use.channel, feature: use.feature, success: use.success,
        ...(use.remotePluginId !== undefined && use.remotePluginName !== undefined
            ? { remotePluginId: use.remotePluginId, remotePluginName: use.remotePluginName } : {}),
    };
    return { deviceId, hanaRef, action: 'compute', occurredAt, eventId, nonce: generation + eventNonceForSeat(eventId),
        ...source, compute, evidence: { ...selfReported } };
}
/** C-USAGE v2 compute signing order, pinned by the provider's conformance vector. */
export function computeSigningJSON(event) {
    const { deviceId, hanaRef, action, occurredAt, eventId, nonce, channel, compute } = event;
    return JSON.stringify({
        deviceId, hanaRef, action, occurredAt, eventId, nonce, channel,
        ...(event.channel === 'dsh' ? {} : { feature: event.feature, success: event.success,
            remotePluginId: event.remotePluginId, remotePluginName: event.remotePluginName }),
        compute: {
            useEventId: compute.useEventId, provider: compute.provider, model: compute.model, calls: measured(compute.calls),
            inputTokens: measured(compute.inputTokens), cacheWriteTokens: measured(compute.cacheWriteTokens),
            cacheWrite5mTokens: compute.cacheWrite5mTokens && measured(compute.cacheWrite5mTokens),
            cacheWrite1hTokens: compute.cacheWrite1hTokens && measured(compute.cacheWrite1hTokens),
            cacheReadTokens: measured(compute.cacheReadTokens), outputTokens: measured(compute.outputTokens),
            reasoningTokens: measured(compute.reasoningTokens),
            promptTokens: compute.promptTokens && measured(compute.promptTokens),
        },
        evidence: selfReported,
    });
}
