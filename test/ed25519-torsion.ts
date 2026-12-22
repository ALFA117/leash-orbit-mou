/**
 * Just enough ed25519 arithmetic (RFC 8032) to build the signatures a cheating payer would send:
 * valid under a cofactored check, refused by the Soroban host's verify_strict. Test-only and slow
 * on purpose (plain bigint, no constant time); never use it to sign anything real.
 */
import { createHash } from "node:crypto";

const P = 2n ** 255n - 19n;
export const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const mod = (a: bigint, m = P) => ((a % m) + m) % m;
function pow(b: bigint, e: bigint, m = P): bigint {
  let r = 1n;
  b = mod(b, m);
  for (; e > 0n; e >>= 1n, b = (b * b) % m) if (e & 1n) r = (r * b) % m;
  return r;
}
const inv = (a: bigint) => pow(a, P - 2n);
const D = mod(-121665n * inv(121666n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);

/** Affine point (x, y) on -x^2 + y^2 = 1 + d x^2 y^2. */
export interface Point {
  x: bigint;
  y: bigint;
}
export const IDENTITY: Point = { x: 0n, y: 1n };
export function add(a: Point, b: Point): Point {
  const t = mod(D * a.x * b.x * a.y * b.y);
  return { x: mod((a.x * b.y + a.y * b.x) * inv(1n + t)), y: mod((a.y * b.y + a.x * b.x) * inv(1n - t)) };
}
export const neg = (a: Point): Point => ({ x: mod(-a.x), y: a.y });
export function mul(k: bigint, a: Point): Point {
  let r = IDENTITY;
  for (let q = a; k > 0n; k >>= 1n, q = add(q, q)) if (k & 1n) r = add(r, q);
  return r;
}
export const eq = (a: Point, b: Point) => a.x === b.x && a.y === b.y;

const leToInt = (b: Uint8Array) => b.reduceRight((n, byte) => (n << 8n) | BigInt(byte), 0n);
const intToLe = (n: bigint) => Buffer.from(Array.from({ length: 32 }, (_, i) => Number((n >> BigInt(8 * i)) & 0xffn)));

export function encode(a: Point): Buffer {
  const b = intToLe(a.y);
  b[31] = b[31]! | (Number(a.x & 1n) << 7);
  return b;
}
export function decode(bytes: Uint8Array): Point {
  const y = leToInt(bytes) & ((1n << 255n) - 1n);
  const sign = (bytes[31]! >> 7) & 1;
  const u = mod(y * y - 1n);
  const v = mod(D * y * y + 1n);
  let x = mod(u * pow(v, 3n) * pow(u * pow(v, 7n), (P - 5n) / 8n));
  if (mod(v * x * x) !== u) x = mod(x * SQRT_M1);
  if (mod(v * x * x) !== u) throw new Error("not a point");
  if (Number(x & 1n) !== sign) x = mod(-x);
  return { x, y: mod(y) };
}

export const BASE = decode(Buffer.from("5866666666666666666666666666666666666666666666666666666666666666", "hex"));
/** (0, -1): the point of order 2. */
export const ORDER_2: Point = { x: 0n, y: P - 1n };

const sha512 = (...parts: Uint8Array[]) => createHash("sha512").update(Buffer.concat(parts)).digest();
const hashToScalar = (...parts: Uint8Array[]) => leToInt(sha512(...parts)) % L;

/** The secret scalar, nonce prefix and public key RFC 8032 derives from a 32-byte seed. */
function expand(seed: Uint8Array) {
  const h = sha512(seed);
  const a = h.subarray(0, 32);
  a[0] = a[0]! & 248;
  a[31] = (a[31]! & 127) | 64;
  const scalar = leToInt(a);
  return { scalar, prefix: h.subarray(32), publicKey: encode(mul(scalar, BASE)) };
}

/**
 * Signs like RFC 8032, but adds `torsion` (a small-order point) to the nonce point R. With the
 * identity it is an honest signature, byte for byte what any ed25519 library gives.
 * S·B = R' + k'·A - T: a cofactored check, which multiplies by 8, accepts it; a strict one does not.
 */
export function signWithTorsion(seed: Uint8Array, message: Uint8Array, torsion: Point = IDENTITY): Buffer {
  const { scalar, prefix, publicKey } = expand(seed);
  const r = hashToScalar(prefix, message);
  const R = encode(add(mul(r, BASE), torsion));
  const k = hashToScalar(R, publicKey, message);
  return Buffer.concat([R, intToLe(mod(r + k * scalar, L))]);
}

/**
 * A signature that passes the cofactorless group equation under a small-order public key A,
 * with no secret at all: S = 0 and R = -k·A, found by trying the small-order multiples of A.
 * Returns undefined when no choice of R fits this message (then try another message).
 */
export function forgeForSmallOrderKey(keyPoint: Point, message: Uint8Array): Buffer | undefined {
  if (!eq(mul(8n, keyPoint), IDENTITY)) throw new Error("the key point is not small-order");
  const A = encode(keyPoint);
  for (let j = 0n; j < 8n; j++) {
    const R = mul(j, keyPoint);
    const k = hashToScalar(encode(R), A, message);
    // keyPoint has order dividing 8, so k·A = (k mod 8)·A.
    if (eq(add(R, mul(k % 8n, keyPoint)), IDENTITY)) return Buffer.concat([encode(R), Buffer.alloc(32)]);
  }
  return undefined;
}
