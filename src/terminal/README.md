# FluxAgent native terminal engine

This directory contains the terminal surface implementation. It does not depend
on Ink or React. The application supplies an immutable frame; the renderer owns
the physical terminal and is its sole screen writer.

- `text.ts` segments graphemes and measures terminal cells with `string-width`.
  Only SGR styling survives sanitization. Cursor commands, OSC payloads, terminal
  replies and control characters cannot escape into the framebuffer. Wrapping
  retains the effective SGR state while resetting the terminal at every row.
- `frame.ts` fixes the frame to the terminal's current rows and columns. Text
  leaves the final physical column unused, preventing delayed auto-wrap at the
  lower right corner. Cursor coordinates are zero based and bounded.
- `renderer.ts` compares retained frames and patches changed rows with absolute
  cursor positioning. Each changed row resets styles before erasing its complete
  old contents, including wide-character tails. It never emits a newline. Burst
  updates coalesce to the newest frame at a maximum of 30 scheduled draws per
  second. A blocked output retains one pending frame until `drain`.
  `isPresented(frame)` lets approval handling distinguish a built frame from
  one that has actually reached an unblocked output.
- `session.ts` owns alternate-screen, cursor, bracketed-paste and optional mouse
  reporting modes. Input remains raw text for the application's decoder. Startup
  errors, exit, interrupt, terminate and hangup restore the previous raw-input
  state. `SIGCONT` reestablishes input modes and invokes `onResume` so the owning
  application can invalidate the physical frame.
- `viewport.ts` separates following the tail from reading an older semantic row.
  Changes above a retained key preserve its local offset; new output does not
  take over reading until the user returns to the tail. The application resolves
  source-level keys when a width change rewraps text. Identical geometry reuses
  the complete retained index; append-only updates extend its existing prefix.

The implementation was written independently after inspecting these rendering
principles in the requested references:

- Codex `codex-rs/tui/src/custom_terminal.rs`: retained current and previous
  buffers, and `tui/frame_requester.rs`: coalesced frame requests.
- Codex `codex-rs/tui/src/transcript_view.rs`: semantic reading anchors.
- The supplied third-party Claude Code repository's `src/ink/renderer.ts`:
  alternate-screen viewport height is a hard boundary; `src/ink/log-update.ts`:
  wide-character cells and explicit style reset when content shrinks.

No source code from the third-party Claude Code repository is included here.
Its mechanisms were studied as a reference; this is a separate implementation.

`terminal.test.ts` checks both pure models and actual terminal interpretation
through `@xterm/headless`, including grapheme layout, row shrinking, background
reset, no scrollback growth, backpressure, scheduling and terminal cleanup.
