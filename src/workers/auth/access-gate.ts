/** Shorter codes are treated as unset, because a guessable code is no gate. */
export const MIN_CODE_LENGTH = 16;
const MAX_CODE_LENGTH = 200;

const encode = (text: string) => new TextEncoder().encode(text);

/**
 * The shared code that opens the demo. It is checked before anyone can choose a demo user.
 *
 * It fails closed: with no usable code, nobody can sign in and no existing token is accepted.
 * Passes and tokens are tied to the code, so changing it ends every session at once.
 */
export class AccessGate {
  readonly #code: string | null;

  constructor(code: string | undefined) {
    this.#code = code !== undefined && code.length >= MIN_CODE_LENGTH ? code : null;
  }

  get isOpen(): boolean {
    return this.#code !== null;
  }

  async accepts(given: unknown): Promise<boolean> {
    if (typeof given !== "string" || given === "" || given.length > MAX_CODE_LENGTH) return false;
    return this.#verify("code", await sign(given, "code"));
  }

  /** A cookie value that proves the code was entered. It does not contain the code. */
  async issuePass(expiresAt: number): Promise<string> {
    return `${expiresAt}.${toHex(await this.#sign(`pass:${expiresAt}`))}`;
  }

  async isPass(value: string | null): Promise<boolean> {
    const [, expiresAt, mac] = /^(\d{1,16})\.([0-9a-f]{64})$/.exec(value ?? "") ?? [];
    if (!expiresAt || !mac || Number(expiresAt) <= Date.now()) return false;
    return this.#verify(`pass:${expiresAt}`, fromHex(mac));
  }

  /** Stored with each grant, to recognise tokens issued under the current code. */
  async grantMark(): Promise<string> {
    return toHex(await this.#sign("grant"));
  }

  async isGrantMark(value: unknown): Promise<boolean> {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) return false;
    return this.#verify("grant", fromHex(value));
  }

  #sign(message: string): Promise<ArrayBuffer> {
    if (this.#code === null) throw new Error("The demo is closed");
    return sign(this.#code, message);
  }

  /** verify() compares in constant time. */
  async #verify(message: string, mac: BufferSource): Promise<boolean> {
    if (this.#code === null) return false;
    return crypto.subtle.verify("HMAC", await hmacKey(this.#code), mac, encode(message));
  }
}

function hmacKey(secret: string): Promise<CryptoKey> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  return crypto.subtle.importKey("raw", encode(secret), algorithm, false, ["sign", "verify"]);
}

async function sign(secret: string, message: string): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", await hmacKey(secret), encode(message));
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
}
