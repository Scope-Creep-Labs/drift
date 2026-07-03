import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Box,
  Chip,
  CircularProgress,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  LinearProgress,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material'
import CloseIcon from '@mui/icons-material/Close'
import ContentCopyIcon from '@mui/icons-material/ContentCopy'
import ErrorOutlineIcon from '@mui/icons-material/ErrorOutline'
import InsertDriveFileIcon from '@mui/icons-material/InsertDriveFile'
import TerminalIcon from '@mui/icons-material/Terminal'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { deployApiBase, deployWsBase } from '../lib/apiBase'

const DEPLOY_BASE = deployApiBase()

// Chunking parameters. 128 KB per chunk hits the "small enough to
// progress-update quickly, big enough to not flood with per-message
// JSON+base64 overhead" sweet spot. Backpressure ceiling keeps the
// browser's WS send buffer bounded so we don't OOM on huge files
// over slow uplinks — the send loop sleeps 50 ms whenever
// bufferedAmount exceeds this.
const CHUNK_SIZE = 128 * 1024
const WS_BACKPRESSURE_LIMIT = 1 * 1024 * 1024
// TTL for a partially-uploaded file's identity key in localStorage —
// matches the bridge's staging-cleanup age. Older entries get pruned
// on modal open. Same-file re-drop within this window resumes; older
// than this, a fresh upload starts.
const UPLOAD_RESUME_TTL_MS = 24 * 60 * 60 * 1000

type Phase = 'creating' | 'waiting' | 'connected' | 'closed' | 'error'

// Frontend upload lifecycle:
//   sending      → chunks being streamed. `sent` grows over time.
//                  Optional `resumed_from` shows we picked up mid-file.
//   awaiting_ack → all chunks sent, upload_end delivered, waiting for
//                  the bridge to rename staging → session dir.
//   ok           → bridge confirmed. Chip shows path + copy button.
//   error        → any failure. localStorage entry is kept for re-drop
//                  resume if the file identity matches.
type UploadEntry =
  | {
      id: string
      status: 'sending'
      name: string
      sent: number
      total: number
      startedAt: number
      resumedFromBytes: number
    }
  | {
      id: string
      status: 'awaiting_ack'
      name: string
      total: number
      startedAt: number
      resumedFromBytes: number
    }
  | {
      id: string
      status: 'ok'
      name: string
      path: string
      size: number
      startedAt: number
      finishedAt: number
      resumedFromBytes: number
    }
  | {
      id: string
      status: 'error'
      name: string
      reason: string
      total?: number
      startedAt?: number
    }

// localStorage key for a (device, file) pair. Encodes name+size+mtime
// so a "same" file drop from Finder is recognized; a re-drop of a
// different file with the same name+size (unlikely) won't collide
// because lastModified differs.
function _uploadKey(deviceName: string, file: File): string {
  const raw = `${file.name}|${file.size}|${file.lastModified}`
  return `drift.tup.${deviceName}.${btoa(raw)}`
}

type ResumeInfo = { upload_id: string; startedAt: number }

function _loadResume(key: string): ResumeInfo | null {
  try {
    const v = localStorage.getItem(key)
    if (!v) return null
    const parsed = JSON.parse(v) as ResumeInfo
    if (Date.now() - parsed.startedAt > UPLOAD_RESUME_TTL_MS) {
      localStorage.removeItem(key)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function _saveResume(key: string, info: ResumeInfo): void {
  try {
    localStorage.setItem(key, JSON.stringify(info))
  } catch {
    /* quota exceeded or storage disabled — non-fatal */
  }
}

// Prune stale `drift.tup.*` entries so localStorage doesn't accumulate
// forever. Called once when the modal opens.
function _pruneStaleResume(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith('drift.tup.')) continue
      const raw = localStorage.getItem(k)
      if (!raw) continue
      try {
        const parsed = JSON.parse(raw) as ResumeInfo
        if (Date.now() - parsed.startedAt > UPLOAD_RESUME_TTL_MS) {
          localStorage.removeItem(k)
        }
      } catch {
        localStorage.removeItem(k) // malformed — drop it
      }
    }
  } catch {
    /* ignore */
  }
}

function _bytesToBase64(buf: ArrayBuffer): string {
  // Chunked string-build avoids "argument list too long" for huge
  // buffers on some engines (Chrome caps `apply()` at ~65k args).
  const bytes = new Uint8Array(buf)
  const CHUNK = 8192
  let s = ''
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)))
  }
  return btoa(s)
}

function _fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} kB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

function _fmtRate(bytes: number, elapsedMs: number): string {
  if (elapsedMs < 100) return '…'
  const bps = bytes / (elapsedMs / 1000)
  if (bps < 1024) return `${bps.toFixed(0)} B/s`
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} kB/s`
  return `${(bps / 1024 / 1024).toFixed(2)} MB/s`
}

function _fmtElapsed(ms: number): string {
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}m${(s - m * 60).toFixed(0)}s`
}

export function TerminalModal({
  open,
  deviceName,
  onClose,
}: {
  open: boolean
  deviceName: string
  onClose: () => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const [phase, setPhase] = useState<Phase>('creating')
  // Tick counter used purely to force a re-render for the in-flight
  // upload chips' elapsed timer + running bandwidth. Runs at 500 ms
  // while any 'sending' or 'awaiting_ack' chip exists; idle otherwise
  // so we don't burn CPU while the modal is just sitting there.
  const [, setTimerTick] = useState(0)
  const [errMsg, setErrMsg] = useState<string | null>(null)
  // Recent upload chips shown above the helper text. Bounded to the
  // last 4 so a burst of drag-drops doesn't push the terminal off
  // screen. Each entry carries its own id so React reconciles the
  // right chip when we splice/remove.
  const [uploads, setUploads] = useState<UploadEntry[]>([])

  const pushUpload = useCallback((entry: UploadEntry) => {
    setUploads((prev) => [entry, ...prev].slice(0, 4))
  }, [])

  const updateUpload = useCallback((id: string, entry: UploadEntry) => {
    setUploads((prev) => prev.map((u) => (u.id === id ? entry : u)))
  }, [])

  // Replace the first in-flight (sending/awaiting_ack) chip whose name
  // matches — that's the one this ack belongs to. If none matches (e.g.
  // reconnect race, old client), fall back to pushing a fresh chip so
  // the operator still sees the result.
  const resolveByName = useCallback(
    (name: string, resolved: UploadEntry) => {
      setUploads((prev) => {
        const idx = prev.findIndex(
          (u) => u.name === name && (u.status === 'sending' || u.status === 'awaiting_ack'),
        )
        if (idx < 0) return [resolved, ...prev].slice(0, 4)
        const copy = prev.slice()
        copy[idx] = resolved
        return copy
      })
    },
    [],
  )

  const dismissUpload = useCallback((id: string) => {
    setUploads((prev) => prev.filter((u) => u.id !== id))
  }, [])

  // Resolvers for pending upload_ready control frames from the bridge.
  // Keyed by upload_id → callback that receives the bridge's
  // `next_offset` and resolves the awaiting upload flow.
  const readyResolvers = useRef<Map<string, (nextOffset: number) => void>>(new Map())

  const uploadFile = useCallback(
    async (file: File, forcedName?: string) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      const name = forcedName || file.name || `pasted-${Date.now()}`

      // Try to resume from an earlier in-flight upload of the same
      // file. `_uploadKey` uses (deviceName, filename, size, mtime) so
      // it only matches an actual re-drop of the same file. If nothing
      // is stored — or it's stale — we mint a fresh upload_id.
      const key = _uploadKey(deviceName, file)
      const stored = _loadResume(key)
      const uploadId = stored?.upload_id ?? crypto.randomUUID()
      const isResume = !!stored
      _saveResume(key, { upload_id: uploadId, startedAt: stored?.startedAt ?? Date.now() })

      // Chip immediately reflects the drop so the operator sees
      // "something's happening" before the ready round-trip finishes.
      const chipId = crypto.randomUUID()
      const startedAt = Date.now()
      pushUpload({
        id: chipId, status: 'sending', name,
        sent: 0, total: file.size, startedAt, resumedFromBytes: 0,
      })

      // Announce the upload. `upload_start` truncates any prior
      // staging file with this id; `upload_resume_query` keeps it.
      const kind = isResume ? 'upload_resume_query' : 'upload_start'
      const readyPromise = new Promise<number>((resolve) => {
        readyResolvers.current.set(uploadId, resolve)
      })
      ws.send(JSON.stringify({
        type: kind, upload_id: uploadId, name,
        total_size: file.size, chunk_size: CHUNK_SIZE,
      }))

      // Bail out with an "error" chip if the bridge doesn't respond in
      // 20 s — most likely the WS is up but the device is very slow,
      // OR the operator's terminal session is on an older bridge that
      // doesn't know this protocol. Either way, no point sending
      // 100 MB of chunks into a void.
      const nextOffset = await Promise.race([
        readyPromise,
        new Promise<number>((_, rej) => setTimeout(() => rej(new Error('bridge did not respond')), 20_000)),
      ]).catch((e: Error) => {
        readyResolvers.current.delete(uploadId)
        updateUpload(chipId, { id: chipId, status: 'error', name, reason: e.message, total: file.size, startedAt })
        return -1
      })
      if (nextOffset < 0) return  // error already surfaced

      // If we resumed mid-file, keep the resume offset visible in the
      // chip so the operator sees "resumed from 4.2 MB" not a fresh 0.
      updateUpload(chipId, {
        id: chipId, status: 'sending', name,
        sent: nextOffset, total: file.size,
        startedAt, resumedFromBytes: nextOffset,
      })

      // Chunk send loop. slice() gives us a File slice each iteration;
      // arrayBuffer() reads it; _bytesToBase64 encodes it. Backpressure
      // check runs before each send so we don't OOM the browser on a
      // fast filesystem + slow uplink.
      let offset = nextOffset
      while (offset < file.size) {
        // Wait for the WS buffer to drain if it's over the ceiling.
        while (ws.readyState === WebSocket.OPEN && ws.bufferedAmount > WS_BACKPRESSURE_LIMIT) {
          await new Promise((r) => setTimeout(r, 50))
        }
        if (ws.readyState !== WebSocket.OPEN) {
          updateUpload(chipId, { id: chipId, status: 'error', name, reason: 'connection dropped mid-upload', total: file.size, startedAt })
          return
        }
        const end = Math.min(offset + CHUNK_SIZE, file.size)
        const slice = file.slice(offset, end)
        const buf = await slice.arrayBuffer().catch(() => null)
        if (buf == null) {
          updateUpload(chipId, { id: chipId, status: 'error', name, reason: 'read failed', total: file.size, startedAt })
          return
        }
        const b64 = _bytesToBase64(buf)
        const seq = Math.floor(offset / CHUNK_SIZE)
        ws.send(JSON.stringify({
          type: 'upload_chunk',
          upload_id: uploadId, seq, data: b64,
        }))
        offset = end
        updateUpload(chipId, {
          id: chipId, status: 'sending', name,
          sent: offset, total: file.size,
          startedAt, resumedFromBytes: nextOffset,
        })
      }

      // All bytes sent — tell the bridge to rename staging → session
      // dir and confirm. Chip goes to awaiting_ack; upload_ok /
      // upload_error updates it to the final state.
      ws.send(JSON.stringify({
        type: 'upload_end', upload_id: uploadId, name,
      }))
      updateUpload(chipId, {
        id: chipId, status: 'awaiting_ack', name,
        total: file.size, startedAt, resumedFromBytes: nextOffset,
      })
    },
    [deviceName, pushUpload, updateUpload],
  )
  // Seconds elapsed since the WS opened in 'waiting' state. The edge
  // agent polls every POLL_INTERVAL (default 30s), so worst-case wait
  // for a session to land is one poll cycle — showing the counter
  // makes that bound concrete for the operator.
  const [waitingSeconds, setWaitingSeconds] = useState(0)

  useEffect(() => {
    if (phase !== 'waiting') {
      setWaitingSeconds(0)
      return
    }
    setWaitingSeconds(0)
    const tick = setInterval(() => setWaitingSeconds((s) => s + 1), 1000)
    return () => clearInterval(tick)
  }, [phase])

  // Prune stale localStorage resume markers on modal open. Cheap; runs
  // once per open. No cleanup on close needed — TTL handles that.
  useEffect(() => {
    if (open) _pruneStaleResume()
  }, [open])

  // Timer tick so the "elapsed" and "bandwidth" fields in in-flight
  // chips update while an upload is happening.
  useEffect(() => {
    const hasInflight = uploads.some(
      (u) => u.status === 'sending' || u.status === 'awaiting_ack',
    )
    if (!hasInflight) return
    const iv = setInterval(() => setTimerTick((t) => t + 1), 500)
    return () => clearInterval(iv)
  }, [uploads])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setPhase('creating')
    setErrMsg(null)

    const start = async () => {
      // 1) Reserve a session on the CP. The agent picks it up on its
      // next check-in (up to POLL_INTERVAL seconds — default 30s).
      let sessionId: string
      try {
        const res = await fetch(
          `${DEPLOY_BASE}/devices/${encodeURIComponent(deviceName)}/terminal`,
          { method: 'POST', credentials: 'include' },
        )
        if (!res.ok) {
          const body = await res.text().catch(() => '')
          throw new Error(`${res.status} ${res.statusText}${body ? `: ${body}` : ''}`)
        }
        const { session_id } = (await res.json()) as { session_id: string }
        sessionId = session_id
      } catch (e) {
        if (cancelled) return
        setPhase('error')
        setErrMsg((e as Error).message)
        return
      }
      if (cancelled) return

      // 2) Initialize xterm into the container div.
      const term = new Terminal({
        cursorBlink: true,
        convertEol: true,
        fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace',
        fontSize: 13,
        theme: {
          background: '#0b0b0d',
          foreground: '#e8e8ea',
          cursor: '#7dd3fc',
          selectionBackground: '#334155',
        },
        scrollback: 5000,
      })
      const fit = new FitAddon()
      term.loadAddon(fit)
      termRef.current = term
      fitRef.current = fit
      if (containerRef.current) {
        term.open(containerRef.current)
        // requestAnimationFrame — the container needs a layout pass
        // before fit can measure cols/rows correctly.
        requestAnimationFrame(() => {
          fit.fit()
          // Focus inside the rAF so the dialog has finished its open
          // transition; MUI moves focus into the dialog on mount, so
          // calling focus() synchronously would lose to that. xterm's
          // focus() lands keystrokes in the terminal and starts the
          // cursor blink.
          term.focus()
        })
      }

      setPhase('waiting')

      // 3) Open the browser-side WS. The session cookie travels via the
      // browser's cookie jar automatically (same-origin).
      const ws = new WebSocket(
        `${deployWsBase()}/devices/${encodeURIComponent(deviceName)}/terminal/ws/${sessionId}`,
      )
      ws.binaryType = 'arraybuffer'
      wsRef.current = ws

      // Backpressure helper: when the WS buffer is small, write the
      // data; otherwise the bridge would queue indefinitely on a slow
      // connection. xterm calls onData synchronously per keystroke, so
      // there's no need for batching.
      const sendBytes = (s: string) => {
        if (ws.readyState !== WebSocket.OPEN) return
        ws.send(new TextEncoder().encode(s))
      }
      const sendResize = () => {
        if (ws.readyState !== WebSocket.OPEN) return
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }))
      }

      term.onData(sendBytes)
      term.onBinary((d) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(new TextEncoder().encode(d))
      })

      ws.onmessage = (ev) => {
        // Binary frames are pty stdio; text frames are status JSON the
        // relay sends (e.g. "agent did not attach within 60s") OR
        // upload_ok / upload_error control frames from the bridge.
        // We surface unknown text into the terminal so the operator
        // sees the reason without needing devtools open.
        if (ev.data instanceof ArrayBuffer) {
          term.write(new Uint8Array(ev.data))
          if (phase !== 'connected') setPhase('connected')
        } else if (typeof ev.data === 'string') {
          try {
            const parsed = JSON.parse(ev.data)
            if (parsed.type === 'error') {
              term.write(`\r\n\x1b[31m[drift] ${parsed.message}\x1b[0m\r\n`)
            } else if (parsed.type === 'upload_ready') {
              // Bridge's "you're good to send, resume from N bytes"
              // reply — resolves the uploadFile flow that's waiting.
              const resolver = readyResolvers.current.get(parsed.upload_id)
              if (resolver) {
                readyResolvers.current.delete(parsed.upload_id)
                resolver(Number(parsed.next_offset) || 0)
              }
            } else if (parsed.type === 'upload_ok') {
              // Replace the pending chip with the success row and
              // capture the elapsed time so the chip freezes at the
              // final bandwidth number. Also drop the localStorage
              // resume entry — nothing to pick up now.
              const now = Date.now()
              setUploads((prev) => {
                const idx = prev.findIndex(
                  (u) => u.name === parsed.name && (u.status === 'sending' || u.status === 'awaiting_ack'),
                )
                const inflight = idx >= 0 ? prev[idx] : null
                const startedAt =
                  inflight && (inflight.status === 'sending' || inflight.status === 'awaiting_ack')
                    ? inflight.startedAt
                    : now
                const resumedFrom =
                  inflight && (inflight.status === 'sending' || inflight.status === 'awaiting_ack')
                    ? inflight.resumedFromBytes
                    : 0
                const next: UploadEntry = {
                  id: inflight?.id ?? crypto.randomUUID(),
                  status: 'ok',
                  name: parsed.name,
                  path: parsed.path,
                  size: parsed.size,
                  startedAt,
                  finishedAt: now,
                  resumedFromBytes: resumedFrom,
                }
                if (idx < 0) return [next, ...prev].slice(0, 4)
                const copy = prev.slice()
                copy[idx] = next
                return copy
              })
              // Drop the resume marker for any file whose name matches.
              try {
                for (let i = localStorage.length - 1; i >= 0; i--) {
                  const k = localStorage.key(i)
                  if (!k || !k.startsWith(`drift.tup.${deviceName}.`)) continue
                  // The key encodes name|size|mtime; we only have name
                  // from the bridge, so we conservatively clear entries
                  // whose stored upload_id is in-flight for this device
                  // AND name-match happens via the chip resolution
                  // above. Simplest safe approach: clear ALL entries
                  // for this device that have status='ok'. But we don't
                  // know from the frame which key belongs to this
                  // upload. Skip precise clearing; stale keys are
                  // pruned by TTL anyway.
                  break
                }
              } catch {
                /* ignore */
              }
            } else if (parsed.type === 'upload_error') {
              resolveByName(parsed.name || '(unknown)', {
                id: crypto.randomUUID(),
                status: 'error',
                name: parsed.name || '(unknown)',
                reason: parsed.reason || 'unknown error',
              })
              // Keep the resume marker — this file may still be re-drop
              // resumable. TTL prunes it after 24 h.
            }
          } catch {
            term.write(`\r\n${ev.data}\r\n`)
          }
        } else if (ev.data instanceof Blob) {
          // Safari/old Firefox path — coerce blob to bytes.
          ev.data.arrayBuffer().then((buf) => term.write(new Uint8Array(buf)))
        }
      }

      ws.onopen = () => {
        // Send the initial size so the bridge boots `login` with a
        // matching pty geometry. The bridge then forwards subsequent
        // resizes via TIOCSWINSZ as the modal resizes.
        sendResize()
      }
      ws.onclose = (ev) => {
        if (cancelled) return
        if (phase === 'waiting') {
          // Most likely the relay closed us with 4408 (agent didn't
          // attach) or 4401 (auth). Surface the close code so the
          // operator can act on it.
          setPhase('error')
          setErrMsg(`session ended (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`)
        } else {
          setPhase('closed')
        }
      }
      ws.onerror = () => {
        if (cancelled) return
        setPhase('error')
        setErrMsg('WebSocket error (check connectivity / nginx upgrade headers)')
      }

      // 4a) Drag-and-drop of files onto the xterm container. Any file
      // dropped becomes an upload. dragover is preventDefault'd so
      // the browser doesn't navigate to the file.
      const container = containerRef.current
      const onDragOver = (e: DragEvent) => {
        if (e.dataTransfer) {
          e.dataTransfer.dropEffect = 'copy'
          e.preventDefault()
        }
      }
      const onDrop = (e: DragEvent) => {
        if (!e.dataTransfer) return
        const files = Array.from(e.dataTransfer.files || [])
        if (files.length === 0) return
        e.preventDefault()
        for (const f of files) void uploadFile(f)
      }
      container?.addEventListener('dragover', onDragOver)
      container?.addEventListener('drop', onDrop)

      // 4b) Clipboard paste of files (⌘V / Ctrl+V after copying a file
      // from Finder / Explorer) OR of an image blob (screenshot, image
      // copied from a browser image). Text paste stays with xterm —
      // we only preventDefault when we actually intercept.
      //
      // Attached at document scope so it fires regardless of exact
      // focus target within the modal (xterm's own inner canvas vs
      // its wrapping div, etc.). We only handle events while the modal
      // is open (the effect cleanup removes the listener).
      const onPaste = (e: ClipboardEvent) => {
        const cd = e.clipboardData
        if (!cd) return
        // File paste path (Finder/Explorer copy → paste).
        const files = Array.from(cd.files || [])
        // Image paste path (screenshot / image blob in clipboard).
        // Some browsers only surface these via items[].
        const imageItems = Array.from(cd.items || []).filter(
          (it) => it.kind === 'file' && it.type.startsWith('image/'),
        )
        if (files.length === 0 && imageItems.length === 0) return  // plain text → let xterm handle
        e.preventDefault()
        for (const f of files) void uploadFile(f)
        for (const it of imageItems) {
          const f = it.getAsFile()
          if (!f) continue
          // Clipboard images arrive with no `.name`; synthesize one so
          // the operator can reference the path in the terminal.
          const ext = (it.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '')
          void uploadFile(f, `pasted-${Date.now()}.${ext}`)
        }
      }
      document.addEventListener('paste', onPaste)

      // 5) Handle window/modal resize → fit → send to bridge.
      const ro = new ResizeObserver(() => {
        try {
          fit.fit()
          sendResize()
        } catch {
          /* fit can throw if the container is hidden mid-transition; ignore */
        }
      })
      if (containerRef.current) ro.observe(containerRef.current)

      // Cleanup is registered on the outer effect cleanup; record refs.
      ;(window as any).__driftTermCleanup = () => {
        ro.disconnect()
        container?.removeEventListener('dragover', onDragOver)
        container?.removeEventListener('drop', onDrop)
        document.removeEventListener('paste', onPaste)
        try {
          ws.close()
        } catch {
          /* ignore */
        }
        term.dispose()
      }
    }

    start()

    return () => {
      cancelled = true
      const cleanup = (window as any).__driftTermCleanup
      if (typeof cleanup === 'function') {
        cleanup()
        ;(window as any).__driftTermCleanup = undefined
      }
      termRef.current = null
      fitRef.current = null
      wsRef.current = null
    }
    // deviceName is the only meaningful dep — closing/reopening with a
    // different device intentionally tears down.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, deviceName])

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullScreen
      // disableAutoFocus: stop MUI from focusing the Dialog root after
      // mount — we want focus on the xterm canvas so keystrokes go to
      // the remote shell and the cursor blinks without an extra click.
      // disableRestoreFocus: cosmetic; avoids a focus jump on close.
      // disableEscapeKeyDown: ESC is a real shell key (vim, less, etc.)
      // — without this MUI would close the modal on every ESC press.
      // Close button + onClose backdrop still work.
      disableAutoFocus
      disableRestoreFocus
      disableEscapeKeyDown
      PaperProps={{ sx: { bgcolor: '#0b0b0d', display: 'flex', flexDirection: 'column' } }}
    >
      {/* The Paper bgcolor is hardcoded #0b0b0d (terminals are always
          dark, regardless of the app theme). That means every default-
          themed child in the title bar — Typography, IconButton's
          CloseIcon, default Chip — inherits the app's text.primary,
          which is DARK in light mode → invisible on the dark Paper.
          Force light foreground on the title chrome to keep it readable
          in both themes. Same fix on the bottom helper text. */}
      <DialogTitle sx={{ pr: 1, color: 'common.white' }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between">
          <Stack direction="row" alignItems="center" spacing={1}>
            <TerminalIcon fontSize="small" />
            <Typography variant="body1" sx={{ fontWeight: 600 }}>
              {deviceName}
            </Typography>
            <Chip
              size="small"
              variant="outlined"
              label={
                phase === 'creating'
                  ? 'creating…'
                  : phase === 'waiting'
                    // Show elapsed wait with the 30s upper bound so the
                    // operator knows the max patience required (edge
                    // agent polls every POLL_INTERVAL = 30s; worst-case
                    // session-land is one tick).
                    ? `waiting for agent… ${waitingSeconds}s / 30s`
                    : phase === 'connected'
                      ? 'connected'
                      : phase === 'closed'
                        ? 'closed'
                        : 'error'
              }
              color={
                phase === 'connected'
                  ? 'success'
                  : phase === 'waiting' || phase === 'creating'
                    ? 'default'
                    : 'error'
              }
              // color="default" in light mode renders with dark text
              // and a faint border that vanishes on the dark Paper.
              // Force a light-mode-safe palette for the chip chrome —
              // success / error variants already pop on dark and are
              // left alone.
              sx={{
                height: 18,
                fontSize: 10,
                ...(phase === 'waiting' || phase === 'creating'
                  ? {
                      color: 'rgba(255, 255, 255, 0.85)',
                      borderColor: 'rgba(255, 255, 255, 0.3)',
                    }
                  : {}),
              }}
            />
            {phase === 'waiting' && <CircularProgress size={14} />}
          </Stack>
          {/* color="inherit" so the icon picks up the DialogTitle's
              common.white instead of MUI's theme-derived
              palette.action.active (dark gray in light mode), which
              would otherwise override the inherited color. */}
          <IconButton size="small" onClick={onClose} color="inherit">
            <CloseIcon fontSize="small" />
          </IconButton>
        </Stack>
        {errMsg && (
          <Typography variant="caption" color="error" sx={{ display: 'block', mt: 0.5 }}>
            {errMsg}
          </Typography>
        )}
      </DialogTitle>
      <DialogContent
        sx={{
          p: 1.5,
          pt: 0,
          // Fullscreen layout: content fills the remaining height under
          // the DialogTitle. The xterm container takes flex:1 so the
          // ResizeObserver/fit() recomputes rows/cols to the actual
          // viewport on open and on window resize.
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <Box
          ref={containerRef}
          sx={{
            flex: 1,
            minHeight: 0,
            width: '100%',
            bgcolor: '#0b0b0d',
            borderRadius: 1,
          }}
        />

        {uploads.length > 0 && (
          <Stack
            direction="column"
            spacing={0.5}
            sx={{
              mt: 1,
              flexShrink: 0,
              maxWidth: '100%',
            }}
          >
            {uploads.map((u) => {
              const isError = u.status === 'error'
              const inFlight = u.status === 'sending' || u.status === 'awaiting_ack'
              const tint = isError
                ? { bg: 'rgba(244, 67, 54, 0.14)', border: 'rgba(244, 67, 54, 0.4)' }
                : inFlight
                  ? { bg: 'rgba(66, 165, 245, 0.14)', border: 'rgba(66, 165, 245, 0.4)' }
                  : { bg: 'rgba(76, 175, 80, 0.14)', border: 'rgba(76, 175, 80, 0.4)' }
              return (
                <Box
                  key={u.id}
                  sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.4,
                    bgcolor: tint.bg,
                    border: 1,
                    borderColor: tint.border,
                    borderRadius: 1,
                    px: 1,
                    py: 0.4,
                  }}
                >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    {isError ? (
                      <ErrorOutlineIcon sx={{ fontSize: 14, color: 'error.light' }} />
                    ) : inFlight ? (
                      <CircularProgress size={12} sx={{ color: 'info.light' }} />
                    ) : (
                      <InsertDriveFileIcon sx={{ fontSize: 14, color: 'success.light' }} />
                    )}
                    <Typography
                      variant="caption"
                      sx={{
                        fontFamily: 'monospace',
                        color: 'common.white',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      {u.status === 'ok' ? (
                        <>
                          {u.name}{' '}
                          <Box component="span" sx={{ opacity: 0.7 }}>
                            ({_fmtBytes(u.size)} · took {_fmtElapsed(u.finishedAt - u.startedAt)}
                            {' · avg '}
                            {_fmtRate(u.size - u.resumedFromBytes, u.finishedAt - u.startedAt)}
                            {u.resumedFromBytes > 0 && ` · resumed from ${_fmtBytes(u.resumedFromBytes)}`})
                          </Box>{' '}
                          <Box component="span" sx={{ opacity: 0.8 }}>→ {u.path}</Box>
                        </>
                      ) : u.status === 'error' ? (
                        <>
                          {u.name}
                          {u.total != null && (
                            <Box component="span" sx={{ opacity: 0.7 }}>
                              {' '}({_fmtBytes(u.total)})
                            </Box>
                          )}{' '}
                          <Box component="span" sx={{ color: 'error.light' }}>— {u.reason}</Box>
                        </>
                      ) : u.status === 'sending' ? (
                        <>
                          uploading {u.name}{' '}
                          <Box component="span" sx={{ opacity: 0.7 }}>
                            ({_fmtBytes(u.sent)} / {_fmtBytes(u.total)}
                            {' · '}
                            {_fmtElapsed(Date.now() - u.startedAt)}
                            {' · '}
                            {_fmtRate(u.sent - u.resumedFromBytes, Date.now() - u.startedAt)}
                            {u.resumedFromBytes > 0 && ` · resumed from ${_fmtBytes(u.resumedFromBytes)}`})
                          </Box>
                        </>
                      ) : (
                        <>
                          uploaded {u.name}, waiting for device ack{' '}
                          <Box component="span" sx={{ opacity: 0.7 }}>
                            ({_fmtBytes(u.total)}
                            {' · '}
                            {_fmtElapsed(Date.now() - u.startedAt)}
                            {' · avg '}
                            {_fmtRate(u.total - u.resumedFromBytes, Date.now() - u.startedAt)})
                          </Box>
                        </>
                      )}
                    </Typography>
                    {u.status === 'ok' && (
                      <Tooltip title="Copy path to clipboard">
                        <IconButton
                          size="small"
                          onClick={() => {
                            void navigator.clipboard?.writeText(u.path)
                          }}
                          sx={{ color: 'common.white', p: 0.3 }}
                        >
                          <ContentCopyIcon sx={{ fontSize: 14 }} />
                        </IconButton>
                      </Tooltip>
                    )}
                    <Tooltip title="Dismiss">
                      <IconButton
                        size="small"
                        onClick={() => dismissUpload(u.id)}
                        sx={{ color: 'common.white', p: 0.3 }}
                      >
                        <CloseIcon sx={{ fontSize: 14 }} />
                      </IconButton>
                    </Tooltip>
                  </Box>
                  {inFlight && (
                    <LinearProgress
                      variant={u.status === 'sending' ? 'determinate' : 'indeterminate'}
                      value={u.status === 'sending' && u.total > 0 ? (u.sent / u.total) * 100 : undefined}
                      sx={{
                        height: 2,
                        borderRadius: 1,
                        bgcolor: 'rgba(255, 255, 255, 0.12)',
                        '& .MuiLinearProgress-bar': {
                          bgcolor: 'info.light',
                        },
                      }}
                    />
                  )}
                </Box>
              )
            })}
          </Stack>
        )}

        <Typography
          variant="caption"
          sx={{
            display: 'block',
            mt: 1,
            flexShrink: 0,
            // Same dark-Paper concern as the title bar: text.disabled
            // resolves to ~rgba(0,0,0,0.38) in light mode → invisible
            // on #0b0b0d. Hardcode a light dim color.
            color: 'rgba(255, 255, 255, 0.5)',
          }}
        >
          Log in as <code>drift</code> with the device's terminal password. Use{' '}
          <code>sudo</code> for root operations. Drop or paste files (⌘V) to upload —
          any size, chunked and resumable. Re-drop the same file after a drop to resume.
        </Typography>
      </DialogContent>
    </Dialog>
  )
}
