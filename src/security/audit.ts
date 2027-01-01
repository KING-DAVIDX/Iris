import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AuditRow, IrisDb } from '../db'
import type { IrisLogger } from '../log'

export class AuditLog {
  private readonly jsonlPath: string
  private readonly db: IrisDb
  private readonly log: IrisLogger

  constructor(db: IrisDb, jsonlPath: string, logger: IrisLogger) {
    this.db = db
    this.jsonlPath = jsonlPath
    this.log = logger
    mkdirSync(dirname(jsonlPath), { recursive: true })
  }

  record(entry: Omit<AuditRow, 'tsMs'>): void {
    const full: AuditRow = { ...entry, tsMs: Date.now() }
    this.db.appendAudit(full)
    try {
      appendFileSync(this.jsonlPath, `${JSON.stringify(full)}\n`)
    } catch (err) {
      this.log.error({ err }, 'audit JSONL write failed')
    }
  }
}
