/**
 * Automatic migration status and history.
 *
 * The Host starts a migration when the plugin is enabled. This view only reads
 * the existing migration list and never asks the operator to choose sessions
 * or start a second run.
 */

import { useEffect, useState } from 'react'
import { clearMigrations, fetchMigrations } from './api.ts'
import type { Text } from './i18n.ts'
import { announceLibraryChanged } from './library.ts'
import type { MigrationItem, MigrationJob } from './types.ts'

const POLL_MS = 700

function message(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

function stamp(ms: number | undefined, locale: string): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—'
  return new Date(ms).toLocaleString(locale, { hour12: false })
}

function tally(job: MigrationJob): { done: number; failed: number; total: number } {
  const items = job.report?.items ?? []
  let done = 0
  let failed = 0
  for (const item of items) {
    if (item.status === 'migrated' || (item.status === 'skipped' && item.error === undefined)) done += 1
    else if (item.status === 'failed') failed += 1
  }
  return { done, failed, total: items.length }
}

function titleOf(row: { title?: string | undefined }, text: Text): string {
  return row.title === undefined || row.title === '' ? text.overview.untitled : row.title
}

function JobCard({ job, text, locale, onClear, clearing, canClear }: { job: MigrationJob; text: Text; locale: string; onClear: () => void; clearing: boolean; canClear: boolean }) {
  const counts = tally(job)
  const items = job.report?.items ?? []
  const failedCount = job.progress?.failed ?? counts.failed
  const problems = items.filter(item => item.status === 'failed' || item.error !== undefined)
  const total = job.progress?.total ?? counts.total
  const completed = job.progress?.completed ?? counts.done
  const percent = total > 0 ? Math.min(100, Math.max(0, (completed / total) * 100)) : 0
  const displayTotal = job.progress?.total ?? (job.progress?.phase === 'scanning' ? undefined : counts.total)
  const tone = job.status === 'completed' ? (failedCount === 0 && problems.length === 0 ? 'success' : 'warning')
    : job.status === 'running' || job.status === 'partial' ? 'warning' : 'danger'
  const statusText = job.status === 'completed'
    ? text.transfer.statusDone
    : job.status === 'partial'
      ? text.transfer.statusPartial
    : job.status === 'running'
      ? text.transfer.statusRunning
      : text.transfer.statusFailed
  const phaseText = job.progress?.phase === 'scanning'
    ? text.transfer.phaseScanning
    : job.progress?.phase === 'converting'
      ? text.transfer.phaseConverting
      : undefined
  const elapsed = job.finishedAt === undefined ? undefined : ((job.finishedAt - job.startedAt) / 1000).toFixed(1)

  return (
    <section className="dshsql-job" data-automatic={job.automatic === true ? 'true' : undefined}>
      <div className="dshsql-section-head">
        <h2 className="dshsql-section-title">{text.transfer.recent}</h2>
        <button type="button" className="dshsql-button" onClick={onClear} disabled={clearing || !canClear}>{text.transfer.clearHistory}</button>
        <span className="dshsql-spacer" />
        <span className="dshsql-muted">{stamp(job.startedAt, locale)}</span>
        <span className="dshsql-status">
          <span className="dshsql-dot" data-tone={tone === 'success' ? undefined : tone} />
          {statusText}
        </span>
      </div>
      <div className="dshsql-card">
        <div className="dshsql-job-status">
          <strong>{job.direction === 'jsonl_to_sqlite' ? 'JSONL → SQLite' : 'SQLite → JSONL'}</strong>
          <span className="dshsql-muted">{job.automatic ? text.transfer.automaticLabel : text.transfer.historyLabel}</span>
          <span className="dshsql-muted">{phaseText ?? (job.status === 'running' ? text.transfer.phaseWaiting : '')}</span>
          <span className="dshsql-muted">{elapsed === undefined ? '' : text.transfer.elapsed(elapsed)}</span>
          <span className="dshsql-spacer" />
          <span className="dshsql-mono">{completed} / {displayTotal ?? '—'}</span>
        </div>
        <div
          className="dshsql-progress"
          data-tone={failedCount === 0 ? undefined : 'danger'}
          role="progressbar"
          aria-label={phaseText ?? text.transfer.progressLabel}
          aria-valuemin={0}
          aria-valuemax={total || undefined}
          aria-valuenow={total > 0 ? Math.min(completed, total) : undefined}
        >
          <span style={{ width: `${total > 0 ? percent : job.progress?.phase === 'scanning' ? 35 : 0}%` }} />
        </div>
        {job.notice === undefined ? null : <div className="dshsql-small">{job.notice}</div>}
        {job.status === 'running' && job.progress?.phase === 'scanning' && total === 0
          ? <div className="dshsql-small">{text.transfer.scanningIndeterminate}</div>
          : null}
        {job.scanSkipped === undefined || job.scanSkipped === 0
          ? null
          : <div className="dshsql-small">{text.transfer.scanSkipped(job.scanSkipped)}</div>}
        {job.scanDeleted === undefined || job.scanDeleted === 0
          ? null
          : <div className="dshsql-small">{text.transfer.scanDeleted(job.scanDeleted)}</div>}
        {job.scanDeleteFailed === undefined || job.scanDeleteFailed === 0
          ? null
          : <div className="dshsql-error dshsql-small">{text.transfer.scanDeleteFailed(job.scanDeleteFailed)}</div>}
        {failedCount === 0 ? null : <div className="dshsql-error dshsql-small">{text.transfer.failedCount(failedCount)}</div>}
        {job.error === undefined ? null : <div className="dshsql-error dshsql-small">{job.error}</div>}
        {problems.length === 0 ? null : (
          <ul className="dshsql-small dshsql-wrap">
            {problems.map((item: MigrationItem) => (
              <li key={item.sourceSession} className="dshsql-error">
                {titleOf(item, text)}：{item.error ?? text.transfer.failedFallback}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

export function TransferTab({ text, locale }: { text: Text; locale: string }) {
  const [jobs, setJobs] = useState<MigrationJob[]>([])
  const [clearing, setClearing] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    fetchMigrations(abort.signal)
      .then((migrations) => {
        if (abort.signal.aborted) return
        setJobs(migrations.jobs)
        setError(undefined)
        if (migrations.jobs.some(job => job.status === 'running')) {
          timer = window.setTimeout(() => { setTick(value => value + 1) }, POLL_MS)
        }
      })
      .catch((failure: unknown) => { if (!abort.signal.aborted) setError(message(failure)) })
    return () => { abort.abort(); if (timer !== undefined) clearTimeout(timer) }
  }, [tick])

  const active = jobs.find(job => job.status === 'running')
  const current = active ?? jobs.at(-1)
  useEffect(() => {
    if (current?.status === 'completed' || current?.status === 'partial') announceLibraryChanged(current.report)
  }, [current?.id, current?.status])

  const runningAutomatic = jobs.some(job => job.status === 'running' && job.automatic === true)
  const clearHistory = (): void => {
    if (clearing || runningAutomatic) return
    setClearing(true)
    void clearMigrations()
      .then(() => { setJobs(previous => previous.filter(job => job.status === 'running')) })
      .catch((failure: unknown) => { setError(message(failure)) })
      .finally(() => { setClearing(false); setTick(value => value + 1) })
  }

  return (
    <>
      <div className="dshsql-card">
        <h2 className="dshsql-section-title">{text.transfer.automaticTitle}</h2>
        <p className="dshsql-muted">{text.transfer.automaticDescription}</p>
        <p className="dshsql-small">{text.transfer.overwriteDescription}</p>
      </div>
      {error === undefined ? null : <div className="dshsql-error">{error}</div>}
      {current === undefined
        ? <div className="dshsql-empty-note">{text.transfer.noRun}</div>
        : <JobCard job={current} text={text} locale={locale} onClear={clearHistory} clearing={clearing} canClear={!runningAutomatic && jobs.some(job => job.status !== 'running')} />}
    </>
  )
}
