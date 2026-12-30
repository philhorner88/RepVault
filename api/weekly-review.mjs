import { createHash, timingSafeEqual } from 'node:crypto';

// SHA-256 of a random 256-bit personal pairing code. Override to rotate,
// or set ATHLETEOS_REVIEW_SHA256 to "disabled" to revoke access.
const verifier = process.env.ATHLETEOS_REVIEW_SHA256 ?? 'bb1445c266a56876389d796356190fe81347175d864d79f152aadbc9ac1e0f64';
function authenticated(request) {
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') || '');
  return Boolean(match && /^[0-9a-f]{64}$/.test(verifier) &&
    timingSafeEqual(createHash('sha256').update(match[1]).digest(), Buffer.from(verifier, 'hex')));
}

function exact(obj, fields) {
  return obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === fields.length && fields.every(k => Object.hasOwn(obj, k));
}
const limits = {days:7, logSessions:70, logMinutes:10080, strengthSets:1400,
  runs:70, runMinutes:10080, rides:70, rideMinutes:10080};
function validWeek(w) {
  return exact(w, Object.keys(limits)) && Object.entries(limits).every(([key,max]) =>
    Number.isInteger(w[key]) && w[key] >= 0 && w[key] <= max) &&
    w.days > 0 && w.logSessions + w.runs + w.rides > 0 &&
    w.logMinutes + w.runMinutes + w.rideMinutes <= w.days * 1440 &&
    (w.logSessions > 0 || (!w.logMinutes && !w.strengthSets)) &&
    (w.runs > 0) === (w.runMinutes > 0) && (w.rides > 0) === (w.rideMinutes > 0);
}

// Bound paid calls and concurrent work per warm function instance.
let active = false;
let calls = [];
function retryAfter(now) {
  calls = calls.filter(t => t > now - 86400000);
  const delay = Math.max(active ? 5000 : 0, calls.length >= 10 ? calls[0]+86400000-now : 0,
    calls.length >= 3 ? calls.at(-3)+900000-now : 0);
  return Math.ceil(delay / 1000);
}

const instructions = [
  'Write a concise weekly training review for the athlete using only these recorded totals.',
  'days is the number of calendar days covered so far. previous, if present, covers a full prior week.',
  'logSessions and logMinutes refer to local workout logs. strengthSets counts sets with reps.',
  'runs and rides are cached activities with durations. Missing or zero records do not prove inactivity.',
  'Do not sum overlapping sources, extrapolate a partial week, or infer intensity, fitness, illness or goals.',
  'Give one specific observation and exactly two practical, conservative programming suggestions for next week.',
  'Avoid medical advice, invented details, prescriptive loads, URLs and markdown. Use plain English, under 120 words.'
].join(' ');
const schema = {type:'object', additionalProperties:false, required:['review','recommendations'],
  properties:{review:{type:'string'},recommendations:{type:'array',minItems:2,maxItems:2,items:{type:'string'}}}};

function reply(status, body, headers={}) {
  return Response.json(body, {status, headers:{'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff', ...headers}});
}
export default {
  async fetch(req) {
    if (req.method !== 'POST') return reply(405,{error:'post_only'},{Allow:'POST'});
    if (!authenticated(req)) return reply(401,{error:'pairing_required'},{'WWW-Authenticate':'Bearer'});
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') || ''))
      return reply(415,{error:'json_required'});
    const length = Number(req.headers.get('content-length'));
    if (length > 2048) return reply(413,{error:'too_large'});
    let body;
    try {
      const raw = await req.arrayBuffer();
      if (raw.byteLength > 2048) return reply(413,{error:'too_large'});
      body = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    } catch { return reply(400,{error:'invalid_json'}); }
    if (!(exact(body,['current']) || exact(body,['current','previous'])) ||
        !validWeek(body.current) || ('previous' in body && (!validWeek(body.previous) || body.previous.days !== 7)))
      return reply(400,{error:'invalid_summary'});
    const key = process.env.OPENAI_API_KEY;
    if (!key) return reply(503,{error:'not_configured'});
    const now = Date.now(), delay = retryAfter(now);
    if (delay) return reply(429,{error:'rate_limit'},{'Retry-After':String(delay)});
    active = true;
    calls.push(now);
    try {
      const response = await globalThis.fetch('https://api.openai.com/v1/responses',{
        method:'POST', redirect:'error', signal:AbortSignal.timeout(22000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
        body:JSON.stringify({model:'gpt-4.1-mini',store:false,instructions,
          input:JSON.stringify(body),max_output_tokens:450,
          text:{format:{type:'json_schema',name:'weekly_review',strict:true,schema}}})
      });
      if (response.status === 429) {
        const info = await response.json().catch(()=>null);
        return reply(503,{error:info?.error?.code === 'insufficient_quota' ? 'provider_quota' : 'provider_busy'});
      }
      if (!response.ok) return reply(502,{error:response.status===401?'provider_auth':'provider_unavailable'});
      const data = await response.json();
      if (data.status !== 'completed') throw Error();
      const message = data.output.find(item => item.type === 'message');
      const result = JSON.parse(message.content.find(c=>c.type==='output_text').text);
      if (!exact(result,['review','recommendations']) || !Array.isArray(result.recommendations) ||
          result.recommendations.length !== 2 ||
          ![result.review,...result.recommendations].every(v=>typeof v==='string' && v.trim() && v.length<=900))
        throw Error();
      return reply(200,result);
    } catch { return reply(502,{error:'review_unavailable'}); }
    finally { active = false; }
  }
};
