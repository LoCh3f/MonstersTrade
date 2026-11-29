import { CATALOGUE_LANGUAGES } from '../dist/languages.js';
import { operationalEvent } from './security.js';

const languages = new Set(CATALOGUE_LANGUAGES.map(({code})=>code));
const id = /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,99}$/;
const headers = { 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' };

export async function handleSetCatalogue(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.slice('/api/set-catalogue/'.length);
  const [kind,first,second,...other] = path.split('/');
  const validId=value=>id.test(value??'')&&!value.includes('..');
  const valid = path==='top-pulls'||path==='status'
    || kind==='index'&&languages.has(first)&&second===undefined
    || kind==='prices'&&validId(first)&&second===undefined
    || kind==='regional'&&languages.has(first)&&validId(second)&&second.startsWith(`cc-${first}-`)&&!other.length
    || kind==='checklist'&&languages.has(first)&&validId(second)&&!other.length;
  if (!valid || url.search) return Response.json({error:'Invalid catalogue path.'},{status:400,headers});
  if (!env.PRICES_DB) return new Response(null,{status:503,headers});
  try {
    if (path==='status') {
      const active=await env.PRICES_DB.prepare('SELECT generation, published_at AS publishedAt FROM set_catalogue_current WHERE id=1').first();
      return Response.json({available:Boolean(active),...active},{headers});
    }
    const document=await env.PRICES_DB.prepare(`SELECT group_concat(payload,'') AS payload FROM (
      SELECT d.payload FROM set_catalogue_current AS c JOIN set_catalogue_documents AS d
        ON d.generation=c.generation AND d.path=?1 WHERE c.id=1 ORDER BY d.position)`).bind(path).first();
    if (!document?.payload) return new Response(null,{status:404,headers});
    return new Response(request.method==='HEAD'?null:document.payload,{headers:{
      ...headers,'Content-Type':'application/json; charset=utf-8','Cache-Control':'public, max-age=900, stale-if-error=86400',
    }});
  } catch {
    operationalEvent('set-catalogue','request_failure',{status:503});
    return new Response(null,{status:503,headers});
  }
}
