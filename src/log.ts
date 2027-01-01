import pino from 'pino'

export type IrisLogger = pino.Logger

export function createLogger(level: string = 'info'): IrisLogger {
  return pino({
    level,
    redact: {
      paths: [
        '*.apiKey',
        '*.token',
        '*.secret',
        '*.mediaKey',
        '*.credentials',
        '*.noiseKeyPair',
        '*.signedPreKey',
        '*.advSecretKey',
        '*.serverStaticKey',
        '*.serverStaticPqKey',
        '*.companionEncStatic',
        'req.headers.authorization',
        'res.headers["set-cookie"]'
      ],
      censor: '[redacted]'
    }
  })
}
