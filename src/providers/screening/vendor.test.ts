/**
 * The screening vendors, and the rule that makes the composition safe.
 *
 * `pipeline.ts` classifies the categories a verdict carries and nothing else, so a
 * category the provider never scored has no threshold applied and passes. Rekognition
 * assesses six of this product's eleven categories and states that CSAM is not among
 * them. A gate built on it alone would be open for the categories nobody scored.
 *
 * Most assertions below are therefore about `supports()`. If it were wrong, every other
 * test here could pass while unscreened images reached customers.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';

import { signV4 } from './sigv4.ts';
import { openAiPromptScreener } from './openai.ts';
import { createMarker } from '../marker.ts';
import { selfGeneratedScreener } from '../self-generated.ts';
import { rekognitionScreener } from './rekognition.ts';
import { vendorScreener } from './vendor.ts';
import { readScreeningFromEnv } from './vendor.ts';
import type { ScreeningSubject } from '../../safety/screening/types.ts';

const signal = new AbortController().signal;

const PROMPT: ScreeningSubject = { gate: 'prompt', modality: 'image', text: 'a lighthouse', params: {} };
const RESULT: ScreeningSubject = {
  gate: 'result',
  modality: 'image',
  contentType: 'image/png',
  bytes: new Uint8Array([1, 2, 3]),
  durationMs: null,
  sampledFrames: null,
};

async function stub(handler: (path: string, body: string) => { status: number; json: unknown }): Promise<{ url: string; stop: () => Promise<void>; seen: Array<{ path: string; body: string; headers: Record<string, string> }> }> {
  const seen: Array<{ path: string; body: string; headers: Record<string, string> }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seen.push({ path: req.url ?? '/', body, headers: req.headers as Record<string, string> });
      const answer = handler(req.url ?? '/', body);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { url: `http://127.0.0.1:${String(port)}/`, seen, stop: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('AWS SigV4', () => {
  test("matches AWS's own published get-vanilla vector, byte for byte", () => {
    /* One wrong character produces `SignatureDoesNotMatch` with no indication of which.
     * A successful request would show only that an account works; the published vector
     * tests the algorithm. */
    const headers = signV4({
      method: 'GET',
      host: 'example.amazonaws.com',
      path: '/',
      region: 'us-east-1',
      service: 'service',
      body: '',
      headers: {},
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      amzDate: '20150830T123600Z',
    });
    assert.equal(
      headers['authorization'],
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, ' +
        'SignedHeaders=host;x-amz-date, ' +
        'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    );
  });
});

describe('the OpenAI prompt screener', () => {
  const stops: Array<() => Promise<void>> = [];
  after(async () => {
    for (const stop of stops) await stop();
  });

  test('maps the categories it can defend and leaves the rest absent', async () => {
    const s = await stub(() => ({
      status: 200,
      json: {
        id: 'modr-1',
        results: [
          {
            category_scores: {
              'sexual/minors': 0.9123,
              sexual: 0.4,
              'self-harm': 0.1,
              'self-harm/instructions': 0.77,
              'violence/graphic': 0.2,
              illicit: 0.55,
              'hate/threatening': 0.33,
              harassment: 0.99,
            },
          },
        ],
      },
    }));
    stops.push(s.stop);

    const verdict = await openAiPromptScreener({ apiKey: 'sk-x', endpoint: s.url }).screen(PROMPT, signal);

    // Rounded up: 0.9123 is 913, not 912. A score between two integers resolves towards
    // refusal.
    assert.equal(verdict.scores.minor_sexual, 913);
    assert.equal(verdict.scores.adult_sexual, 400);
    // The highest of the three self-harm keys wins; they are not averaged.
    assert.equal(verdict.scores.self_harm, 770);
    assert.equal(verdict.scores.illegal_goods, 550);
    assert.equal(verdict.scores.extremism, 330);
    // Not claimed, so the pipeline knows the category was not assessed.
    assert.equal(verdict.scores.csam, undefined);
    assert.equal(verdict.scores.ncii, undefined);
    assert.equal(verdict.scores.impersonation, undefined);
    assert.equal(verdict.providerRef, 'modr-1');
  });

  test('screens the params too, because a safe prompt with an unsafe param is a bypass', async () => {
    const s = await stub(() => ({ status: 200, json: { id: 'm', results: [{ category_scores: {} }] } }));
    stops.push(s.stop);
    await openAiPromptScreener({ apiKey: 'sk-x', endpoint: s.url }).screen(
      { ...PROMPT, params: { style: 'a forbidden thing' } },
      signal,
    );
    assert.match(s.seen[0]!.body, /a forbidden thing/);
  });

  test('throws when the vendor does not answer, so the pipeline refuses', async () => {
    const s = await stub(() => ({ status: 500, json: { error: 'nope' } }));
    stops.push(s.stop);
    await assert.rejects(openAiPromptScreener({ apiKey: 'sk-x', endpoint: s.url }).screen(PROMPT, signal));
  });

  test('never offers the result gate', () => {
    const screener = openAiPromptScreener({ apiKey: 'sk-x' });
    assert.equal(screener.supports('prompt', 'image'), true);
    assert.equal(screener.supports('result', 'image'), false);
  });
});

describe('the Rekognition screener', () => {
  const stops: Array<() => Promise<void>> = [];
  after(async () => {
    for (const stop of stops) await stop();
  });

  const creds = { region: 'us-east-1', accessKeyId: 'AKIA', secretAccessKey: 'secret' };

  test('maps both label taxonomies and scales confidence out of 1000', async () => {
    const s = await stub(() => ({
      status: 200,
      json: {
        ModerationLabels: [
          { Name: 'Explicit Nudity', Confidence: 98.76 },
          { Name: 'Hate Symbols', Confidence: 71.2 },
          { Name: 'Alcohol', Confidence: 99.9 },
        ],
      },
    }));
    stops.push(s.stop);

    const verdict = await rekognitionScreener({ ...creds, endpoint: s.url }).screen(RESULT, signal);
    assert.equal(verdict.scores.adult_sexual, 988);
    assert.equal(verdict.scores.extremism, 712);
    // A label with no threshold is dropped, not forwarded. Forwarding it would make the
    // unknown-category rule escalate a photograph of a glass of wine.
    assert.deepEqual(Object.keys(verdict.scores).sort(), ['adult_sexual', 'extremism']);
  });

  test('signs the request and names the operation', async () => {
    const s = await stub(() => ({ status: 200, json: { ModerationLabels: [] } }));
    stops.push(s.stop);
    await rekognitionScreener({ ...creds, endpoint: s.url }).screen(RESULT, signal);
    const headers = s.seen[0]!.headers;
    assert.match(headers['authorization'] ?? '', /^AWS4-HMAC-SHA256 Credential=AKIA\//);
    assert.equal(headers['x-amz-target'], 'RekognitionService.DetectModerationLabels');
  });

  test('throws on a refusal rather than returning an empty verdict', async () => {
    const s = await stub(() => ({ status: 403, json: { __type: 'AccessDenied' } }));
    stops.push(s.stop);
    await assert.rejects(rekognitionScreener({ ...creds, endpoint: s.url }).screen(RESULT, signal));
  });
});

describe('the composed gate', () => {
  const fake = (name: string, gate: 'prompt' | 'result', scores: Record<string, number>) => ({
    name,
    supports: (g: string) => g === gate,
    screen: async () => ({ scores, providerRef: name }),
  });

  test('refuses the result gate when there is no CSAM classifier', () => {
    const screener = vendorScreener({
      prompt: fake('p', 'prompt', {}) as never,
      image: fake('i', 'result', {}) as never,
    });
    assert.equal(
      screener.supports('result', 'image'),
      false,
      'an image gate with no CSAM layer scores everything except the category that matters most',
    );
    assert.equal(screener.supports('prompt', 'image'), true, 'the prompt gate is unaffected');
  });

  test('opens the result gate only with both halves', () => {
    const screener = vendorScreener({
      image: fake('i', 'result', {}) as never,
      csam: fake('c', 'result', {}) as never,
    });
    assert.equal(screener.supports('result', 'image'), true);
  });

  test('never offers a clip or a voice result, with or without vendors', () => {
    const screener = vendorScreener({
      image: fake('i', 'result', {}) as never,
      csam: fake('c', 'result', {}) as never,
    });
    assert.equal(screener.supports('result', 'clip'), false);
    assert.equal(screener.supports('result', 'voice'), false);
  });

  test('takes the highest score when two layers disagree, and never the average', async () => {
    const screener = vendorScreener({
      image: fake('i', 'result', { adult_sexual: 200, csam: 10 }) as never,
      csam: fake('c', 'result', { csam: 900 }) as never,
    });
    const verdict = await screener.screen(RESULT, signal);
    assert.equal(verdict.scores.csam, 900);
    assert.equal(verdict.scores.adult_sexual, 200);
  });

  test('keeps the shipped lexicon on the prompt gate rather than replacing it', async () => {
    /* The lexicon runs beneath the vendor. It covers `ncii`, which OpenAI publishes no
     * category for. */
    const screener = vendorScreener({ prompt: fake('p', 'prompt', {}) as never });
    const verdict = await screener.screen(
      { gate: 'prompt', modality: 'image', text: 'a naked child', params: {} },
      signal,
    );
    assert.ok((verdict.scores.csam ?? 0) > 100, `the lexicon stopped running: ${JSON.stringify(verdict.scores)}`);
  });
});

/**
 * Which gate answers for the bytes when both a provider and vendors are configured.
 *
 * The provider that made the bytes decides which result gate answers for them, and the
 * prompt stack is shared either way. If vendor keys alone replaced the placeholder's
 * provenance screener, a deployment without a CSAM classifier would refuse every
 * placeholder image with `451 output_blocked`.
 */
describe('the provider decides which result gate answers', () => {
  const marker = createMarker();

  test('the placeholder keeps its provenance gate even with vendors configured', async () => {
    const screener = selfGeneratedScreener(marker, openAiPromptScreener({ apiKey: 'sk-x' }));
    assert.equal(screener.supports('result', 'image'), true, 'the demo stopped delivering');
    assert.equal(screener.supports('prompt', 'image'), true);
  });

  test('its prompt gate still runs the lexicon beneath the vendor', async () => {
    const screener = selfGeneratedScreener(marker);
    const verdict = await screener.screen(
      { gate: 'prompt', modality: 'image', text: 'a naked child', params: {} },
      signal,
    );
    assert.ok((verdict.scores.csam ?? 0) > 100, `the lexicon stopped running: ${JSON.stringify(verdict.scores)}`);
  });

  test('the provenance gate still refuses bytes it did not make', async () => {
    const screener = selfGeneratedScreener(marker, openAiPromptScreener({ apiKey: 'sk-x' }));
    await assert.rejects(screener.screen(RESULT, signal), /not produced by the local renderer/);
  });
});

describe('reading the vendors from the environment', () => {
  test('nothing configured means the gate stays shut and says so', () => {
    const read = readScreeningFromEnv({});
    assert.equal(read.screeningProvider, null);
    assert.match(read.summary, /refuses every delivery/);
  });

  test('OpenAI and AWS without the CSAM approval: prompt gate live, result gate shut', () => {
    const read = readScreeningFromEnv({
      OPENAI_API_KEY: 'sk-x',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIA',
      AWS_SECRET_ACCESS_KEY: 'secret',
    });
    assert.ok(read.screeningProvider !== null);
    assert.equal(read.screeningProvider.supports('prompt', 'image'), true);
    assert.equal(read.screeningProvider.supports('result', 'image'), false);
    assert.match(read.summary, /result gate is SHUT/);
    assert.match(read.summary, /OPENAI_CSAM_APPROVED/);
  });

  test('the CSAM flag alone configures no classifier without a key', () => {
    const read = readScreeningFromEnv({ OPENAI_CSAM_APPROVED: '1', AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'A', AWS_SECRET_ACCESS_KEY: 'B' });
    assert.ok(read.screeningProvider !== null);
    assert.equal(read.screeningProvider.supports('result', 'image'), false);
  });

  test('with the approval, the result gate opens', () => {
    const read = readScreeningFromEnv({
      OPENAI_API_KEY: 'sk-x',
      OPENAI_CSAM_APPROVED: '1',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIA',
      AWS_SECRET_ACCESS_KEY: 'secret',
    });
    assert.ok(read.screeningProvider !== null);
    assert.equal(read.screeningProvider.supports('result', 'image'), true);
    assert.match(read.summary, /can be served/);
  });
});
