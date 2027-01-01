#!/usr/bin/env node
import { asrAudio, asrModelId, asrModels } from './asr-audio.mjs';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

const base = new URL(process.env.UYDI_BASE_URL || 'https://uydi.com');
const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
if ((base.protocol !== 'https:' && !(loopback && base.protocol === 'http:')) ||
    base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
  throw new Error('UYDI_BASE_URL must be an HTTPS origin or a local development server.');
}
const credentialsFile = join(process.env.UYDI_CONFIG_DIR || join(homedir(), '.uydi'), 'credentials.json');
const outputDirectory = resolve(process.env.UYDI_OUTPUT_DIR || join(homedir(), 'Downloads', 'Uydi'));
const audio4 = 'uydi-audio-4-tts';
const model = z.string().max(100).regex(/^uydi-(?:audio|echo)-[a-z0-9.-]+$/)
  .describe('Public model ID from uydi_voice_models, e.g. uydi-audio-4-tts. Must match the selected voice.');
// The live catalog owns the supported combinations, including regional and dialect codes.
const language = z.string().regex(/^(?!all$)[a-z]{2,3}(?:-[a-z]{2,4}){0,2}$/)
  .describe('Lowercase code listed for this voice, e.g. en, zh, zh-yue, zh-cmn-tw or en-gb.');
const settings = z.strictObject({
  duration: z.number().min(0).max(60).optional().describe('UYDI 4 target in seconds. Fractions allowed. Omit or use 0 for automatic timing. Keep rate at 1 for timing.'),
  speechMode: z.enum(['prosody', 'similarity']).optional().describe('UYDI 4 defaults to prosody. Only a UYDI 4 clone can use similarity to match the sample’s rhythm and tone.'),
  instruction: z.string().trim().max(500).optional().describe('Delivery direction. For UYDI 4 use up to 100 units, counting Han characters twice.'),
  rate: z.number().min(0.5).max(2).optional(),
  pitch: z.number().min(0.5).max(2).optional(),
  volume: z.number().min(0).max(100).optional(),
  inputMode: z.enum(['text', 'ssml']).optional(),
  wordTimestamps: z.boolean().optional(),
}).describe('Optional speech controls. Check the selected voice’s speechCapabilities before use.');
const key = z.string().regex(/^[A-Za-z0-9._:-]{8,200}$/).describe('A stable key saved for this request. Reuse it on retries with exactly the same arguments.');
const recording = z.string().regex(/^\/api\/v1\/audio\/tts\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\.wav$/).describe('Copy the relative WAV audioUrl returned by Uydi synthesis or speech history.');
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

async function accessToken() {
  if (process.env.UYDI_API_TOKEN?.trim()) return process.env.UYDI_API_TOKEN.trim();
  try {
    const grant = JSON.parse(await readFile(credentialsFile, 'utf8'));
    if (grant.baseUrl === base.origin && typeof grant.accessToken === 'string' && grant.accessToken) return grant.accessToken;
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not read the Uydi Skill sign-in. Sign in again or configure UYDI_API_TOKEN locally.');
  }
  throw new Error('Sign in with the Uydi Skill or set UYDI_API_TOKEN in the local MCP host.');
}

async function request(path, signal, { body, wav, idempotencyKey, audio = false } = {}) {
  const headers = { Authorization: 'Bearer ' + await accessToken(), Accept: audio ? 'audio/wav' : 'application/json' };
  if (wav) headers['Content-Type'] = 'audio/wav';
  if (body) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(new URL(path, base), {
    method: body || wav ? 'POST' : 'GET', headers, body: wav ?? (body && JSON.stringify(body)), redirect: 'error', signal,
  });
  if (!response.ok) {
    if (response.status === 401) throw new Error('Uydi sign-in expired or the token is invalid. Sign in again or replace the local token.');
    if (response.status === 403) throw new Error('The Uydi account or token lacks permission. Check the required scope for this tool.');
    const detail = await response.json().catch(() => ({}));
    throw new Error('Uydi returned HTTP ' + response.status + (typeof detail.error === 'string' ? ': ' + detail.error : '.'));
  }
  return audio ? response : response.json();
}

async function saveWav(path, signal) {
  const response = await request(path, signal, { audio: true });
  if (!response.body) throw new Error('The recording has no audio data.');
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  const filename = join(outputDirectory, randomUUID() + '.wav');
  const temporary = filename + '.part';
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal });
    const file = await open(temporary, 'r');
    let size;
    try {
      size = (await file.stat()).size;
      const header = Buffer.alloc(12);
      await file.read(header, 0, header.length, 0);
      if (size < 44 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE' ||
          header.readUInt32LE(4) + 8 > size) throw new Error('Uydi returned an incomplete or invalid WAV file.');
    } finally {
      await file.close();
    }
    await rename(temporary, filename);
    return { file: filename, bytes: size };
  } finally {
    await rm(temporary, { force: true });
  }
}

serveStdio(() => {
  const server = new McpServer({ name: 'uydi-voice', version: '1.7.0' }, { capabilities: { tools: {} } });
  function tool(name, description, inputSchema, run, annotations = readOnly) {
    server.registerTool(name, { description, inputSchema, annotations }, async (args, ctx) => {
      const timeout = AbortSignal.timeout(240_000);
      const signal = AbortSignal.any ? AbortSignal.any([ctx.mcpReq.signal, timeout]) : timeout;
      try {
        const result = await run(args, signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message || 'Uydi request failed.' }] };
      }
    });
  }

  tool('uydi_credits', 'Read the Uydi credit balance and speech pricing. Free. Requires account:read.', z.object({}), async (_, signal) => {
    const { balance, plan, pricing } = await request('/api/v1/credits', signal);
    return { balance, plan, pricing };
  });
  tool('uydi_voice_models', 'List the default voice model, public IDs, supported languages, controls and voice types. Free. Requires voices:read.',
    z.object({}), (_, signal) => request('/api/v1/voices/models', signal));
  tool('uydi_find_voices', 'Find system voices. Set model, language, gender, age and scenario for required constraints. Use query for the role and delivery. Check description, matchEvidence and unmatchedTerms before recommending a voice. Never infer missing traits. Pass nextCursor as cursor for more results. Free. Requires voices:read.',
    z.strictObject({
      model: model.optional(), language: z.union([language, z.literal('all')]).default('all'),
      gender: z.enum(['female', 'male', 'unknown']).optional(),
      age: z.enum(['child', 'young', 'adult', 'senior', 'unknown']).optional().describe('Catalog age group.'),
      scenario: z.string().trim().min(1).max(120).optional().describe('Exact label from the scenarios array of a catalog response.'),
      search: z.string().max(120).optional().describe('Literal substring filter, e.g. a name or ID.'),
      query: z.string().trim().min(1).max(240).optional().describe('Short English or Chinese brief, e.g. sports commentary or 儿童故事. Rank by catalog evidence.'),
      match: z.enum(['all', 'any']).optional().describe('Require all query terms by default. Use any only for explicitly labelled partial matches.'),
      limit: z.number().int().min(1).max(100).default(20), cursor: z.number().int().nonnegative().optional(),
    }), async (args, signal) => {
      if (args.match && !args.query) throw new Error('Provide query when using match.');
      const params = new URLSearchParams(Object.entries(args).map(([k, v]) => [k, String(v)]));
      const page = await request('/api/v1/system-voices?' + params, signal);
      // Older APIs may ignore unknown parameters and return the unranked catalog.
      if (args.query && (!Array.isArray(page.queryTerms) || page.matchMode !== (args.match ?? 'all') ||
          !Array.isArray(page.voices) || page.voices.some(v => !Array.isArray(v.matchEvidence)))) {
        throw new Error('The Uydi API did not confirm ranked search. Use an updated API or retry with literal search and explicit filters.');
      }
      return page;
    });
  tool('uydi_my_voices', 'List saved voices and their prompt descriptions. Check targetModel, supportedLanguages and status before synthesis. Missing descriptions remain unknown. Free. Requires voices:read.',
    z.strictObject({
      model: model.optional(), kind: z.enum(['design', 'clone']).optional(),
      status: z.string().trim().min(1).max(64).optional().describe('Exact saved status, e.g. ready.'),
    }), async ({ model, kind, status }, signal) => {
      const library = await request('/api/v1/voices', signal);
      const voices = library.voices.filter(v =>
        (!model || v.targetModel === model) && (!kind || v.kind === kind) && (!status || v.status === status)
      ).map(v => {
        const description = v.voicePrompt?.trim() || null;
        return { ...v, description, descriptionAvailable: description !== null };
      });
      return { ...library, voices };
    });
  tool('uydi_history', 'Read recent speech recordings and their audioUrl. Requires synthesis:read.',
    z.object({ limit: z.number().int().min(1).max(100).default(20) }), async ({ limit }, signal) => {
      const { syntheses } = await request('/api/v1/syntheses', signal);
      return { syntheses: syntheses.slice(0, limit) };
    });
  tool('uydi_synthesize', 'Generate speech using credits. Requires synthesis:write. Use a compatible voice and language. UYDI 4 supports timed speech and emphasis. Save the key first. After a timeout or pending result, call uydi_synthesis_status with that key.',
    z.strictObject({ voiceId: z.string().min(1).max(160), voiceType: z.enum(['system', 'user']), language,
      model: model.optional(), settings: settings.optional(),
      text: z.string().trim().min(1).max(2000).describe('Script or message. In UYDI 4 plain text, mark emphasis with <strong>this word</strong>.'), idempotencyKey: key }),
    ({ idempotencyKey, ...body }, signal) => {
      const system = body.voiceType === 'system';
      const preset4 = system && body.voiceId.startsWith('q4-');
      if (system && body.model && preset4 !== (body.model === audio4))
        throw new Error('Select a matching preset. UYDI 4 system voice IDs start with q4-.');
      if (body.settings?.speechMode === 'similarity' && system)
        throw new Error('Similarity requires a personal voice cloned with UYDI 4.');
      // Personal voice bindings are checked by the API. A write-only token needs no extra read scope.
      if ((body.settings?.duration || body.settings?.speechMode === 'similarity') &&
          (body.model ? body.model !== audio4 : system && !preset4))
        throw new Error('Target duration and similarity require a UYDI 4 voice.');
      return request('/api/v1/synthesize', signal, { body, idempotencyKey });
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  tool('uydi_synthesis_status', 'Recover the result of a previous speech request. Free. Requires synthesis:write.',
    z.object({ idempotencyKey: key }), ({ idempotencyKey }, signal) => request('/api/v1/operations/synthesize/' + encodeURIComponent(idempotencyKey), signal));
  tool('uydi_asr_models', 'List available speech recognition models, limits and credit rates. Free. Requires transcription:read.', z.object({}),
    (_, signal) => request('/api/v1/transcriptions/config', signal));
  tool('uydi_asr_quote', 'Upload the specified local recording to Uydi for a free transcription quote. Message accepts up to 60 seconds and File up to 30 minutes. Other media formats need local ffmpeg. Requires transcription:write.',
    z.object({ model: z.enum(['message', 'file', asrModels.message, asrModels.file]),
      filePath: z.string().min(1).refine(isAbsolute, 'Use the absolute path to the recording the user selected.') }),
    async ({ model, filePath }, signal) => {
      const id = asrModelId(model);
      const wav = await asrAudio(filePath, id, signal);
      return request('/api/v1/transcriptions/quote?model=' + encodeURIComponent(id), signal, { wav });
    }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  tool('uydi_asr_submit', 'Start a transcription using the exact quote and Uydi credits. Save a key first. After a lost response retry with the same quote ID, credit amount and key. Requires transcription:write.',
    z.object({ quoteId: z.string().min(1).max(160), quotedCredits: z.number().int().positive(), idempotencyKey: key }),
    ({ idempotencyKey, ...body }, signal) => request('/api/v1/transcriptions', signal, { body, idempotencyKey }),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  tool('uydi_asr_status', 'Read a prior transcription, including recognized text and timed segments when available. Poll this tool while processing. Free. Requires transcription:read.',
    z.object({ transcriptionId: z.string().min(1).max(160) }),
    ({ transcriptionId }, signal) => request('/api/v1/transcriptions/' + encodeURIComponent(transcriptionId), signal));
  tool('uydi_asr_history', 'List recent transcriptions on this account. Free. Requires transcription:read.', z.object({}),
    (_, signal) => request('/api/v1/transcriptions', signal));
  tool('uydi_download_wav', 'Save a Uydi speech recording as a new WAV in the local Downloads/Uydi folder. Requires synthesis:read.',
    z.object({ audioUrl: recording }), ({ audioUrl }, signal) => saveWav(audioUrl, signal),
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  return server;
});
