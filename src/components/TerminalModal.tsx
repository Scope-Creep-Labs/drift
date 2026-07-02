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

// Max single-frame upload budget. Base64 has ~4/3 overhead so a 7 MB
// raw file becomes a ~9.3 MB frame; bridge's WS max_size is 10 MiB.
// Larger files would need chunking — deferred; 7 MB covers configs,
// scripts, small logs, screenshots, most zips.
const MAX_UPLOAD_BYTES = 7 * 1024 * 1024

type Phase = 'creating' | 'waiting' | 'connected' | 'closed' | 'error'

type UploadEntry =
  // 'sending' — frame in WS buffer, `sent`/`total` track the flush.
  //   Once `sent === total` the socket is drained but the bridge
  //   hasn't ack'd yet, so we flip to 'awaiting_ack' (indeterminate
  //   spinner) until upload_ok / upload_error arrives.
  | { id: string; status: 'sending'; name: string; sent: number; total: number }
  | { id: string; status: 'awaiting_ack'; name: string; total: number }
  | { id: string; status: 'ok'; name: string; path: string; size: number }
  | { id: string; status: 'error'; name: string; reason: string }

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

  const uploadFile = useCallback(
    async (file: File, forcedName?: string) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return
      const name = forcedName || file.name || `pasted-${Date.now()}`
      if (file.size > MAX_UPLOAD_BYTES) {
        pushUpload({
          id: crypto.randomUUID(),
          status: 'error',
          name,
          reason: `file too large (${(file.size / 1024 / 1024).toFixed(1)} MB, max 7 MB)`,
        })
        return
      }
      const id = crypto.randomUUID()
      // Show the chip as soon as the drop/paste lands — operator sees
      // "something is happening" before the base64 conversion or WS
      // flush finishes. Total is the raw file size; we update `sent`
      // during the flush.
      pushUpload({ id, status: 'sending', name, sent: 0, total: file.size })
      // FileReader→dataURL is the cross-browser way to get base64.
      // Slice off the `data:<mime>;base64,` prefix and keep just the
      // payload the bridge expects.
      const b64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
          const s = reader.result as string
          const comma = s.indexOf(',')
          resolve(comma >= 0 ? s.slice(comma + 1) : s)
        }
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
      }).catch((): string | null => null)
      if (b64 == null) {
        updateUpload(id, { id, status: 'error', name, reason: 'read failed' })
        return
      }
      // Build the frame and track how many of its bytes drain from the
      // WS send buffer over time. WS.send is synchronous — the buffer
      // fills instantly; the `bufferedAmount` decreases as bytes leave
      // for the network. `startBuf` is the baseline from any prior
      // in-flight data; `frame.length` is our contribution.
      const frame = JSON.stringify({ type: 'upload', name, data: b64 })
      const frameSize = frame.length
      const startBuf = ws.bufferedAmount
      ws.send(frame)
      // Poll the buffered amount every 60 ms until our contribution
      // has flushed. Then flip to `awaiting_ack` — server hasn't
      // confirmed yet but there's nothing more to send. The bridge's
      // upload_ok/upload_error handler flips again to `ok`/`error`.
      const startedAt = Date.now()
      const flush = () => {
        if (ws.readyState !== WebSocket.OPEN) {
          updateUpload(id, { id, status: 'error', name, reason: 'connection dropped mid-upload' })
          return
        }
        const remaining = Math.max(0, ws.bufferedAmount - startBuf)
        const sentBytes = frameSize - remaining
        // Map WS payload progress back onto the raw file size for a
        // more meaningful "% of THIS file" number the operator sees.
        const filePct = sentBytes / frameSize
        const sentAsFile = Math.min(file.size, Math.round(file.size * filePct))
        if (remaining <= 0) {
          updateUpload(id, { id, status: 'awaiting_ack', name, total: file.size })
          return
        }
        updateUpload(id, { id, status: 'sending', name, sent: sentAsFile, total: file.size })
        // If somehow we've been waiting >30 s (huge file on cellular),
        // still keep polling — the bridge will eventually ack or the
        // WS will close. Guard against runaway with a max age of 5 min.
        if (Date.now() - startedAt < 5 * 60_000) setTimeout(flush, 60)
      }
      flush()
    },
    [pushUpload, updateUpload],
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
            } else if (parsed.type === 'upload_ok') {
              // Replace the pending chip for THIS file with the ack.
              // resolveByName falls back to pushing a fresh chip if
              // it can't find the matching one (rare).
              resolveByName(parsed.name, {
                id: crypto.randomUUID(),
                status: 'ok',
                name: parsed.name,
                path: parsed.path,
                size: parsed.size,
              })
            } else if (parsed.type === 'upload_error') {
              resolveByName(parsed.name || '(unknown)', {
                id: crypto.randomUUID(),
                status: 'error',
                name: parsed.name || '(unknown)',
                reason: parsed.reason || 'unknown error',
              })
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
                          <Box component="span" sx={{ opacity: 0.7 }}>({u.size} bytes)</Box>{' '}
                          <Box component="span" sx={{ opacity: 0.8 }}>→ {u.path}</Box>
                        </>
                      ) : u.status === 'error' ? (
                        <>
                          {u.name}{' '}
                          <Box component="span" sx={{ color: 'error.light' }}>— {u.reason}</Box>
                        </>
                      ) : u.status === 'sending' ? (
                        <>
                          uploading {u.name}{' '}
                          <Box component="span" sx={{ opacity: 0.7 }}>
                            ({(u.sent / 1024).toFixed(0)} / {(u.total / 1024).toFixed(0)} kB)
                          </Box>
                        </>
                      ) : (
                        <>
                          uploaded {u.name}, waiting for device ack{' '}
                          <Box component="span" sx={{ opacity: 0.7 }}>
                            ({(u.total / 1024).toFixed(0)} kB)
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
          appears at the path shown above.
        </Typography>
      </DialogContent>
    </Dialog>
  )
}
