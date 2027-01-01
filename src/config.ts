import { z } from 'zod'

const csv = z
  .string()
  .optional()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
  )

const positiveInt = (fallback: number) =>
  z.coerce.number().int().positive().catch(fallback)

const nonNegativeInt = (fallback: number) =>
  z.coerce.number().int().min(0).catch(fallback)

const envSchema = z.object({
  OWNER_NUMBER: z.string().optional().default(''),
  OWNER_LID: z.string().optional().default(''),
  OWNER_NAME: z.string().optional().default('Owner'),
  DELEGATE_TOKEN: z.string().optional().default(''),

  AI_BASE_URL: z.string().optional().default('').transform((v) => v.trim() || 'https://api.apisfreellm.com/v1'),
  AI_API_KEY: z.string().optional().default(''),
  AI_MODEL: z.string().optional().default('').transform((v) => v.trim() || 'free-ai'),
  AI_FALLBACK_MODELS: csv,
  AI_PROVIDER: z
    .enum(['auto', 'freellm', 'openai', 'anthropic', 'gemini'])
    .optional()
    .default('auto'),
  ANTHROPIC_API_KEY: z.string().optional().default(''),
  GEMINI_API_KEY: z.string().optional().default(''),

  IRIS_PAIRING_NUMBER: z.string().optional().default(''),
  IRIS_SESSION_ID: z.string().min(1).optional().default('iris'),
  IRIS_DATA_DIR: z.string().min(1).optional().default('./data'),
  IRIS_WORKSPACE_DIR: z.string().min(1).optional().default('./workspace'),
  IRIS_LOG_LEVEL: z
    .enum(['trace', 'debug', 'info', 'warn', 'error'])
    .optional()
    .default('info'),
  IRIS_HEALTH_HOST: z.string().optional().default('127.0.0.1'),
  IRIS_HEALTH_PORT: positiveInt(8088),

  IRIS_DEVICE_BROWSER: z.string().optional().default('android tablet'),
  IRIS_DEVICE_PLATFORM: z.string().optional().default('9'),
  IRIS_DEVICE_OS_DISPLAY_NAME: z.string().optional().default('Android'),
  IRIS_DEVICE_OS_VERSION: z.string().optional().default('14'),

  IRIS_TOOL_PERMISSIONS: csv,
  IRIS_EXEC_APPROVED: csv,
  IRIS_MAX_TOOL_ROUNDS: positiveInt(10),
  IRIS_COMPACT_AFTER_MESSAGES: positiveInt(40),
  IRIS_COMPACT_KEEP_RECENT: positiveInt(12),
  IRIS_HEARTBEAT_MS: positiveInt(3_600_000),
  IRIS_OUTGOING_MIN_DELAY_MS: nonNegativeInt(800),
  IRIS_OUTGOING_JITTER_MS: nonNegativeInt(600),

  WHISPER_CMD: z.string().optional().default(''),
  TTS_CMD: z.string().optional().default('')
})

export type IrisEnv = z.infer<typeof envSchema>

export interface IrisConfigOverrides {
  /** Additional exec command prefixes allowed by the permission gate. */
  readonly execApproved?: readonly string[]
  /** Tool permission tags granted to the agent. */
  readonly toolPermissions?: readonly string[]
  /** Heartbeat interval in milliseconds. */
  readonly heartbeatMs?: number
  /** Outgoing human-pacing delay bounds. */
  readonly outgoingMinDelayMs?: number
  readonly outgoingJitterMs?: number
  /** Maximum tool-call rounds in one agent turn. */
  readonly maxToolRounds?: number
  /** Session compaction thresholds. */
  readonly compactAfterMessages?: number
  readonly compactKeepRecent?: number
  /** Skill permissions granted by name. */
  readonly skillPermissions?: Readonly<Record<string, readonly string[]>>
}

export interface IrisConfig {
  readonly env: IrisEnv
  readonly owner: {
    readonly phoneJid: string | null
    readonly lidJid: string | null
    readonly delegateToken: string | null
    readonly name: string
  }
  readonly dataDir: string
  readonly workspaceDir: string
  readonly dbPath: string
  readonly personaDir: string
  readonly skillsDir: string
  readonly execApproved: readonly string[]
  readonly toolPermissions: ReadonlySet<string>
  readonly skillPermissions: Readonly<Record<string, readonly string[]>>
  readonly maxToolRounds: number
  readonly compactAfterMessages: number
  readonly compactKeepRecent: number
  readonly heartbeatMs: number
  readonly outgoingMinDelayMs: number
  readonly outgoingJitterMs: number
  readonly sessionId: string
}

export const DEFAULT_EXEC_APPROVED: readonly string[] = [
  'ls',
  'cat',
  'stat',
  'pwd',
  'uname',
  'uptime',
  'date',
  'whoami',
  'df',
  'free',
  'ps',
  'git status',
  'git log',
  'bun test',
  'bun run typecheck'
]

export const DEFAULT_TOOL_PERMISSIONS: readonly string[] = [
  'exec',
  'network',
  'fs',
  'whatsapp',
  'memory',
  'schedule',
  'skill'
]

export function digitsOnly(value: string): string {
  return value.replace(/\D/g, '')
}

export function normalizePhoneJid(value: string): string | null {
  const digits = digitsOnly(value.split('@')[0] ?? '')
  return digits.length >= 5 ? `${digits}@s.whatsapp.net` : null
}

export function normalizeLidJid(value: string): string | null {
  const local = (value.split('@')[0] ?? '').toLowerCase()
  const digits = digitsOnly(local)
  return digits.length >= 5 ? `${digits}@lid` : null
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: IrisConfigOverrides = {}
): IrisConfig {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('\n')
    throw new Error(`Invalid Iris configuration:\n${issues}`)
  }
  const e = parsed.data

  // Fail fast: at least one owner identifier must be configured.
  const phoneJid = normalizePhoneJid(e.OWNER_NUMBER)
  const lidJid = normalizeLidJid(e.OWNER_LID)
  if (!phoneJid && !lidJid && !e.DELEGATE_TOKEN) {
    throw new Error(
      'Owner access is not configured. Set OWNER_NUMBER and/or OWNER_LID (and optionally DELEGATE_TOKEN) in .env'
    )
  }

  const dataDir = e.IRIS_DATA_DIR
  const workspaceDir = e.IRIS_WORKSPACE_DIR
  const execApproved = Array.from(
    new Set([
      ...(e.IRIS_EXEC_APPROVED.length ? e.IRIS_EXEC_APPROVED : DEFAULT_EXEC_APPROVED),
      ...(overrides.execApproved ?? [])
    ])
  )
  const toolPermissions = Array.from(
    new Set([
      ...(e.IRIS_TOOL_PERMISSIONS.length
        ? e.IRIS_TOOL_PERMISSIONS
        : DEFAULT_TOOL_PERMISSIONS),
      ...(overrides.toolPermissions ?? [])
    ])
  )

  return {
    env: e,
    owner: {
      phoneJid,
      lidJid,
      delegateToken: e.DELEGATE_TOKEN.trim() || null,
      name: e.OWNER_NAME.trim() || 'Owner'
    },
    dataDir,
    workspaceDir,
    dbPath: `${dataDir}/iris.db`,
    personaDir: workspaceDir,
    skillsDir: `${workspaceDir}/skills`,
    execApproved,
    toolPermissions: new Set(toolPermissions),
    skillPermissions: overrides.skillPermissions ?? {},
    maxToolRounds: overrides.maxToolRounds ?? e.IRIS_MAX_TOOL_ROUNDS,
    compactAfterMessages:
      overrides.compactAfterMessages ?? e.IRIS_COMPACT_AFTER_MESSAGES,
    compactKeepRecent: overrides.compactKeepRecent ?? e.IRIS_COMPACT_KEEP_RECENT,
    heartbeatMs: overrides.heartbeatMs ?? e.IRIS_HEARTBEAT_MS,
    outgoingMinDelayMs: overrides.outgoingMinDelayMs ?? e.IRIS_OUTGOING_MIN_DELAY_MS,
    outgoingJitterMs: overrides.outgoingJitterMs ?? e.IRIS_OUTGOING_JITTER_MS,
    sessionId: e.IRIS_SESSION_ID
  }
}
