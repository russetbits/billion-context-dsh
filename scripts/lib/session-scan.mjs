// Cross-session scanning for the audit CLI.
//
// WHY THIS EXISTS: every session-forensics probe so far was a throwaway script under
// `.tmp/`, which is not versioned and is wiped — so the same measurement got re-derived
// from scratch each round, usually with a slightly different (and usually wrong)
// definition. Two of those re-derivations over-counted carriers by 5x; one judged 302
// sessions empty because it decoded only the first zstd frame. Keeping the scan loop here
// means the definitions are versioned, reviewed, and covered by a fixture test.
//
// PRIVACY BOUNDARY, and it is an interface contract, not a suggestion: callers get
// **counts and enum-ish labels only**. A scan function must never return or print event
// bodies, tool arguments, message text, file paths from the user's tree, or session ids.
// Tool NAMES are allowed (they are harness schema names, not user content). The CLI prints
// aggregates; `tests/session-census.test.ts` fails if any fixture body text or fixture path
// appears in its output. Nothing here sends anything anywhere — the whole tool is local.
//
// The session file layout is the same one `scripts/lib/session-snapshot.mjs` documents,
// and decoding goes through its `zstd-frames.mjs` for the same reason: a one-shot decode
// yields only the first frame and reports nothing about the rest.
//
// @module scripts/lib/session-scan

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { decodeSessionLog } from './zstd-frames.mjs'

/** The on-disk name the JSONL persistence plugin writes per session directory. */
export const SESSION_FILE_NAME = 'session.v4.jsonl.zstd'

/**
 * Where session logs live. Override with `DSH_SESSIONS_DIR` (tests use that to point at a
 * fixture tree). No hardcoded absolute path — a committed one would name this machine.
 */
export const defaultRoot = () => process.env.DSH_SESSIONS_DIR ?? join(homedir(), '.dsh', 'sessions')

/**
 * Every session log under a profile-sessions root: `<root>/<profile>/<session>/session.v4.jsonl.zstd`.
 * Depth is fixed on purpose. A recursive walk would also pick up the plugin's own temp
 * session trees, whose directories share the file name.
 */
export const findSessionFiles = (root = defaultRoot()) => {
  if (!existsSync(root)) return []
  const found = []
  for (const profile of readdirSync(root)) {
    const profileDir = join(root, profile)
    if (!statSync(profileDir).isDirectory()) continue
    for (const entry of readdirSync(profileDir)) {
      const candidate = join(profileDir, entry, SESSION_FILE_NAME)
      if (existsSync(candidate)) found.push(candidate)
    }
  }
  return found.sort()
}

/** A row that could not be parsed is counted, never dropped silently. */
export const parseEvents = (text) => {
  const events = []
  let unparsed = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event === 'object') events.push(event)
      else unparsed += 1
    } catch {
      unparsed += 1
    }
  }
  return { events, unparsed }
}

/**
 * Decode one session log and hand every event row to `visit`.
 *
 * A frame that fails to decode THROWS (see `zstd-frames.mjs`): a scan that skipped a bad
 * frame would report a confident number computed from a silently truncated corpus.
 */
export const scanSessionFile = (filePath, visit) => {
  const { text, frames } = decodeSessionLog(readFileSync(filePath))
  const { events, unparsed } = parseEvents(text)
  for (const event of events) visit(event)
  return { events: events.length, unparsed, frames }
}

/**
 * Scan every session log under `root`. Returns the number of files and rows scanned —
 * deliberately nothing about WHICH files, so a view cannot accidentally leak a path.
 */
export const scanAll = (visit, root = defaultRoot()) => {
  const files = findSessionFiles(root)
  let rows = 0
  let unparsed = 0
  let frames = 0
  for (const file of files) {
    const scanned = scanSessionFile(file, visit)
    rows += scanned.events
    unparsed += scanned.unparsed
    frames += scanned.frames
  }
  return { files: files.length, rows, unparsed, frames }
}
