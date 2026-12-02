/**
 * EIP-712 typed-data hashing: the digest a wallet signs for a structured message.
 *
 * `eip191Hash`, the `personal_sign` digest, is in `message.ts`. This is the same
 * operation for a struct instead of a string, built on the same primitive, so it lives
 * beside it. Verifying a typed-data signature needs keccak, the recovery in `crypto.ts`
 * and no further dependency:
 *
 * ```ts
 * const digest = eip712Digest(typedData);
 * const signer = addressFromPublicKeyBytes(recoverPublicKeyBytes(digest, parseSignature(sig)));
 * return signer === expected.toLowerCase();
 * ```
 *
 * `verifyTypedData` below does exactly that, and the payments code's `SignatureVerifier`
 * port is a one-line adapter over it.
 *
 * ## What it is anchored on
 *
 * EIP-712 publishes a worked example: the `Mail` message, its domain separator, its
 * struct hash and the final digest. `eip712.test.ts` asserts all three against the
 * standard's own values, so the encoder is checked against something not written here.
 *
 * ## What it does not do
 *
 * No `bytes`-typed dynamic arrays of structs, no nested arrays. The product signs two
 * shapes, the top-up `TopupIntent` and EIP-3009's `TransferWithAuthorization`, and both
 * are flat structs of atomic and string fields. An unsupported type throws by name rather
 * than hashing something plausible, because a wrong digest verifies against nothing and
 * the failure would look like a wallet misbehaving.
 */

import {
  addressFromPublicKeyBytes,
  assertLowS,
  keccak256,
  parseSignature,
  recoverPublicKeyBytes,
  SignatureError,
} from './crypto.ts';

/** One field of a struct type, as EIP-712 writes it. */
export type TypedDataField = { name: string; type: string };

export type TypedData = {
  domain: Record<string, unknown>;
  types: Record<string, readonly TypedDataField[]>;
  primaryType: string;
  message: Record<string, unknown>;
};

/** The `EIP712Domain` fields, in the order the standard fixes. */
const DOMAIN_FIELDS: readonly TypedDataField[] = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
  { name: 'salt', type: 'bytes32' },
];

/**
 * The domain's own type, built from the members it actually has.
 *
 * The standard says a domain omits what it does not use, and the type string must match:
 * a domain with no `verifyingContract` hashes as
 * `EIP712Domain(string name,string version,uint256 chainId)`. Including an absent field
 * produces a different separator and therefore a signature no wallet agrees with. The
 * field order is the standard's, not the object's key order.
 */
function domainType(domain: Record<string, unknown>): readonly TypedDataField[] {
  return DOMAIN_FIELDS.filter((field) => domain[field.name] !== undefined);
}

/** The transitive struct types `primaryType` depends on, sorted as the standard requires. */
function dependencies(
  types: Record<string, readonly TypedDataField[]>,
  primaryType: string,
  found: Set<string> = new Set(),
): string[] {
  const name = primaryType.replace(/\[\d*\]$/, '');
  if (found.has(name) || types[name] === undefined) return [...found];
  found.add(name);
  for (const field of types[name]) dependencies(types, field.type, found);
  // "the primary type first, then the referenced types sorted alphabetically"
  const rest = [...found].filter((candidate) => candidate !== primaryType).sort();
  return [primaryType, ...rest];
}

/** `Mail(Person from,Person to,string contents)Person(string name,address wallet)` */
export function encodeType(
  types: Record<string, readonly TypedDataField[]>,
  primaryType: string,
): string {
  return dependencies(types, primaryType)
    .map((name) => {
      const fields = types[name];
      if (fields === undefined) throw new SignatureError(`eip712: no type named ${name}`);
      return `${name}(${fields.map((field) => `${field.type} ${field.name}`).join(',')})`;
    })
    .join('');
}

function typeHash(
  types: Record<string, readonly TypedDataField[]>,
  primaryType: string,
): Buffer {
  return keccak256(Buffer.from(encodeType(types, primaryType), 'utf8'));
}

/** A 32-byte big-endian word from a bigint, two's complement for a negative `int`. */
function word(value: bigint): Buffer {
  const unsigned = value < 0n ? (1n << 256n) + value : value;
  if (unsigned < 0n || unsigned >= 1n << 256n) {
    throw new SignatureError(`eip712: ${value} does not fit in 32 bytes`);
  }
  return Buffer.from(unsigned.toString(16).padStart(64, '0'), 'hex');
}

function toBigInt(value: unknown, type: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      // Every quantity in this product is an integer (§2.1), and a fractional value in a
      // signed struct would hash to something the user never saw.
      throw new SignatureError(`eip712: ${type} value ${value} is not an integer`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^(0x[0-9a-fA-F]+|-?\d+)$/.test(value)) return BigInt(value);
  throw new SignatureError(`eip712: ${type} value is not a number`);
}

/** One field, as its 32-byte contribution to `encodeData`. */
function encodeValue(
  types: Record<string, readonly TypedDataField[]>,
  type: string,
  value: unknown,
): Buffer {
  const array = /^(.*)\[(\d*)\]$/.exec(type);
  if (array !== null) {
    if (!Array.isArray(value)) throw new SignatureError(`eip712: ${type} expects an array`);
    const fixed = array[2];
    if (fixed !== '' && Number(fixed) !== value.length) {
      throw new SignatureError(`eip712: ${type} expects ${fixed} items, got ${value.length}`);
    }
    return keccak256(
      Buffer.concat(value.map((item) => encodeValue(types, array[1]!, item))),
    );
  }

  if (types[type] !== undefined) return hashStruct(types, type, value as Record<string, unknown>);

  if (type === 'string') {
    if (typeof value !== 'string') throw new SignatureError('eip712: string expects a string');
    return keccak256(Buffer.from(value, 'utf8'));
  }
  if (type === 'bytes') {
    return keccak256(hexBytes(value, 'bytes'));
  }
  if (type === 'address') {
    const bytes = hexBytes(value, 'address');
    if (bytes.length !== 20) throw new SignatureError('eip712: an address is 20 bytes');
    return Buffer.concat([Buffer.alloc(12), bytes]);
  }
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new SignatureError('eip712: bool expects a boolean');
    return word(value ? 1n : 0n);
  }

  const sized = /^bytes([0-9]{1,2})$/.exec(type);
  if (sized !== null) {
    const bytes = hexBytes(value, type);
    const size = Number(sized[1]);
    if (size < 1 || size > 32) throw new SignatureError(`eip712: ${type} is not a valid size`);
    if (bytes.length !== size) {
      throw new SignatureError(`eip712: ${type} expects ${size} bytes, got ${bytes.length}`);
    }
    // Left-aligned, unlike every numeric type. Right-aligning produces a valid 32-byte
    // word and a digest nothing verifies against.
    return Buffer.concat([bytes, Buffer.alloc(32 - size)]);
  }
  if (/^uint([0-9]{1,3})?$/.test(type) || /^int([0-9]{1,3})?$/.test(type)) {
    return word(toBigInt(value, type));
  }

  throw new SignatureError(
    `eip712: unsupported type ${type}. Refused rather than hashed as something plausible: ` +
      'a wrong digest is a signature that verifies against nothing.',
  );
}

function hexBytes(value: unknown, type: string): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new SignatureError(`eip712: ${type} expects 0x-prefixed hex`);
  }
  return Buffer.from(value.slice(2), 'hex');
}

/** `keccak256(typeHash ‖ encodeData(struct))`. */
export function hashStruct(
  types: Record<string, readonly TypedDataField[]>,
  primaryType: string,
  data: Record<string, unknown>,
): Buffer {
  const fields = types[primaryType];
  if (fields === undefined) throw new SignatureError(`eip712: no type named ${primaryType}`);
  const parts: Buffer[] = [typeHash(types, primaryType)];
  for (const field of fields) {
    const value = data[field.name];
    if (value === undefined) {
      throw new SignatureError(`eip712: ${primaryType}.${field.name} is missing`);
    }
    parts.push(encodeValue(types, field.type, value));
  }
  return keccak256(Buffer.concat(parts));
}

/** `keccak256(hashStruct(EIP712Domain, domain))`. */
export function domainSeparator(domain: Record<string, unknown>): Buffer {
  return hashStruct({ EIP712Domain: domainType(domain) }, 'EIP712Domain', domain);
}

/**
 * The 32 bytes a wallet signs: `keccak256(0x19 ‖ 0x01 ‖ domainSeparator ‖ hashStruct)`.
 *
 * The `0x19` prefix is the one EIP-191 uses, for the same reason: it is not a valid
 * first byte of an RLP-encoded transaction, so bytes signed here can never be replayed
 * as one. `0x01` is EIP-712's version.
 */
export function eip712Digest(typedData: TypedData): Buffer {
  const { domain, types, primaryType, message } = typedData;
  // `EIP712Domain` is derived from the domain's own members, so a `types` entry for it is
  // ignored rather than trusted: a stale one that lists a field the domain omits would
  // produce a separator no wallet agrees with.
  const structTypes = Object.fromEntries(
    Object.entries(types).filter(([name]) => name !== 'EIP712Domain'),
  );
  return keccak256(
    Buffer.concat([
      Buffer.from([0x19, 0x01]),
      domainSeparator(domain),
      hashStruct(structTypes, primaryType, message),
    ]),
  );
}

/**
 * Whether `signature` over `typedData` was made by `expectedAddress`.
 *
 * This implements the payments code's `SignatureVerifier` port:
 * `verifySignature(address, typedData, signature)` is
 * `verifyTypedData(typedData, signature, address)`.
 *
 * Low-s is required, as it is for sign-in: ECDSA signatures come in pairs, and accepting
 * both means one signed authorisation has two valid encodings. Wallets produce low-s, so
 * refusing high-s rejects no legitimate signature.
 */
export function verifyTypedData(
  typedData: TypedData,
  signatureHex: string,
  expectedAddress: string,
): boolean {
  try {
    const signature = parseSignature(signatureHex);
    assertLowS(signature);
    const recovered = addressFromPublicKeyBytes(
      recoverPublicKeyBytes(eip712Digest(typedData), signature),
    );
    return recovered === expectedAddress.toLowerCase();
  } catch (error: unknown) {
    // A malformed signature or a malformed struct means "this did not verify", not a
    // server fault, as for `verifySignature` in `message.ts`.
    if (error instanceof SignatureError) return false;
    throw error;
  }
}
