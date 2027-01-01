# Uydi Voice MCP

A local stdio server for the Uydi voice API. Search the voice catalog, check credit balance and pricing, generate speech, recover a pending request, and download a WAV.

## Install

Install Node.js 20 or later for command-line clients. Use this command in Codex.

```sh
codex mcp add uydi -- npx --yes https://uydi.com/downloads/uydi-voice-mcp-1.7.0.tgz
```

Use this command in Claude Code.

```sh
claude mcp add --transport stdio uydi -- npx --yes https://uydi.com/downloads/uydi-voice-mcp-1.7.0.tgz
```

In Cursor, add the following server to your MCP configuration.

```json
{
  "mcpServers": {
    "uydi": {
      "command": "npx",
      "args": ["--yes", "https://uydi.com/downloads/uydi-voice-mcp-1.7.0.tgz"]
    }
  }
}
```

For Claude Desktop, open the [Uydi Voice extension](https://uydi.com/downloads/uydi-voice-1.7.0.mcpb) and choose Install. You can also run a source checkout with `npm ci` and configure your client to launch `node` with the absolute path to `server.mjs`.

## Sign in

With the [Uydi Skill](https://uydi.com/api-docs#install-skill) installed, run `node scripts/uydi.mjs login` from its folder. Approve the login in your browser. The connector reads the saved sign-in from the same computer.

Alternatively, create a [personal API token](https://uydi.com/app/api) with the scopes below and provide it through the local MCP host’s secret environment as `UYDI_API_TOKEN`, or in the desktop extension’s token setting. For Codex, if the token is already in the environment where you start Codex, add `env_vars = ["UYDI_API_TOKEN"]` to its `[mcp_servers.uydi]` table. The token takes precedence over a cached login. Keep credentials out of prompts and version control.

Restart the client and ask it to run `uydi_credits`. A successful connection returns your balance, plan and speech pricing. This check is free.

| Tools | Required scope | Effect |
| --- | --- | --- |
| `uydi_credits` | `account:read` | Read balance and pricing |
| `uydi_voice_models`, `uydi_find_voices`, `uydi_my_voices` | `voices:read` | Discover supported models, search system voices or read the personal library |
| `uydi_synthesize`, `uydi_synthesis_status` | `synthesis:write` | Generate speech using account credits, or look up an existing operation for free |
| `uydi_asr_models`, `uydi_asr_status`, `uydi_asr_history` | `transcription:read` | Read current model limits and prices, retrieve text, timed segments, and prior work |
| `uydi_asr_quote`, `uydi_asr_submit` | `transcription:write` | Upload a local recording for a free quote, then submit the quoted job using credits |
| `uydi_history`, `uydi_download_wav` | `synthesis:read` | Read recent recordings or save a local WAV |

Save the synthesis idempotency key before starting a paid request. After a timeout or pending response, use the same key to look up the result. A new recording uses a new key. Pass a returned speech `audioUrl` to the download tool. It writes a new file in `~/Downloads/Uydi` and returns its full path.

Set `UYDI_OUTPUT_DIR` in the local host environment to choose another download folder. A development deployment can set `UYDI_BASE_URL` and `UYDI_CONFIG_DIR`. Signed-in credentials are tied to their original service. See the [Uydi API guide](https://uydi.com/api-docs#install-mcp) for client setup, permissions and API limits.

## Choose a voice

Call `uydi_voice_models` with `{}` to check each model’s public ID, availability, languages and supported voice types. Read `defaultModel` for speech and `defaultDesignModel` for voice design. Discovery is free and requires `voices:read`.

For a Chinese sports commentator, call `uydi_find_voices` with these arguments.

```json
{"model":"uydi-audio-4-tts","language":"zh","gender":"female","query":"体育解说","limit":5}
```

- Put hard constraints in `model`, `language`, `gender`, `age` and `scenario`. The age groups are `child`, `young`, `adult`, `senior` and `unknown`. Copy exact scenario labels from the `scenarios` array returned by a catalog call. Omit filters you do not need.
- Use `search` for a literal substring such as a name or ID. Use `query` for a short English or Chinese brief of up to 240 characters. The API ranks candidates using catalog descriptions and metadata. Both filters can be combined.
- The default `match` mode requires all query terms. Set `"match":"any"` with a query to explore partial matches while keeping all hard constraints. Review `matchedTerms`, `unmatchedTerms` and `matchEvidence` against the role. Label partial matches and leave missing traits unknown.
- Keep the same filters and pass `nextCursor` as `cursor` until it is null. The default page contains up to 20 voices and the maximum is 100. Check the returned ID, languages, description and preview before choosing.

To find a saved voice, call `uydi_my_voices` with `{}` or filter the personal library locally by model, status and kind. The tool matches `model` against `targetModel`. It preserves the saved `voicePrompt` and returns a trimmed `description`, or `null` with `descriptionAvailable: false` when the prompt is missing or blank.

```json
{"model":"uydi-audio-4-tts","kind":"clone","status":"ready"}
```

## UYDI 4 speech

Existing calls can omit `model` and `settings` to keep using the selected voice’s original model and delivery.

For a Cantonese line, call `uydi_find_voices` with these arguments. Use the returned `id`, check `languages` and `speechCapabilities`, and pass `nextCursor` as `cursor` for more results.

```json
{"model":"uydi-audio-4-tts","language":"zh-yue","search":"Huan","limit":1}
```

Send the following arguments to `uydi_synthesize` to target a 3.5-second line. This spends credits. Replace the example key with a new key and save it before the first call.

```json
{
  "model": "uydi-audio-4-tts",
  "voiceType": "system",
  "voiceId": "q4-longanhuan",
  "language": "zh-yue",
  "text": "我哋約好咗<strong>聽日</strong>下晝三點見。",
  "settings": { "duration": 3.5, "rate": 1, "wordTimestamps": true },
  "idempotencyKey": "replace-with-saved-key"
}
```

Use `<strong>` in plain text for emphasis. Set `settings.duration` to a target in seconds up to 60, or use 0 for automatic timing. Keep `rate` at 1 for a timed line because the model adjusts speed afterward. The result may vary in length. For a delivery instruction, stay within 100 units on UYDI 4. Each Han character counts twice. Other supported settings include `pitch`, `volume` and `inputMode` for text or SSML.

To follow a speaker’s rhythm and tone, call `uydi_my_voices` and choose a ready, authorized clone with `targetModel` equal to `uydi-audio-4-tts`. Pass that personal ID as `voiceId`, set `voiceType` to `user`, and send `"settings": {"speechMode":"similarity"}`. Use a fresh saved key for the new request. The default `prosody` mode works with both UYDI 4 presets and clones. Voices designed or cloned on older models remain bound to those models.

## Transcription

Pass the absolute path to the requested recording to `uydi_asr_quote` with model `message` (up to 60 seconds) or `file` (up to 30 minutes). Each tool accepts 16 kHz mono PCM16 WAV directly. With ffmpeg on the MCP host, other audio and video files can be normalized locally. Save `quote.id`, `quote.credits` and a unique idempotency key before calling `uydi_asr_submit`. Repeat those exact three values after a lost response. Poll `uydi_asr_status` with the returned transcription ID until completed or failed. Results include text and any timed segments.
