/**
 * AWS Signature Version 4, for the one request this product makes to AWS.
 *
 * Written rather than installed, as with `png.ts`: the AWS SDK is a large dependency to
 * take on for a single POST, and SigV4 is a documented, stable algorithm of four HMACs
 * and a canonical string.
 *
 * Scope: POST with a JSON body, no query string, no session token unless given, no
 * streaming. That is what `DetectModerationLabels` needs.
 *
 * The canonical request hashes the payload, the signed headers must be exactly the
 * headers sent for the names listed, and everything is lowercase and sorted. Any mistake
 * produces the same error, `SignatureDoesNotMatch`, so `sigv4.test.ts` checks the
 * intermediate strings against AWS's published worked example.
 */

import { createHash, createHmac } from 'node:crypto';

const ALGORITHM = 'AWS4-HMAC-SHA256';

export type SigV4Request = {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly region: string;
  readonly service: string;
  readonly body: string;
  /** Headers to sign beyond `host` and `x-amz-date`. Names are lowercased. */
  readonly headers: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string | undefined;
  /** `YYYYMMDDTHHMMSSZ`. Passed in so a test can pin it. */
  readonly amzDate: string;
};

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string): Buffer =>
  createHmac('sha256', key).update(value, 'utf8').digest();

/** The headers to send, `authorization` included. */
export function signV4(request: SigV4Request): Record<string, string> {
  const date = request.amzDate.slice(0, 8);
  const scope = `${date}/${request.region}/${request.service}/aws4_request`;

  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value.trim()]),
    ),
    host: request.host,
    'x-amz-date': request.amzDate,
  };
  if (request.sessionToken !== undefined) headers['x-amz-security-token'] = request.sessionToken;

  /* Sorted by name, and the list of names must match the block exactly. A header that
   * is signed and not sent, or sent and not signed, fails with
   * `SignatureDoesNotMatch`. */
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!}\n`).join('');
  const signedHeaders = names.join(';');

  const canonicalRequest = [
    request.method.toUpperCase(),
    request.path,
    '', // no query string
    canonicalHeaders,
    signedHeaders,
    sha256(request.body),
  ].join('\n');

  const toSign = [ALGORITHM, request.amzDate, scope, sha256(canonicalRequest)].join('\n');

  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${request.secretAccessKey}`, date), request.region), request.service),
    'aws4_request',
  );
  const signature = createHmac('sha256', signingKey).update(toSign, 'utf8').digest('hex');

  return {
    ...headers,
    authorization:
      `${ALGORITHM} Credential=${request.accessKeyId}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

/** `YYYYMMDDTHHMMSSZ` from a Date. */
export function amzDateOf(now: Date): string {
  return `${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
}
