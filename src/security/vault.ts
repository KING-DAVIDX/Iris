import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { dirname } from 'node:path'
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync
} from 'node:crypto'

/**
 * Encrypted secret store (AES-256-GCM), one JSON file:
 *   { version, salt, iv, tag, data }   (all base64 except version)
 *
 * The master key comes from IRIS_VAULT_KEY (or the constructor argument):
 *  - a base64-encoded 32-byte key (see generateVaultKey), used directly, or
 *  - any other string, treated as a passphrase and stretched with scrypt
 *    against the per-file salt.
 *
 * There is deliberately no fallback key derived from the file itself: without
 * IRIS_VAULT_KEY the vault refuses to open, so copying the file alone never
 * reveals the secrets. Values are never logged anywhere in this module.
 */

const VERSION = 1
const KEY_BYTES = 32
const IV_BYTES = 12 // GCM standard nonce size
const SALT_BYTES = 16
// scrypt work factors for passphrase keys (fixed by file version 1).
const SCRYPT = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const

/** Secret names: start alphanumeric, then letters/digits/`_`/`.`/`-`. */
export const VAULT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,127}$/

interface VaultFile {
  version: number
  salt: string
  iv: string
  tag: string
  data: string
}

/** Generate a fresh master key for IRIS_VAULT_KEY (base64, 32 bytes). */
export function generateVaultKey(): string {
  return randomBytes(KEY_BYTES).toString('base64')
}

const SETUP_MESSAGE =
  'Vault is not configured: set IRIS_VAULT_KEY in the environment ' +
  '(generate one with generateVaultKey() from src/security/vault, or use a ' +
  'strong passphrase) and restart Iris. Keep the key outside the vault file; ' +
  'without it the stored secrets cannot be recovered.'

/** True when the string is exactly a base64-encoded 32-byte key. */
function asRawKey(masterKey: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(masterKey)) return null
  const buf = Buffer.from(masterKey, 'base64')
  return buf.length === KEY_BYTES && buf.toString('base64') === masterKey
    ? buf
    : null
}

export class Vault {
  private readonly filePath: string
  private readonly masterKey: string
  private readonly salt: Buffer
  private readonly key: Buffer
  private entries: Record<string, string>

  /**
   * Open (or lazily create) the vault at `filePath`.
   * `masterKey` defaults to process.env.IRIS_VAULT_KEY; when neither is set
   * this throws a setup message instead of inventing a key. An existing file
   * is decrypted immediately, so a wrong key fails here, not on first read.
   */
  constructor(filePath: string, masterKey: string | undefined = process.env.IRIS_VAULT_KEY) {
    if (!masterKey?.trim()) throw new Error(SETUP_MESSAGE)
    this.filePath = filePath
    this.masterKey = masterKey
    if (existsSync(filePath)) {
      const file = this.readFile()
      this.salt = Buffer.from(file.salt, 'base64')
      this.key = this.deriveKey(this.salt)
      this.entries = this.decrypt(file)
    } else {
      this.salt = randomBytes(SALT_BYTES)
      this.key = this.deriveKey(this.salt)
      this.entries = {}
    }
  }

  /** Store (or replace) a secret and persist the vault (mode 0600). */
  set(name: string, value: string): void {
    assertValidName(name)
    if (typeof value !== 'string') throw new Error('Vault value must be a string.')
    this.entries[name] = value
    this.persist()
  }

  /** Read a secret, or undefined when the name is not stored. */
  get(name: string): string | undefined {
    return this.entries[name]
  }

  has(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.entries, name)
  }

  /** Remove a secret. Returns false when the name was not stored. */
  delete(name: string): boolean {
    if (!this.has(name)) return false
    delete this.entries[name]
    this.persist()
    return true
  }

  /** Stored secret names only — never values. Sorted for stable output. */
  list(): string[] {
    return Object.keys(this.entries).sort()
  }

  private deriveKey(salt: Buffer): Buffer {
    return asRawKey(this.masterKey) ?? scryptSync(this.masterKey, salt, KEY_BYTES, SCRYPT)
  }

  private readFile(): VaultFile {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch {
      throw new Error(`Vault file ${this.filePath} is unreadable or not valid JSON.`)
    }
    const file = parsed as Partial<VaultFile>
    if (
      file.version !== VERSION ||
      typeof file.salt !== 'string' ||
      typeof file.iv !== 'string' ||
      typeof file.tag !== 'string' ||
      typeof file.data !== 'string'
    ) {
      throw new Error(`Vault file ${this.filePath} has an unsupported format (expected version ${VERSION}).`)
    }
    return file as VaultFile
  }

  private decrypt(file: VaultFile): Record<string, string> {
    let plaintext: string
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(file.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(file.tag, 'base64'))
      plaintext = Buffer.concat([
        decipher.update(Buffer.from(file.data, 'base64')),
        decipher.final()
      ]).toString('utf8')
    } catch {
      // GCM authentication failure: wrong key or tampered/corrupt file.
      // Never include key material or ciphertext details in the message.
      throw new Error(
        'Vault cannot be decrypted: wrong IRIS_VAULT_KEY, or the vault file is corrupted.'
      )
    }
    const parsed: unknown = JSON.parse(plaintext)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Vault contents are corrupted (expected a name/value map).')
    }
    const entries: Record<string, string> = {}
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') {
        throw new Error('Vault contents are corrupted (non-string value).')
      }
      entries[name] = value
    }
    return entries
  }

  private persist(): void {
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const data = Buffer.concat([
      cipher.update(JSON.stringify(this.entries), 'utf8'),
      cipher.final()
    ])
    const file: VaultFile = {
      version: VERSION,
      salt: this.salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64')
    }
    mkdirSync(dirname(this.filePath), { recursive: true })
    // Atomic replace via a temp file in the same directory, 0600 throughout,
    // so a crash mid-write cannot leave a truncated or world-readable vault.
    const tmp = `${this.filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
    writeFileSync(tmp, `${JSON.stringify(file)}\n`, { mode: 0o600 })
    renameSync(tmp, this.filePath)
    chmodSync(this.filePath, 0o600)
  }
}

function assertValidName(name: string): void {
  if (!VAULT_NAME_RE.test(name)) {
    throw new Error(
      `Invalid vault name "${name}": use 1-128 chars, starting with a letter or digit, then letters, digits, "_", "." or "-".`
    )
  }
}
