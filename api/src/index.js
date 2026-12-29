// Human to code — by Ronin Gang Studio
// Keeps the AI key out of the page. Only builds these two prompts: it is not an open proxy.
const ORIGINS = ['https://roningangstudio.github.io', 'https://roningangstudio.com', 'https://www.roningangstudio.com'];
const GEMINI = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-flash-latest'];
const LLAMA = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
// Google's free tier may not serve these countries: they go straight to Workers AI
const NO_FREE_GEMINI = new Set('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO CH GB'.split(' '));

const clean = (x, n) => String(x ?? '').replaceAll('"""', '"').slice(0, n).trim();

function build({ kind, idea, qa, lang }) {
  const L = lang === 'en' ? 'plain English' : 'Rioplatense Spanish (vos)';
  const talk = `Idea, in the person's own words:\n"""${idea}"""` +
    (qa.length ? `\n\nTheir answers:\n${qa.map((x, i) => `${i + 1}. ${x.q}\n   Answer: ${x.a}`).join('\n')}` : '');
  if (kind === 'ask') return `You help a non-technical person who wants software, so that a complete prompt for an AI coding agent can be written next. They get ONE screen of questions, answered by tapping.

${talk}

Write the 3 to 5 questions that would most change what gets built, all at once: who uses it and when; what they see and do; what the first version must have; what it connects to or starts from; how it should look and feel. Only as many as this idea needs.
Rules: each question under 11 words, everyday words, no technical terms, specific to THIS idea, no overlap. Never ask what was already said. Never ask technical decisions. 3 concrete, different answers each, under 6 words, the best one for this person first.
Write in ${L}.
Reply only with JSON: {"questions":[{"q":"...","o":["...","...","..."]}]}`;
  return `Turn this idea into one complete, self-contained prompt for an AI coding agent (Claude Code, Codex, Cursor or similar) that has not seen the conversation.

${talk}

Write in ${L}. Output the prompt only: no introduction, no closing remark, no code fences. Use short headings starting with "# " in this order, dropping any that adds nothing: task; context; expected result (what the person sees and does); before changing anything (inspect the project if one exists, report contradictions); functional requirements (numbered, observable); technical requirements (simplest reliable stack, justified; only components a requirement needs); assumptions (everything the person did not confirm); steps (small, verifiable); constraints (preserve what works, never delete user data, never expose secrets, never invent keys or integrations, ask for what is missing); tests; done when (checklist); final report (what was verified and how, no claims without evidence).
Preserve the person's intention. Do not add features nobody asked for. Never leave a placeholder. Tight and specific: 300 to 550 words. Anything not answered is yours to decide: list it under assumptions.`;
}

// Server-sent events in, plain text out
function plain(stream, pick) {
  let buf = '';
  const dec = new TextDecoder(), enc = new TextEncoder();
  const line = (l, c) => {
    if (!l.startsWith('data:')) return;
    try { const x = pick(JSON.parse(l.slice(5))); if (x) c.enqueue(enc.encode(x)); } catch {}
  };
  return stream.pipeThrough(new TransformStream({
    transform(chunk, c) {
      buf += dec.decode(chunk, { stream: true });
      const parts = buf.split('\n'); buf = parts.pop();
      for (const l of parts) line(l.trim(), c);
    },
    flush(c) { line(buf.trim(), c); },
  }));
}

async function gemini(prompt, kind, env) {
  for (const model of GEMINI) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        ...(kind === 'ask' ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
      }),
    });
    if (r.ok) return plain(r.body, j => j.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join(''));
    console.log('gemini', model, r.status);
    await r.body?.cancel();
  }
  return null;
}

async function llama(prompt, kind, env) {
  const s = await env.AI.run(LLAMA, { messages: [{ role: 'user', content: prompt }], stream: true, max_tokens: kind === 'ask' ? 600 : 1500 });
  return plain(s, j => j.response ?? j.choices?.[0]?.delta?.content);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('origin') || '';
    const ok = ORIGINS.includes(origin);
    const cors = { 'access-control-allow-origin': ok ? origin : ORIGINS[0], 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'origin' };
    const no = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { ...cors, 'content-type': 'application/json' } });
    if (!ok) return no(403, 'origin');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return no(405, 'method');
    if (env.LIMIT) {
      const { success } = await env.LIMIT.limit({ key: req.headers.get('cf-connecting-ip') || 'x' });
      if (!success) return no(429, 'slow down');
    }
    let b;
    try { const raw = await req.text(); if (raw.length > 20000) return no(413, 'too long'); b = JSON.parse(raw); } catch { return no(400, 'json'); }
    const kind = b?.kind === 'ask' ? 'ask' : 'prompt', idea = clean(b?.idea, 4000);
    if (idea.length < 4) return no(400, 'idea');
    const qa = (Array.isArray(b.qa) ? b.qa : []).slice(0, 5).map(x => ({ q: clean(x?.q, 200), a: clean(x?.a, 600) })).filter(x => x.q && x.a);
    const prompt = build({ kind, idea, qa, lang: b.lang });
    let out = null, by = 'google';
    try { if (env.GEMINI_KEY && !NO_FREE_GEMINI.has(req.cf?.country)) out = await gemini(prompt, kind, env); } catch (e) { console.log('gemini', e?.message); }
    if (!out) { by = 'cloudflare'; try { out = await llama(prompt, kind, env); } catch (e) { console.log('llama', e?.message); } }
    if (!out) return no(503, 'no ai left today');
    return new Response(out, { headers: { ...cors, 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-ai': by } });
  },
};
