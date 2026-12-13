// scope-voice: the scope tool's "Speak the scope" button.
//
// The scoper talks through the job on site; the fence page transcribes it and posts the words here. Claude Opus
// reads them and fills the fence scope form as structured facts (customer, runs, heights, profile, colour, removal,
// gates, neighbour). It never invents a fact: anything not said comes back as a question or an assumption for the
// scoper to check. The page then enters the facts through its own setters, the same way a scoper fills the form.
//
// POST /scope-voice  { trade: "fence", transcript: string, allowed?: { ... the page's own allowed values } }
// Auth: a signed-in staff user's Supabase JWT (the page's own sign-in), checked in the handler. Nothing is saved,
// sent or priced here.
// Deploy: --no-verify-jwt (the handler checks the JWT itself; the browser's CORS preflight carries none).
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
const ANTHROPIC_API_KEY = Deno.env.get('ANTHROPIC_API_KEY') ?? ''
const MODEL = Deno.env.get('SCOPE_VOICE_MODEL') ?? 'claude-opus-5-5'
const MAX_TRANSCRIPT = 20000

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

export const FENCE_TOOL = {
  name: 'fence_scope',
  description: 'Fill the fence scope form with exactly what the scoper said. Leave out any field that was not said.',
  input_schema: {
    type: 'object',
    properties: {
      customer: { type: 'string', description: "Customer's full name" },
      address: { type: 'string', description: 'Site address' },
      phone: { type: 'string' },
      email: { type: 'string' },
      panelSystem: { type: 'string', description: "Maker of the fence, one of allowed.panelSystem (R&R is 'RNR')" },
      profile: { type: 'string', description: 'Sheet profile, one of allowed.profiles for that maker' },
      colour: { type: 'string', description: 'Colorbond colour, one of allowed.colours' },
      heightMm: { type: 'number', description: 'Fence height in mm for every run, e.g. 1800' },
      runs: {
        type: 'array',
        description: 'Each run of fence in the order said',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Short name, e.g. Left side, Rear, Front' },
            lengthM: { type: 'number' },
            heightMm: { type: 'number', description: 'Only if this run differs from heightMm' },
            fallMm: { type: 'number', description: 'Fall of the ground along the run, mm, only if said' },
            plinthsPerPanel: { type: 'number', description: 'Only if this run differs from plinthsPerPanel' },
            removal: {
              type: 'array',
              description: 'Old fence to take out on this run, only if said',
              items: { type: 'object', properties: { type: { type: 'string', description: 'one of allowed.removalTypes' }, lengthM: { type: 'number' } }, required: ['type'] },
            },
          },
          required: ['lengthM'],
        },
      },
      gates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            run: { type: 'number', description: 'Which run, counted from 1' },
            after: { description: "'start', 'end', or the panel number it comes after" },
            type: { type: 'string', enum: ['pedestrian', 'double', 'sliding'] },
            widthMm: { type: 'number' },
            heightMm: { type: 'number', description: 'Only if said; any height 600 to 2100' },
          },
          required: ['run', 'type'],
        },
      },
      plinthsPerPanel: { type: 'number', description: 'Plinths under each panel on every run, only if said (e.g. "one plinth per panel" = 1)' },
      extras: {
        type: 'array',
        description: 'Extra work or items said on site that are not fence parts, e.g. extra labour for a tree near the line',
        items: {
          type: 'object',
          properties: {
            desc: { type: 'string', description: 'Short line for the quote, e.g. Extra labour: tree near the fence line, incl. removing roots' },
            kind: { type: 'string', enum: ['labour', 'material'] },
            qty: { type: 'number', description: 'Hours for labour, else how many' },
            unit: { type: 'string', enum: ['hrs', 'each'] },
            sellEach: { type: 'number', description: 'Sell price ex GST per hour or each, only if said' },
            costEach: { type: 'number', description: 'Our cost per hour (whole crew) or each, only if said' },
          },
          required: ['desc', 'kind'],
        },
      },
      neighbourShare: { type: 'boolean', description: 'True if a neighbour shares the cost of any run' },
      notes: { type: 'string', description: 'Anything said that does not fit a field, word for word where possible' },
      questions: { type: 'array', items: { type: 'string' }, description: 'Short questions for what a quote needs but was not said or was unclear' },
      assumed: { type: 'array', items: { type: 'string' }, description: 'Anything you read into the words that the scoper should check' },
    },
    required: ['runs', 'questions', 'assumed'],
  },
}

const SYSTEM = `You fill in a Colorbond fence scope form for SecureWorks Fencing in Perth, Western Australia, from what a scoper said on site (speech-to-text, so expect mis-heard words, e.g. "monument" for Monument, "rid side" for Ridgeside, "super six" for an asbestos fence).
Rules:
- Use only what was said. Never guess a length, height, colour, maker or gate. Leave a field out if it was not said, and add a short question for anything a quote needs (customer, address, phone, runs and lengths, height, maker, profile, colour).
- Use the allowed values given, matching what was said to the nearest one, and say so under assumed when the match was not exact.
- Metres for run lengths, millimetres for heights, widths and fall. "1.8" high means 1800.
- Put each thing you read into the words that the scoper should check under assumed, in plain words.
- Add up extra hours said in more than one breath (e.g. 2 hours for a tree plus 1 more for its roots = 3 hrs) and say so under assumed.
- Always answer by calling fence_scope once.`

async function staffUser(req: Request): Promise<string | null> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (!token || !SUPABASE_URL || !SUPABASE_SERVICE_KEY) return null
  const client = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY)
  const { data, error } = await client.auth.getUser(token)
  if (error || !data?.user) return null
  const { data: profile } = await client.from('users').select('id, role').eq('id', data.user.id).maybeSingle()
  return profile ? data.user.id : null
}

export async function readScope(transcript: string, allowed: unknown, fetcher: typeof fetch = fetch) {
  // paid-ai-register: scope-voice-fill
  const res = await fetcher('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4000,
      system: SYSTEM,
      tools: [FENCE_TOOL],
      tool_choice: { type: 'tool', name: 'fence_scope' },
      messages: [{ role: 'user', content: `Allowed values:\n${JSON.stringify(allowed ?? {})}\n\nWhat the scoper said:\n"""${transcript}"""` }],
    }),
  })
  if (!res.ok) throw new Error(`AI call failed (${res.status}): ${(await res.text()).slice(0, 300)}`)
  const body = await res.json()
  const use = (body.content ?? []).find((c: { type: string }) => c.type === 'tool_use')
  if (!use) throw new Error('The AI gave no scope back.')
  return use.input
}

if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405)
  if (!ANTHROPIC_API_KEY) return json({ ok: false, error: 'The AI key is not set on the server.' }, 503)
  const userId = await staffUser(req)
  if (!userId) return json({ ok: false, error: 'Sign in to the scope tool first.' }, 401)
  let body: { trade?: string; transcript?: string; allowed?: unknown }
  try { body = await req.json() } catch { return json({ ok: false, error: 'The body is not JSON.' }, 400) }
  const transcript = String(body.transcript ?? '').trim()
  if (body.trade !== 'fence') return json({ ok: false, error: 'Only fence scopes for now.' }, 400)
  if (transcript.length < 5) return json({ ok: false, error: 'Nothing was heard.' }, 400)
  if (transcript.length > MAX_TRANSCRIPT) return json({ ok: false, error: 'That is too long for one go.' }, 413)
  try {
    const scope = await readScope(transcript, body.allowed)
    console.log(JSON.stringify({ fn: 'scope-voice', actor: `user:${userId}`, chars: transcript.length, runs: scope?.runs?.length ?? 0 }))
    return json({ ok: true, model: MODEL, scope })
  } catch (e) {
    return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 502)
  }
})
