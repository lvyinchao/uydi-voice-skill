import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const entry = fileURLToPath(new URL('../server.mjs', import.meta.url));
const audioUrl = '/api/v1/audio/tts/test-user/utterance-1.wav';
const audio4 = 'uydi-audio-4-tts';
const loadManifest = async name => JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'));

test('MCP package and registry metadata agree on the version and artifact name', async () => {
  const pkg = await loadManifest('package.json');
  const lock = await loadManifest('npm-shrinkwrap.json');
  const extension = await loadManifest('manifest.json');
  const registry = await loadManifest('server.json');
  for (const item of [lock, lock.packages[''], extension, registry]) assert.equal(item.version, pkg.version);
  assert.ok(registry.packages[0].identifier.endsWith('/v' + pkg.version + '/uydi-voice-' + pkg.version + '.mcpb'));
});

test('stdio tools use the authenticated API and write validated WAVs', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'uydi-mcp-test-'));
  t.after(() => rm(scratch, { force: true, recursive: true }));
  const wav = Buffer.from('524946462600000057415645666d74201000000001000100c05d000080bb00000200100064617461020000000000', 'hex');
  const asrWav = Buffer.from(wav);
  asrWav.writeUInt32LE(16000, 24);
  asrWav.writeUInt32LE(32000, 28);
  const transcript = { id: 'job-1', text: 'Hello', status: 'completed', segments: [{ startMs: 0, endMs: 100, text: 'Hello' }] };
  const asrQuote = { id: 'quote-1', credits: 1 };
  const calls = [];
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = Buffer.concat(chunks).toString();
    calls.push({ path: req.url, token: req.headers.authorization, key: req.headers['idempotency-key'], body });
    const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== 'Bearer fixture-token') return json({ error: 'Invalid token' }, 401);
    const url = new URL(req.url, 'http://127.0.0.1');
    switch (url.pathname) {
      case '/api/v1/transcriptions/config': return json({ models: ['message', 'file'] });
      case '/api/v1/transcriptions/quote': {
        assert.deepEqual(Buffer.concat(chunks), asrWav);
        assert.equal(req.headers['content-type'], 'audio/wav');
        assert.equal(Number(req.headers['content-length']), asrWav.length);
        return json({ quote: asrQuote }, 201);
      }
      case '/api/v1/transcriptions': {
        if (req.method === 'GET') return json({ transcriptions: [transcript] });
        assert.equal(req.headers['idempotency-key'], 'asr-test-key');
        assert.deepEqual(JSON.parse(body), { quoteId: 'quote-1', quotedCredits: 1 });
        return json({ transcription: { id: 'job-1', status: 'processing' } }, 202);
      }
      case '/api/v1/transcriptions/job-1': return json({ transcription: transcript });
      case '/api/v1/credits': return json({ balance: 100, plan: 'free', pricing: { ttsUnitChars: 10 }, ledger: ['private detail'] });
      case '/api/v1/voices/models': return json({ defaultModel: 'uydi-audio-3.1-tts-flash', models: [{ id: audio4, languages: ['zh-yue', 'en-gb'] }] });
      case '/api/v1/system-voices': return json({ voices: [{ id: url.searchParams.get('model') === audio4 ? 'q4-longanhuan' : 'voice-en' }], nextCursor: 1 });
      case '/api/v1/voices': return json({ error: 'Missing scope' }, 403);
      case '/api/v1/synthesize': return json({ status: 'pending' }, 202);
      case '/api/v1/operations/synthesize/retry-key': return json({ status: 'completed', response: { synthesis: { audioUrl } } });
      case '/api/v1/syntheses': return json({ syntheses: [{ audioUrl }, { audioUrl }] });
      case audioUrl: res.writeHead(200, { 'Content-Type': 'audio/wav' }); return res.end(wav);
      case '/api/v1/audio/tts/test-user/broken.wav': return res.end(wav.subarray(0, 45));
      case '/api/v1/audio/tts/test-user/moved.wav': res.writeHead(302, { Location: '/must-not-follow' }); return res.end();
      default: return json({ error: 'Unexpected path' }, 404);
    }
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const origin = 'http://127.0.0.1:' + api.address().port;
  const config = join(scratch, 'config');
  const output = join(scratch, 'output');
  await mkdir(config);
  const credentials = join(config, 'credentials.json');
  await writeFile(credentials, JSON.stringify({ baseUrl: origin, accessToken: 'fixture-token' }));
  async function connect(overrides = {}) {
    const client = new Client({ name: 'uydi-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry],
      env: { UYDI_BASE_URL: origin, UYDI_CONFIG_DIR: config, UYDI_OUTPUT_DIR: output, ...overrides } }));
    t.after(() => client.close());
    return client;
  }
  const client = await connect();
  const definitions = (await client.listTools()).tools;
  assert.equal(client.getServerVersion().version, (await loadManifest('package.json')).version);
  assert.equal(definitions.length, 13);
  assert.equal(definitions.find(tool => tool.name === 'uydi_voice_models').annotations.readOnlyHint, true);
  assert.equal(definitions.find(tool => tool.name === 'uydi_synthesize').annotations.readOnlyHint, false);
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name: 'uydi_' + name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  assert.deepEqual(await call('credits'), { balance: 100, plan: 'free', pricing: { ttsUnitChars: 10 } });
  const models = await call('voice_models');
  assert.equal(models.defaultModel, 'uydi-audio-3.1-tts-flash');
  assert.equal(models.models[0].id, audio4);
  const presets = await call('find_voices', { model: audio4, language: 'zh-yue', limit: 1 });
  assert.equal(presets.voices[0].id, 'q4-longanhuan');
  const filters = new URL(calls.at(-1).path, origin).searchParams;
  assert.equal(filters.get('model'), audio4);
  assert.equal(filters.get('language'), 'zh-yue');
  await call('find_voices', { search: 'warm & calm', language: 'en', limit: 1, cursor: 2 });
  const query = new URL(calls.at(-1).path, origin).searchParams;
  assert.equal(query.get('search'), 'warm & calm');
  assert.equal(query.get('cursor'), '2');
  assert.ok(!query.has('model'));
  const denied = await client.callTool({ name: 'uydi_my_voices', arguments: {} });
  assert.ok(denied.isError);
  assert.match(denied.content[0].text, /permission/);
  const args = { text: 'Hello', voiceId: 'voice-en', voiceType: 'system', language: 'en', idempotencyKey: 'retry-key' };
  assert.equal((await call('synthesize', args)).status, 'pending');
  assert.equal(calls.at(-1).key, 'retry-key');
  assert.deepEqual(JSON.parse(calls.at(-1).body), { text: 'Hello', voiceId: 'voice-en', voiceType: 'system', language: 'en' });
  assert.equal((await call('synthesis_status', { idempotencyKey: 'retry-key' })).response.synthesis.audioUrl, audioUrl);
  const timed = {
    voiceId: 'q4-longanhuan', voiceType: 'system', model: audio4, language: 'zh-yue',
    text: '我哋約好咗<strong>聽日</strong>下晝三點見。',
    settings: { duration: 3.5, rate: 1, wordTimestamps: true, inputMode: 'text', instruction: '轻松自然' },
  };
  const clone = { ...timed, voiceType: 'user', voiceId: 'test-clone', language: 'zh-cmn-tw',
    text: '今天下午三點見。', settings: { duration: 0, speechMode: 'similarity', pitch: 1, volume: 50 } };
  for (const body of [timed, clone]) {
    const idempotencyKey = 'saved-key-' + body.voiceType;
    assert.equal((await call('synthesize', { ...body, idempotencyKey })).status, 'pending');
    assert.equal(calls.at(-1).key, idempotencyKey);
    assert.deepEqual(JSON.parse(calls.at(-1).body), body);
  }
  const beforeInvalid = calls.length;
  for (const invalid of [
    { settings: { duration: -1 } }, { settings: { duration: 60.1 } }, { settings: { duration: '5' } },
    { settings: { speechMode: 'similarity' } }, { settings: { speechMode: 'invalid' } },
    { settings: { speech_mode: 'similarity' } }, { duration: 5 }, { language: 'all' },
    { model: 'uydi-audio-3.1-tts-flash' }, { voiceId: 'q31-flash-beth' },
    { ...clone, model: 'uydi-audio-3.1-tts-flash' },
  ]) {
    const response = await client.callTool({ name: 'uydi_synthesize', arguments: { ...timed, idempotencyKey: 'no-spend-key', ...invalid } });
    assert.ok(response.isError, JSON.stringify(invalid));
  }
  assert.equal(calls.length, beforeInvalid);
  assert.equal((await call('history', { limit: 1 })).syntheses.length, 1);
  const saved = await call('download_wav', { audioUrl });
  assert.equal(saved.bytes, wav.length);
  assert.deepEqual(await readFile(saved.file), wav);
  for (const path of ['broken.wav', 'moved.wav']) {
    const result = await client.callTool({ name: 'uydi_download_wav', arguments: { audioUrl: audioUrl.replace('utterance-1.wav', path) } });
    assert.ok(result.isError);
  }
  assert.equal((await readdir(output)).length, 1);
  const source = join(scratch, 'short.wav');
  await writeFile(source, asrWav);
  assert.equal((await call('asr_models')).models.length, 2);
  for (const [model, id] of [['message', 'uydi-audio-3.1-asr-flash-message'], ['file', 'uydi-audio-3.1-asr-flash-filetrans']]) {
    assert.deepEqual((await call('asr_quote', { filePath: source, model })).quote, asrQuote);
    assert.equal(new URL(calls.at(-1).path, origin).searchParams.get('model'), id);
  }
  const submit = { quoteId: asrQuote.id, quotedCredits: asrQuote.credits, idempotencyKey: 'asr-test-key' };
  for (let attempt = 0; attempt < 2; attempt++) assert.equal((await call('asr_submit', submit)).transcription.id, 'job-1');
  assert.deepEqual((await call('asr_status', { transcriptionId: 'job-1' })).transcription, transcript);
  assert.deepEqual((await call('asr_history')).transcriptions, [transcript]);
  const before = calls.length;
  for (const path of ['https://example.org/tts.wav', '../outside.wav', '/api/v1/audio/tts/../foo.wav']) {
    const result = await client.callTool({ name: 'uydi_download_wav', arguments: { audioUrl: path } });
    assert.ok(result.isError);
  }
  assert.equal(calls.length, before);
  assert.ok(calls.every(call => call.token === 'Bearer fixture-token' && call.path !== '/must-not-follow'));
  const invalid = await connect({ UYDI_API_TOKEN: 'wrong-fixture-token' });
  const expired = await invalid.callTool({ name: 'uydi_credits', arguments: {} });
  assert.ok(expired.isError);
  assert.doesNotMatch(expired.content[0].text, /wrong-fixture-token/);
  await writeFile(credentials, JSON.stringify({ baseUrl: 'https://uydi.com', accessToken: 'other-token' }));
  const previous = calls.length;
  assert.ok((await client.callTool({ name: 'uydi_credits', arguments: {} })).isError);
  assert.equal(calls.length, previous);
});

test('voice discovery preserves ranked matches and filters saved voices without widening the search', async t => {
  const preset = {
    id: 'q4-tangxiaoning', name: 'Tang Xiaoning', description: 'Young girl', score: 2,
    matchedTerms: ['童声'], unmatchedTerms: ['warm'],
    matchEvidence: [{ term: '童声', field: 'ageGroup', text: 'child' }],
  };
  const ranked = { queryTerms: ['童声', 'warm'], matchMode: 'any', voices: [preset], nextCursor: 4 };
  const saved = { id: 'mine', kind: 'clone', status: 'ready', targetModel: audio4, voicePrompt: null, supportedLanguages: ['en'] };
  const library = [
    saved,
    { ...saved, id: 'design', kind: 'design', targetModel: 'uydi-audio-3.1-tts-flash', voicePrompt: '  A warm narrator  ' },
    { ...saved, id: 'pending', status: 'processing', voicePrompt: '  ' },
    { ...saved, id: 'older', targetModel: 'uydi-audio-3.1-tts-flash' },
  ];
  const urls = [];
  const api = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    urls.push(url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/api/v1/voices') return res.end(JSON.stringify({ voices: library }));
    const query = url.searchParams.get('query');
    if (query === 'legacy') return res.end(JSON.stringify({ voices: [preset] }));
    if (query === 'missing') return res.end(JSON.stringify({ queryTerms: ['missing'], matchMode: 'all', voices: [] }));
    res.end(JSON.stringify(ranked));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => api.close(resolve)));
  const client = new Client({ name: 'voice-discovery', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry],
    env: { UYDI_BASE_URL: 'http://127.0.0.1:' + api.address().port, UYDI_API_TOKEN: 'fixture-token' } }));
  t.after(() => client.close());
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const filters = {
    model: audio4, language: 'zh', gender: 'female', age: 'child', scenario: "Children's stories",
    query: '童声 warm', match: 'any', search: 'Tang', cursor: 3, limit: 1,
  };
  assert.deepEqual(await call('uydi_find_voices', filters), ranked);
  assert.equal(urls.at(-1).pathname, '/api/v1/system-voices');
  assert.deepEqual(Object.fromEntries(urls.at(-1).searchParams), { ...filters, cursor: '3', limit: '1' });
  assert.deepEqual((await call('uydi_find_voices', { query: 'missing' })).voices, []);
  for (const args of [{ query: 'legacy' }, { query: '童声 warm', match: 'all' }]) {
    const result = await client.callTool({ name: 'uydi_find_voices', arguments: args });
    assert.ok(result.isError);
    assert.match(result.content[0].text, /ranked search/);
  }
  const { voices } = await call('uydi_my_voices', {});
  assert.equal(voices.length, library.length);
  assert.equal(voices[1].description, 'A warm narrator');
  assert.equal(voices[1].descriptionAvailable, true);
  assert.equal(voices[1].voicePrompt, library[1].voicePrompt);
  assert.equal(voices[2].description, null);
  const ready = await call('uydi_my_voices', { model: audio4, status: 'ready', kind: 'clone' });
  assert.deepEqual(ready.voices, [{ ...saved, description: null, descriptionAvailable: false }]);
  assert.equal(urls.at(-1).pathname + urls.at(-1).search, '/api/v1/voices');
  const designs = await call('uydi_my_voices', { kind: 'design' });
  assert.deepEqual(designs.voices.map(v => v.id), ['design']);
  const beforeInvalid = urls.length;
  for (const args of [{ gender: 'girl' }, { age: 22 }, { scenario: ' ' }, { query: '' }, { query: 'a'.repeat(241) },
    { query: 'test', match: 'fuzzy' }, { match: 'any' }, { ageGroup: 'adult' }]) {
    const result = await client.callTool({ name: 'uydi_find_voices', arguments: args });
    assert.ok(result.isError, JSON.stringify(args));
  }
  for (const args of [{ kind: 'system' }, { status: ' ' }, { targetModel: audio4 }]) {
    assert.ok((await client.callTool({ name: 'uydi_my_voices', arguments: args })).isError, JSON.stringify(args));
  }
  assert.equal(urls.length, beforeInvalid);
});
