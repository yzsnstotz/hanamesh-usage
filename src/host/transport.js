// @ts-check
import { UsageError, exportEventProjection, renderUsage, validateFilter } from '../core/index.js';
/** Build-only optional transport augmentation; public CLI declarations do not require Connection.
 * @typedef {import('@deepseek-ai/dsh-client-connection').HostConnectionService} OptionalConnection
 */
/** @param {URL} url @returns {import('../core/index.js').Filter} */
function parseFilter(url) {
  /** @type {Record<string, string | number>} */
  const filter = {};
  const seen = new Set();
  for (const [key,value] of url.searchParams) {
    if (seen.has(key)) throw new UsageError('INVALID_FILTER');
    seen.add(key);
    if (!['executor','from','to','result','source','quality','offset','limit'].includes(key)) throw new UsageError('INVALID_FILTER');
    if (value === '') continue;
    if (['from','to','offset','limit'].includes(key)) {
      if (!/^\d+$/.test(value)) throw new UsageError('INVALID_FILTER');
      filter[key] = Number(value);
    } else filter[key] = value;
  }
  const output = /** @type {import('../core/index.js').Filter} */ (filter);
  validateFilter(output);
  return output;
}
/** @param {URL} url @returns {{state?: import('../core/index.js').UploadState, limit?: number, after?: string}} */
function parseEventFilter(url) {
  /** @type {Record<string, string | number>} */
  const filter = {};
  const seen = new Set();
  for (const [key,value] of url.searchParams) {
    if (seen.has(key) || !['state','limit','after'].includes(key) || value === '') throw new UsageError('INVALID_FILTER');
    seen.add(key);
    if (key === 'limit') {
      if (!/^\d+$/.test(value)) throw new UsageError('INVALID_FILTER');
      filter.limit = Number(value);
    } else filter[key] = value;
  }
  return /** @type {{state?: import('../core/index.js').UploadState, limit?: number, after?: string}} */ (filter);
}
/** Registered ONLY on Connection's authenticated exact-fetch registry, never raw WebServer.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./contracts.js').UsageService} api
 */
export function mountTransport(ctx, api) {
  const base = '/api/hanamesh/usage';
  for (const [path,method] of [[base,'GET'],[`${base}/view`,'GET'],[`${base}/export`,'POST'],[`${base}/health`,'GET'],[`${base}/events`,'GET'],[`${base}/panel`,'GET'],[`${base}/panel/remote`,'GET'],[`${base}/panel/contributions`,'GET'],[`${base}/panel/plugin-errors`,'POST']]) {
    const dispose = ctx.connection.fetch.register({
      path: /** @type {string} */ (path), methods: [/** @type {'GET'|'POST'} */ (method)], requestBody: 'buffered',
      fetch: async request => {
        const headers = { 'cache-control':'no-store', 'x-content-type-options':'nosniff', 'referrer-policy':'no-referrer', 'content-security-policy':"default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'", 'content-type':'application/json; charset=utf-8' };
        if (request.method !== method) return new Response('{"error":"METHOD_NOT_ALLOWED"}', { status:405, headers });
        try {
          const url = new URL(request.url);
          if(path===`${base}/panel/contributions`){
            const params=[...url.searchParams];
            const cursor=url.searchParams.get('cursor');
            if(params.length>1||(params.length===1&&(!cursor||cursor.length>4096||!/^\d+~[^~]+$/.test(cursor))))throw new UsageError('INVALID_FILTER');
            return new Response(JSON.stringify(await api.contributions(cursor,request.signal)),{headers});
          }
          if(path===`${base}/panel/plugin-errors`){
            // A page of another site cannot send this header or type without a preflight, which nothing here answers.
            if([...url.searchParams].length!==0||request.headers.get('x-hanamesh-client')!=='usage-v1'||request.headers.get('content-type')!=='application/json')throw new UsageError('INVALID_FILTER');
            const body=await request.json().catch(()=>null);
            if(body===null||typeof body!=='object'||Object.keys(body).join()!=='noticeVersion'||body.noticeVersion!==null&&typeof body.noticeVersion!=='string')throw new UsageError('INVALID_FILTER');
            return new Response(JSON.stringify(await api.choosePluginErrors(body.noticeVersion)),{headers});
          }
          if(path===`${base}/panel/remote`){
            if([...url.searchParams].length!==0)throw new UsageError('INVALID_FILTER');
            // Read-only; an unreachable or refusing server is reported in the body as unknown, never as zero.
            return new Response(JSON.stringify(await api.remote()),{headers});
          }
          if(path===`${base}/panel`){
            if([...url.searchParams].length!==0)throw new UsageError('INVALID_FILTER');
            return new Response(JSON.stringify(api.panel()),{headers});
          }
          if (path === `${base}/health`) {
            if ([...url.searchParams].length !== 0) throw new UsageError('INVALID_FILTER');
            return new Response(JSON.stringify(api.health()), { headers });
          }
          if (path === `${base}/events`) {
            const result=api.events(parseEventFilter(url));
            return new Response(JSON.stringify({total:result.total,events:result.events.map(exportEventProjection)}), { headers });
          }
          const filter = parseFilter(url);
          const result = path === `${base}/export` ? api.export(filter) : api.query(filter);
          if (path === `${base}/view`) {
            const eventResult=api.events({limit:1000});
            return new Response(renderUsage(result, {total:eventResult.total,events:eventResult.events.map(exportEventProjection)}, api.health()), { headers:{...headers,'content-type':'text/html; charset=utf-8'} });
          }
          if (path === `${base}/export`) return new Response(JSON.stringify(result), { headers:{...headers,'content-disposition':'attachment; filename="hanamesh-usage.json"'} });
          return new Response(JSON.stringify({ ...result, health:api.health() }), { headers });
        } catch (error) {
          const code = error instanceof UsageError && ['EXPORT_DISABLED','INVALID_FILTER','PLUGIN_ERROR_NOTICE_CHANGED'].includes(error.code) ? error.code : 'USAGE_UNAVAILABLE';
          return new Response(JSON.stringify({error:code}), { status:code === 'EXPORT_DISABLED' ? 403 : code === 'INVALID_FILTER' || code === 'PLUGIN_ERROR_NOTICE_CHANGED' ? 400 : 503, headers });
        }
      },
    });
    ctx.effect(() => dispose);
  }
}
