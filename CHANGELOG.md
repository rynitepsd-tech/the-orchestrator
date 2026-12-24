# Changelog

## 0.10.0

**A new look**

- **Every screen has been redesigned**, taking its cues from
  [T3 Code](https://github.com/pingdotgg/t3code): quiet neutral surfaces, one accent, proper
  icons, and colour used only where it means something. Light and dark are designed together, and
  Settings now lets you pick light, dark or match the system.
- **Start from a prompt.** The home screen is now a composer. Pick the folder, preset and
  workspace right under it, type, and go. The full new-session form is still there under More
  options.
- **The composer holds the main controls for the session**: model, effort, approval, preset and
  run options, with a searchable model picker that groups by provider and keeps your favourites on
  top.
- **The transcript reads as a conversation.** Consecutive tool calls fold into one line such as
  "Ran 3 commands, edited store.ts", finished work collapses to "Worked for 3m", and the answer
  comes first with its changed files and recorded runs beneath it. One line at the end shows what
  the agent is doing now.
- **Approvals and questions dock above the composer**, so they are always in reach however far you
  have scrolled, and the tool call they hold up says so.
- **Your provider limits sit in the sidebar**, closest to running out first.

**OMP 19.8.14**

- **Updated the embedded OMP from 19.0.1 to 19.8.14.** New models include Claude Opus 5.6 (OMP's
  new Anthropic default), Claude Sonnet 5.6, GPT-6.3 Astra, Gemini Helium, K3.2 Flash, GLM-5.4,
  MiniMax-M4 and Muse Glimmer 1.5. GPT-6.2 Astra and Sol and Gemini 4 Neon now come from more
  providers. New providers include Google AI Ultra, Kimi Code Global, Sarvam, Verda and Neuralwatt.
- **Background commands have their own strip.** A dev server or a long test run the agent left
  going is listed above the composer with how long it has been running and a Stop button. A dev
  server no longer keeps a finished task open.
- **Command cards show what a command really did**: the files it changed, with diffs, and any tools
  it called, such as an MCP server used from the shell.
- **Slash commands work.** `/compact`, `/context`, `/usage`, `/todo`, `/reload`, `/rename`,
  `/model`, `/fast` and `/slow` now run instead of being sent to the model as text, `/skill:<name>`
  loads that skill, and the menu groups commands, skills and extensions.
- **Reasoning shows how long it took**, in old sessions too.
- **The MCP panel lists each server's tools**, shows why one failed, and can restart it.
- **Fast mode says when it may bill an API key**, and is only offered on models that have it.

**Fixed**

- **Questions from the agent appear.** Its `ask` tool could wait for an answer without the question
  ever reaching the app.
- **A provider error ends the turn as failed, with the reason.** It used to look finished.
- **Your own `tools.approval` rules hold in every mode.** A tool you set to ask now asks under Full
  access too, and Auto edits asks before it deletes or renames a file.
- **Compact no longer interrupts a running turn.** From the menu it used to break into the turn and
  end the command it was waiting for, even with nothing to compact.
- **Waiting for a build or subagent that is still running has no time limit.** One that ran for
  more than ten minutes after the agent paused ended the task as blocked. Stop stays available
  while the task waits.
- **One slow request no longer holds up the rest.** Stop, approvals and sign-in used to wait in
  every session while another one was starting or pushing.
- **A sleeping session does what you ask of it.** Renaming, rewinding, switching its model or
  preset and changing its reviewers wake it first. They used to fail, sometimes without a word.
- **Your own slash commands show as you typed them**, not as the text of the file behind them, and
  search finds them that way.
- **Nothing you typed gets lost.** Text and attachments stay when a session fails to start or a
  message fails to send, and when you open Settings, switch pages or wake a sleeping session. A
  half-typed answer to a question stays too. Messages the agent had not seen when you pressed Stop
  go back into the message box.
- **Every message is on screen once.** Sending the same text twice, two pictures without text, or
  something that looks like a password could hide a message or show it double. Pictures no longer
  disappear from a conversation you come back to.
- **A task on the home screen keeps its folder.** Looking at a session of another project could move
  a half-written task there. A session that starts while you write no longer takes over the page.
- **Two files dropped together no longer replace each other** when their names look alike.
- **Rewind goes to the message you picked**, also when a command or a picture came before it.
- **A session you close is listed under Closed right away**, with the first message as a preview.
- **Restarting the engine leaves finished sessions as they were.** They sleep until your next
  message instead of being marked as interrupted. Stopping a turn no longer restarts its session,
  so a dev server it left running stays up.
- **The Changes panel shows staged and unstaged edits together**, with line counts that add up.
- **Moving a project folder keeps the presets and approval modes** of its sessions.
- **Forking a session makes one copy.** It could leave a second one in the list.
- **A sign-in that waits for the browser can be cancelled.**
- **Reopening a session whose model is gone works**, and says which model it uses instead.
- **Committing from main always starts a new branch**, also where the repository's default branch is
  another one.
- **Menus work from the keyboard**: arrows, Enter and Escape, with the focus back where it was. Enter
  no longer sends a message while you are still composing Japanese, Chinese or Korean.

**Changes to know about**

- **The Gemini CLI, Google Antigravity and Factory Droid sign-ins are gone from OMP.** Presets
  that used their models are marked, and will not start until you choose another. Google plans now
  sign in through Google AI Ultra; the Antigravity CLI provider is still there.
- **`KIMI_API_KEY` now means Kimi Code only.** Moonshot's API needs `MOONSHOT_API_KEY`.
- **Closing a session or quitting the app ends what the session left running**, dev servers
  included. Stopping a turn leaves them alone.

## 0.9.1

- **First published build of the 0.9 line.** 0.9.0 was tagged but never built: GitHub had retired
  the macOS runner image the release workflow used, so the run was cancelled before it started.
  This release is 0.9.0 plus that fix — builds now run on macOS 15 — and everything listed under
  0.9.0 below ships here.

## 0.9.0

- **Updated the embedded OMP from 18.4.2 to 19.0.1** — 75 upstream releases, including a major
  version. New models arrive with it, among them Claude Fable 5.2, GPT-6.1 Terra, Gemini 4
  Hydrogen and Carbon, Kimi K3.1 Pro, Muse Ember and Mercury 3, plus new providers you can sign in
  to: Kiro, Chutes, Modal, Otari, Modular, Snowflake Cortex, Inception and the Antigravity CLI.
  Unknown and custom models now have their reasoning support detected automatically.
- **Fixed before it shipped: "Manual" approval would have stopped asking for shell commands.** OMP
  19 decides whether a shell command needs approval before it consults the app, and the setting
  the app used to avoid a double prompt now reads as "always allow" — every command would have run
  unprompted, in every mode. The app no longer sets it; OMP itself skips the second prompt. Tests
  that run a real session now cover Manual, Auto-accept edits, and switching back from Full access.
- **Approval cards offer "for this session".** When OMP allows it, a write, edit or other gated
  tool can be approved once or for the rest of the session, alongside Deny. A card also closes
  when its turn is stopped, instead of lingering unanswerable.
- **Your own OMP tool policies are respected.** `tools.approval` entries in your OMP config
  (allow, prompt or deny per tool) used to be replaced inside the app; they now apply as written,
  as do `bash.patterns` rules and `tools.restrictedFolders`, which ask in every mode.
- **`git worktree add` works inside the app.** OMP 19 runs it through its own binary to clone the
  checkout; in the packaged app that binary is the engine, which would have started a second copy
  of itself and done nothing. The engine now hands every such call to OMP — including OMP's new
  per-user background daemon and its shell services.
- **Session titles keep working, and stay plain.** OMP moved automatic titling to a new option;
  without the change sessions would have stayed "Untitled". OMP 19 also decorates generated titles
  with an icon and a short code for its terminal; the app asks for plain titles.
- **The `ask` tool's new form questions are answered field by field**, with multiple-choice
  fields showing what is already ticked.
- **Tool cards match OMP 19.** OMP stopped shipping its tool-card renderer in the npm package, so
  the app now builds it from OMP's source at the pinned version. Reshaped tools such as `ask`
  render their new results.
- **Turns paused on background work are tracked.** OMP now reports a turn that is waiting on a
  background job or a subagent separately from one that has ended; the app handles both.
- **A session OMP moves to a new file keeps its place.** When OMP cannot keep writing a session
  file (another `omp` process holds it) it continues in a new one; the app now records the new
  path instead of holding on to the old one.
- **Reviewer settings from `WATCHDOG.yml`:** `includeReasoning: false` is honoured, and reviewers
  scoped to subagents only are no longer attached to the main session.
- **Built with Bun 1.4.5.** OMP 19 requires Bun 1.4.4 or newer.

## 0.8.0

- **Updated the embedded OMP from 18.1.11 to 18.4.2** — 33 upstream releases. New models arrive
  with it, including Claude Opus 5.5 (OMP's new Anthropic default), GPT-6 Sol, Luna and Astra
  fixes, Grok 4.7, DeepSeek V4.1, Qwen 3.8, Gemini 3.8 Flash and the StepFun and Muse Code
  providers. Effort ladders now reach `xhigh` and `max` where models support them, and the picker
  shows them without code changes. A live turn on Claude Opus 5.5 completed on this build.
- **Claude's client-version gate no longer needs an app update.** OMP now adopts the Claude Code
  version Anthropic asks for and retries, instead of failing until a new release ships.
- **Auto effort.** The effort picker offers `auto`: OMP picks an effort each turn from how
  open-ended the request is, and the composer shows what it chose (for example `auto · high`).
- **Slow mode.** A new toggle beside fast mode, shown only for models that have one: the cheaper
  `flex` tier on OpenAI and Google, or keeping a Claude subscription working at low priority after
  its limit, with OMP's live status (e.g. "low priority until 14:30 · 62% left"). OMP's own
  `/slow` saves this to your global OMP config for Claude; the app keeps it per session and never
  writes the config.
- **Extended context.** A per-session toggle for models whose window grows at premium pricing,
  such as GPT-5.6 and GPT-6 on Codex (272K → up to 1M). The picker shows each model's extended
  window; the composer shows the live one.
- **Served-by notice.** When a router or gateway answers with a different model than the one you
  picked, the transcript says so.
- **The model picker lists only chat models.** OMP's catalogue now includes embedding, speech,
  image, video and judge models; a session cannot converse with them, so they are no longer
  offered.
- **Usage includes spend with no transcript message.** OMP 18.3.5 turned on prompt-cache warming
  by default (it replays a request shortly before its cache expires, only when that is expected to
  save money), and auto effort runs a small classifier. Both are recorded by OMP as model-usage
  entries, which the usage views now count, labelled by purpose.
- **Fixed before it shipped: two silent breakages in the upgrade itself.** OMP 18.4 removed the
  settings call the worker used to enforce the session's approval mode, and the old code skipped
  silently — "always ask" would have stopped gating writes. OMP 18.3 also reshaped its credential
  store, which would have shown every provider as disconnected and refused every session. Both are
  now routed through small compatibility layers that fail loudly, with tests that run against the
  real OMP package so the next reshaping fails a test instead of a user.
- **"Always ask" now actually asks for file writes and edits.** Tools gated by OMP's own tier
  system (file writes, plain edits, eval, browser, MCP) were refused with "requires approval but
  no interactive UI available" instead of prompting — true in every earlier release. They now
  show the same approval card as shell commands: Allow runs the tool, Deny blocks it. Shell
  commands are still asked exactly once. OMP extensions also get their full runtime (messages,
  model and effort changes, compaction) and the `session_start` event, as in OMP's own headless
  modes; switching to a different session from an extension command is not offered.

## 0.7.1

- **Final answers lead; supporting activity stays compact.** Review status, time, and copy
  action share a quiet footer. Changed files and checks/activity are collapsed by default.
  Expanding activity shows the latest eight runs, with access to all runs and individual output,
  artifacts, and coverage details. Failed-run counts and incomplete coverage remain visible
  without repeated warning pills or a wall of command cards.
- **Evidence capture no longer rereads file contents.** Bounded metadata change tokens replace
  full-file hashing and are captured at tool boundaries, so fast sequential commands do not lose
  their baseline to a queued scan. Real overlap, unstable capture, and subsequent file changes
  still invalidate coverage. Metadata-preserving changes, ignored files, submodule contents,
  and external/browser state remain outside coverage; older fingerprints stay stale.
- **Successful SDK bash commands report their actual completion contract.** The pinned SDK's
  omitted zero exit is recognized only for completed synchronous results. Timeouts, background
  jobs, and errors cannot become passing checks, and exit zero does not imply that tests ran.
- **Edited-file labels use actual tool result paths.** Hashline edits, moves, and resolved writes
  no longer produce blank chips. Multi-file results that cannot fit a single-file detail remain
  generic, and old empty/control-character filenames are omitted from the changed-file row.

## 0.7.0

- **Final answers are explicit, durable publications.** The primary submits a complete
  user-facing answer; the harness waits for request-owned finite work and candidate-specific
  advisor review before publishing it. Queued prompts have distinct durable request identities,
  and reviewer revisions remain anchored to the original request. Missing submissions,
  unsuccessful catchup, unavailable reviewers, and exhausted revision limits remain visibly
  unfinished. Stop fences late callbacks. Published answers survive replay unchanged and cannot
  be replaced by later progress or a reply addressed to a reviewer.
- **New Git sessions default to isolated worktrees.** Each starts from committed `HEAD` on a
  unique branch, while the sidebar keeps the logical project grouping. Shared-folder mode is
  explicit. Uncommitted files, dependencies, and secrets are not copied; retained checkouts
  survive session closure. Resuming and forking preserve the actual checkout, and forks
  deliberately share files rather than claiming new isolation.
- **Shipping is file-scoped and integration is guarded.** Only selected files enter a commit;
  unrelated staged changes remain staged. Active and queued work block checkout mutations.
  Isolated changes can be integrated into a clean logical project after conflict preflight.
  Repositories with active commit hooks or required commit signing must commit in a terminal:
  the app refuses to bypass those policies. File selection does not isolate same-file hunks.
- **Results retain verification evidence.** Command/browser observations include output,
  artifacts, observed outcomes, and bounded revision coverage. Missing exit codes remain unknown,
  and overlapping capture or later edits mark evidence stale. Refresh checks coverage without
  rerunning checks; absent browser evidence never implies a verified browser result.
- **The inbox distinguishes attention, work, and published results.** Review retry is explicit,
  failures stay actionable, and remembered/interrupted sessions can be restored without
  automatically resending prompts.
- **Saved conversations are searchable by content.** The History inspector and command palette
  can search this project or all projects and open exact read-only source messages, including
  history outside the live render window. Project decisions can be explicitly saved with a
  source, edited, or deleted; they are never silently injected into model context. macOS path
  aliases resolve to the same project identity.
- **Reviewer usage retains configured identities across review rounds.** Internal round names
  do not leak into advisor usage rows, and separate cumulative streams preserve round costs.
- **The engine protocol is now version 2.** Older clients are rejected rather than silently
  accepting incompatible publication or unscoped shipping requests.

## 0.6.11

- **Reviewer notes left after a turn are now acted on immediately.** OMP
  routes a `concern` raised after the primary's final answer to a "preserve"
  channel: the note was shown, appended to context, and then sat unread until
  your next prompt — only a `blocker` started a revision on its own. The
  worker now watches for a note surfaced while the agent is idle and, once the
  post-turn review has drained, starts one continuation turn so the primary
  addresses it now. Bounded to one follow-up per user turn, skipped after a
  Stop, and the finished alert waits for the revision. Verified live: a
  post-turn concern produced a continuation with no further prompt, then the
  review window closed.
- **OpenAI usage no longer shows "$0.00".** The embedded OMP lists the
  ChatGPT-subscription SKU (`gpt-6-astra`) with all-zero rates — no public API
  price exists — so every response arrived costed at a literal 0, which the
  ledger stored and rendered as "$0.00" while tokens were counted correctly.
  A zero cost on a response that spent tokens is now treated as *not priced*:
  the provider row reads "not priced" with the reason on hover, the headline
  cost is flagged partial, and already-stored zero rows heal on the next index
  load. Genuinely priced models are unaffected; nothing is estimated from a
  price table of our own.
- **New sessions start in the folder you were just working in.** "+ New
  Session", ⌘N, the palette and the File menu all clear the visible session
  before the home screen mounts, so the folder field defaulted to the most
  recently *opened* project rather than the one on screen. The departing
  session's folder is now remembered across that transition and seeds both the
  home launcher and the full New Session sheet; the sheet also inherits the
  folder picked on the home screen instead of re-seeding from recents.

## 0.6.10

- **Updated the embedded OMP from 18.1.1 to 18.1.11** — every upstream patch
  release from 18.1.2 through 18.1.11. Typecheck, the full test suite, the
  packaged smoke test and the vendored tool-view bundle were re-verified
  against the new SDK. Upstream fixes arriving with it include prompt-cache
  reuse after Codex remote compaction, credit-exhaustion automatically
  switching to a sibling account, streaming tool-argument updates, and a
  `retry.waitForUsageReset` setting that sleeps until a provider's quota
  window resets instead of failing.
- **`anthropic/claude-fable-5-1` now runs.** The previous two releases listed
  and priced it and then failed at inference with `claude_code_version_too_old`,
  because the client version OMP advertised (`2.1.246`) was below Anthropic's
  `2.1.251` floor. `18.1.11` advertises `2.1.257`; a real one-prompt turn on
  Fable 5.1 through the engine completed normally. Measured on this build, not
  assumed. The `model-unavailable` classification stays in place for the day
  the floor moves again.

## 0.6.9

- **Updated the embedded OMP from 17.3.8 to 18.1.1** — sixteen upstream releases,
  across a major boundary. The whole integration surface was re-verified against
  the new SDK: session/advisor/subagent APIs, the nested transcript layout the
  usage ledger depends on (219 transcripts, 4,196 rows, all correctly
  attributed), model discovery, and the packaged smoke test. Upstream fixes
  arriving with it include sampling parameter errors on newer Anthropic models,
  advisor concerns being dropped when catching up across several turns, and
  assistant text truncated when a tool call starts mid-stream.
- **Honest note on the version-gated models:** this bump does *not* unlock them.
  `anthropic/claude-fable-5-1` is still listed, still priced, and still rejected
  — `17.3.8` advertised Claude Code `2.1.220`, `18.1.1` advertises `2.1.246`,
  and Anthropic wants `2.1.251` or newer. Measured on this build, not assumed.
  The app continues to name the real cause instead of relaying the provider's
  advice to update an unrelated product.
- **The third-party notice now tracks upstream copyright.** OMP 18.1.1 added a
  copyright holder (Stencil Labs, Inc.); MIT requires it in redistributions and
  the version checks could not see it. Added, and a test now reads the holders
  out of the installed licence so the next addition fails the build instead of
  shipping an incomplete notice.

## 0.6.8

- **Finished-turn alerts now wait for advisors.** The worker now publishes an
  authoritative post-turn review window instead of asking the UI to infer it
  from per-advisor states that can lag by five seconds. Inbox cards, the
  sidebar badge, transcript markers and completion notifications stay quiet
  until that window closes; advisor continuations no longer cause a second
  notification.
- **Usage now includes advisor and subagent transcripts.** OMP stores those
  one directory below the primary session files, outside its normal session
  listing, so reindexing missed most usage from providers assigned to review
  work — especially `openai-codex`. Reindex and turn settlement now read the
  nested transcripts per response, retire the overlapping cumulative advisor
  snapshots from the global ledger, label ChatGPT-backed OpenAI records
  correctly, and keep multi-account quota reports distinct.
- **Session setup and usage breakdowns are easier to scan.** Folder choices
  now separate the project name from its containing path, mark pinned folders
  and give remembered projects real spacing in both launch surfaces. The
  By-session table now gets the wider grid span its four columns require,
  with headers, stable numeric widths, ellipsis and responsive single-column
  fallback instead of crushed titles and glued-together numbers.
- **Newly released models now appear without reinstalling.** OMP discovers
  models from each provider's own endpoint, but the engine asked for the
  catalogue the instant it reported ready — snapshotting the bundled list
  mid-discovery and caching it for the life of the process, and the ten-minute
  catalogue reload never re-ran discovery either. A new GPT or Claude, or a
  change to the account-scoped Codex list, stayed invisible until a restart
  happened to win the race. The first catalogue read now waits for discovery
  (bounded, so one unreachable provider cannot empty the model picker), and the
  periodic reload asks for it again — subject to OMP's own two-hour discovery
  cache, so a model released while the app is open lands within that window
  rather than on the ten-minute tick.
- **A model your build cannot run now says so.** Because discovery lists models
  the pinned OMP may not support yet, picking one could fail with a raw HTTP
  400 carrying the provider's own advice to "run `claude update`" — a different
  product, and useless here. That rejection is now classified as
  model-unavailable and reads "This model needs a newer OMP than the one this
  build embeds", with the provider's original text kept under disclosure.
- **Corrected what the build says it embeds.** `THIRD_PARTY_NOTICES.md` — the
  redistribution notice shipped inside the `.app` — still named OMP `17.3.1`,
  and the compatibility and release docs still said `17.3.4`, while the build
  has embedded `17.3.8` since 0.6.6. All three now state the shipped version,
  and a test pins every reference to the engine package's declared dependency
  so they cannot drift apart again.

## 0.6.7

- **Closed sessions no longer resurface when their folder is gone.** 0.6.6's
  moved-folder recovery surfaced *every* session whose recorded folder no
  longer exists — including sessions closed long ago — so every dead project
  ever worked in reappeared in the sidebar as a "folder not found" group.
  The group now only shows sessions that were open when the folder vanished,
  which is the case that actually reads as data loss; closed sessions stay
  closed.
- **Missing-folder groups are dismissible and no longer wrap into a mess.**
  The header kept the label and Locate button crammed on one line, wrapping
  into three at sidebar widths, and offered no way to say "I know, go away".
  The label now stays on one line with the folder name ellipsizing, the
  actions moved to their own row, and a new Dismiss button hides the group
  without touching anything on disk — if the folder comes back (remounted
  drive, restored from trash), the sessions reappear under Closed sessions.

## 0.6.6

- **Sessions are refused when a provider's sign-in is dead.** An expired
  OAuth grant does not make requests fail: OMP falls back to the stale access
  token, and the provider can accept it while silently billing prepaid API
  credits instead of the subscription (this happened — 2.5 hours of Anthropic
  usage billed to org credits after a refresh token aged out). The engine now
  checks provider credentials before starting a session, sending a prompt,
  switching models, or enabling advisors, and refuses with a clear
  "reconnect" error instead. Providers connected via API key or env var are
  unaffected — explicit per-token billing stays allowed. A banner names the
  expired provider and links to Settings; re-login (in-app or `omp login`)
  is picked up immediately, no restart needed.
- **Sessions whose project folder moved are no longer hidden.** A moved or
  renamed project folder made its sessions vanish from the sidebar —
  indistinguishable from data loss. They now show under their old path,
  dimmed, with "folder not found" and a "Locate folder…" button: pick the
  folder's new location and the sessions re-home to it (session files,
  artifacts and recorded cwd all move via OMP's own relocation, so the CLI
  agrees), keeping their ordering, archive flags and remembered-open state.

## 0.6.5

- **Advisor revision cascades no longer stack duplicate answers.** OMP
  delivers mid-turn ("steered") blocker advisories straight into agent state
  with no message event — since 17.3.5 that is the normal path for revision
  cascades — so advisor notes vanished from the transcript and the fold that
  collapses superseded drafts had nothing to key on: every revision rendered
  as a full answer. The worker now sweeps agent state each event and surfaces
  unseen advisor cards itself (deduped against the event path, safe across
  compaction and resume), landing each note ahead of the revision it
  triggered. The advisor's critiques are visible again, and earlier drafts
  fold back into "Draft — superseded" rows.

## 0.6.4

- **Fixed a crash when dragging files over the window.** The windowing
  layer (tao) registers the window as a drag destination and unwraps the
  deprecated `NSFilenamesPboardType` pasteboard entry in `draggingEntered:`;
  modern Finder drags may not populate it, so a drag merely passing over the
  window aborted the whole app. The window is no longer a drag destination —
  the composer's drop target lives in the webview and is unaffected.
- **Live dev-server preview.** When the agent starts a dev server (Vite,
  Next, anything announcing a `localhost` URL with a port in tool output),
  a "Preview" chip appears over the transcript. It opens a side panel with
  the running site in an iframe, with reload, open-in-browser, and close
  controls; the pane remembers open/closed per session and follows the
  latest detected URL.

## 0.6.3

- **The transcript no longer loses your place while the agent streams.**
  Reading an earlier part of the conversation mid-run drifted on every new
  line the agent emitted: the 300-item render window slid a row off the top
  per append, and WKWebView has no native scroll anchoring to compensate, so
  the viewport walked away from what you were reading — turn condensation
  ("Worked for…" collapse) made it jump further. The transcript now anchors
  the first visible row across every re-render, and freezes the render
  window while you're scrolled up so nothing unmounts above the viewport
  mid-read. Pinned-at-bottom streaming behavior is unchanged.
- **Per-session scroll state.** The transcript is keyed by session, so
  switching conversations no longer inherits the previous session's scroll
  offset (which could land mid-history); each session opens at its latest
  message and remembers its own pin state.

## 0.6.2

- **No more "prevented from modifying apps" notifications.** OMP's browser
  daemon launched headless Chrome from the system `Google Chrome.app`;
  Chrome's startup housekeeping touches its own bundle, and macOS App
  Management attributed that to The Orchestrator and posted the notification
  on every prompt that started the daemon. OMP 17.3.5+ prefers an isolated
  Chrome for Testing binary (cached under `~/.omp/puppeteer`) on macOS, so
  the system Chrome bundle is never touched. Dependency bumped
  17.3.4 → 17.3.8 (patch-line fixes only).
- **Engine build pairs the native addon with the pinned OMP.** The build
  script located `pi-natives` with a version-unscoped glob over bun's store,
  so leftover store entries from a previous OMP pin could ship a mismatched
  addon beside the engine. Resolution is now scoped to `OMP_VERSION`, and the
  top-level link is trusted only when its manifest version matches the pin.

## 0.6.1

- **One answer per turn, even after an advisor review.** When an advisor's
  post-turn note made the model revise, the transcript showed both the
  original and the revised answer in full, with "Turn finished" stuck between
  them. Cause: advisors review after `turn_end`, so the turn had already been
  closed before the revision ran as a new turn. The engine now announces the
  continuation's end (`session.finished` with `continuation: true`) and the
  UI moves the turn-end marker after the revision, so the first answer folds
  into the existing collapsed "Draft — superseded after advisor review" row.
  The system prompt also stops the revision from opening as a reply to the
  reviewer ("you're right…").

## 0.6.0

The self-audit release: a multi-agent audit of the whole codebase (2026-08-20)
produced a fix list, and this release lands it.

### Safety and data integrity

- **Test hooks can no longer reach the packaged app.** The Tauri shell scrubs
  `ORCHESTRATOR_TEST_MODE` and `ORCHESTRATOR_TEST_PROVIDERS` from the engine's
  environment at spawn, so a persistent `launchctl setenv` (the SECURITY.md
  prompt-injection threat) cannot disable approvals or register an
  exfiltrating provider. Direct spawns (tests, packaged smoke) keep working,
  and active test mode now surfaces in engine diagnostics instead of `[]`.
- **Quit is graceful for real.** The `engine.shutdown` ack now resolves only
  after every worker is disposed and the usage index is flushed; the shell
  escalates stdin-close → SIGTERM → SIGKILL over ~12s instead of SIGKILL at
  1.5s. No more usage records lost on every quit, no more orphaned workers
  wedged on a hung MCP server (the stdin-EOF path got the same 3s escape
  hatch as SIGTERM).
- **Single-writer guard actually holds.** Closing workers stay registered
  until their process exits (close-then-reopen no longer puts two writers on
  one session file), and session-file identity is realpath-and-case-folded
  for APFS.
- **Single instance.** `tauri-plugin-single-instance` focuses the existing
  window; the usage index also merges the on-disk file before every flush, so
  a dev build running beside the packaged app can no longer erase the other's
  records.
- **"Auto edits" narrowed.** In write mode only content edits (`edit`/`write`)
  auto-allow; delete and move now prompt like `bash rm` always did. And in
  every mode — including Full access — a mutating tool whose target resolves
  outside the project folder always asks, with the escaping path shown in the
  approval card (`~/.ssh` is not what "yolo" means).
- **Prefs are durable.** Presets, aliases, ordering and archive flags mirror
  to a validated file under Application Support (`prefs.json`); a WKWebView
  storage wipe restores from it, and a corrupted field falls back per-field
  instead of white-screening the app.
- **Redaction covers the tokens our own connect flows produce**: xai-, gsk_,
  GitHub app/installation/refresh tokens, Google OAuth, any-scheme database
  URLs, mid-name env secrets, and the pasted-key `answer` field. The sk-ant-
  rule is no longer shadowed by the generic sk- rule.

### Correctness

- Model fallbacks are visible: `retry_fallback_applied`/`model_changed` map to
  an automatic model change (header chip + warning) instead of being dropped;
  mid-stream provider errors and `todo_auto_clear` surface too, and unmapped
  upstream event kinds log once instead of vanishing.
- Resume restores structured tool cards (diffs, exit codes, match counts) and
  subagent cards from the persisted file instead of generic "other" rows.
- Sequence-gap recovery refetches every live session (the counter is
  engine-global and cannot attribute the loss), engine death fails in-flight
  requests immediately instead of after 120s, failed sends roll their bubble
  back and return the text to the composer, and an interrupt settles running
  tool/subagent cards instead of leaving them spinning forever.
- Usage: subagent responses are no longer double-counted (or mis-attributed)
  by a reindex, fork history without responseIds dedups on a timestamp
  fingerprint, re-observed advisor snapshots keep their original date instead
  of refiling under "today", and day buckets use the local calendar.
- Worker requests run concurrently (Stop and approvals no longer queue behind
  a stalled MCP reconnect), crashes settle the session loudly instead of
  spinning forever, optional upstream calls (compact/setModel/abort/rewind)
  probe capabilities at boot and fail honestly instead of reporting success
  for methods that don't exist, and `project.diff` is path-contained like
  every other read.
- PATH is built terminal-order (shims and Homebrew ahead of system dirs), and
  a non-UTF-8 line can no longer silently kill the engine frame pump.

### Structural

- **Turn identity in the protocol.** The worker stamps a stable `turnId` on
  every event; the transcript keys its work groups by it, so expanded cards
  stop snapping shut when the render window slides — retiring the bug class
  behind six releases of condensing rewrites.

### Features

- **Per-session composer drafts.** Switching sessions parks your half-typed
  prompt (attachments included) and restores it when you come back, instead
  of destroying it — the app's most frequent action no longer costs work.
  Drafts live in memory: they survive switches, not relaunches, and a draft
  typed for one repo can still never be sent to another.
- **Idle hibernation.** A session idle for 30 minutes parks its worker
  (~350MB reclaimed), keeps its transcript, and wakes transparently on the
  next message. `ORCHESTRATOR_IDLE_HIBERNATE_MS=0` disables.
- **Find in transcript (⌘F)** across the full history, revealing hits beyond
  the render window — the same reveal now powers the pending bar's "Show in
  transcript", which used to silently no-op.
- **Live model/effort switching** from the composer chip, ⌘⇧M, or the
  palette; ⌘⇧A configures advisors live. Both former menu dead ends now work.
- **Syntax highlighting everywhere** (tool cards and markdown code blocks),
  plus copy buttons on code blocks and a "Copy answer" affordance on
  assistant messages.
- Progressive markdown while streaming: settled paragraphs render styled;
  only the in-flight tail is plain text. No more raw `##` and pipe tables
  mid-turn, no more full-height snap at the end.
- Notifications rebuilt: exactly one kind — "agent finished" — and it now
  fires when the window is unfocused (the ⌘-Tab-away flow was inverted
  before), with a single on/off switch in Settings.
- Archiving is reachable (session menu + hover button on closed rows), the
  closed list has a real "Show more" instead of a silent 20-row cap, and
  project groups finally show their collapse chevron.
- Window position/size persist across launches; the quit dialog can no longer
  render into a hidden window; "Restart Engine" asks before killing every
  session; Enter during IME composition no longer fires prompts.
- Usage Center: actor/provider/project filters (engine-side all along, never
  sent), session titles in "By session" instead of id prefixes, and
  per-session usage reconciles automatically when a turn finishes.
- Composer: ↑ recalls sent prompts; ⌥⌘↑/↓ cycles sessions; panel resizes are
  debounced and clamped so the transcript can't be dragged to 0px; the
  titlebar sheds chips before it sheds the session title.
- Superseded drafts collapse: an answer that an advisor reviewed and a later
  answer replaced folds to one line instead of stacking two near-identical
  reports (plus calmer inline-code styling and answer-style prompt guidance,
  from the readability pass).

### Removed

- `keepRunningOnClose` (a checkbox no code ever read — closing the window has
  always kept sessions running; ⌘Q quits), the empty `packages/ui` and
  `packages/shared`, `loadWatchdogConfig`, `assertNeverEvent`,
  `closedSummaries()` (and `#closed` is now bounded), the duplicate
  `.session-row` block, and the vacuous fork double-count check in
  live-validation (replaced with one that can actually fail).

- Auto session titling is suppressed under ORCHESTRATOR_TEST_MODE: the online
  title model resolves to a real provider, and its in-flight request racing
  shutdown flaked the packaged smoke test's exit check (23/24 on one 0.5.12
  DMG run, clean on rerun).

## 0.5.12

- **Sessions name themselves.** A new session launched without an explicit
  title now gets one generated from its first prompt (the way Codex and
  Claude apps do), replacing "New session" in the sidebar a moment after the
  first message. Naming runs through OMP's own title pipeline — greetings and
  low-signal prompts stay unnamed until a real prompt arrives, an explicit
  title typed in the New Session sheet is always respected, and renaming at
  any time still works (renames now also propagate to the supervisor's
  session list instead of going stale).
- **1-hour prompt-cache retention.** The engine now asks OMP for long cache
  retention (`PI_CACHE_RETENTION=long` unless the user already set it), so
  Anthropic requests use the 1-hour cache TTL instead of the default 5
  minutes — interactive sessions with pauses between messages stop re-reading
  the whole conversation at full price after a short idle. OMP gates it per
  provider/model; providers without long retention are unaffected.
- **Turn timestamps.** Each "✓ Turn finished" marker now says how long ago
  the turn landed ("· 12 min ago", hover for the absolute time), ticking
  every minute — handy for judging whether the prompt cache is still warm.
  Live turns only; replayed history has no markers to mis-stamp.
- **Session usage columns line up.** The inspector's usage sections (Session
  usage, Breakdown, By model) are separate tables that each auto-sized their
  own columns; shared fixed widths now keep tokens-over-tokens and
  cost-over-cost aligned across sections.
- **Usage page provider rows line up.** The hero's per-provider list reused
  the Settings panel's `.provider-row` class, whose flex-row rule crushed the
  name/bar/hint stack onto one line with costs at ragged positions. Scoped
  override restores the intended block layout with costs on a common right
  edge.
- **By project caps at 20.** The usage page's "By project" list now shows the
  top 20 with a "Top 20 of N projects shown" note, matching "By session"
  instead of growing unboundedly next to it.

## 0.5.11

- **Mid-turn messages say whether the agent has seen them.** A prompt sent
  while a turn is running (steer or ⌘Enter follow-up) now shows a small
  "Unread" label right under the bubble, flipping to "✓ Read" the moment OMP
  actually injects the message into the conversation — the signal is the
  worker's echo of the message, not a timer, so the label is truthful.
  Ordinary turn-starting messages and replayed history are unaffected.

## 0.5.10

- **Dropping a file can no longer take over the app.** Tauri's native
  drag-drop interception is off (so composers get real HTML5 drop events),
  which left WKWebView's default in charge everywhere else: dropping e.g. a
  JPEG anywhere outside a composer navigated the entire window to the image,
  with no way back short of quitting. A window-level guard now neutralises
  the default; component drop targets still receive their files.
- **The home screen takes attachments.** The launch composer now has the same
  attach button, drag-and-drop, and paste-an-image support as the in-session
  composer, and dropped files ride along with the first message. Attachments
  alone are a valid first message.
- The in-session preset picker's tooltip no longer claims advisors don't
  change on preset switch (they do, since 0.5.9).

## 0.5.9

- **Resumed sessions keep their advisors.** Resuming a session relaunched it
  with a hardcoded empty advisor list — only the remembered preset's model and
  fast mode were re-applied — so every resume silently ran with zero
  reviewers. The remembered preset's advisors now ride along in the boot
  config, so reviewers come back with the session.
- **Switching presets mid-session applies its advisors.** The composer's
  preset picker only changed the model and fast mode; the preset's reviewer
  roster is now pushed to the running worker too (session.advisors.set), so
  reviewers start/stop to match the chosen preset — an advisor-less preset
  stops them.
- **Preset advisors survive the New Session sheet.** WATCHDOG discovery
  resolves asynchronously and could overwrite advisors the user had just
  applied from a preset (or edited by hand) with the project's list — usually
  empty. A session-level advisor choice now wins over late discovery results.
- **New sessions appear at the top of their project.** A brand-new session
  persists its OMP path before the create response returns, so the sidebar
  mistook it for a resume and appended it to the bottom of the project group.
  New (and forked) sessions now claim the top slot; resumed sessions keep
  their place as before.
- **Engine respawn loop fixed.** OMP's daemon broker (and its other hidden
  worker re-entries: LSP mux, tiny title model, …) re-execs
  `process.execPath` — which in a packaged build is the orchestrator engine
  binary. The engine didn't recognize those selectors, booted a supervisor in
  the broker's place, died on its closed stdin, and OMP respawned it every
  ~10 seconds per live session, forever ("stdin closed; shutting down" flood
  in engine.log). `__omp_worker_*` argv now routes to OMP's own CLI dispatch.
  The same fix covers `browser-relay`, the one plain CLI command OMP
  daemonizes under that broker — this is what "shared browser daemon and
  browser-relay broker are unavailable" errors from browser-using tasks were
  about. (Authenticated captures additionally need OMP's browser extension
  connected to the relay.)

## 0.5.8

- **Disconnect from the GUI.** Connected providers now have a Disconnect
  button that removes the stored credential through OMP's own
  `AuthStorage.logout` — with a confirmation first, because the credential
  store is shared with the `omp` CLI and signing out here signs the CLI out
  too. Credentials supplied by environment variables are not stored, so
  disconnecting reports them as still configured instead of pretending they
  are gone. docs/SECURITY.md updated to describe the current credential
  posture (prompt bridging, GUI disconnect) instead of the pre-0.5.6 one.

## 0.5.7

- **Subscriptions lead the Providers panel.** The Orchestrator runs on plans
  you already pay for, so real OAuth sign-ins (Claude Pro/Max, ChatGPT/Codex,
  GitHub Copilot, Gemini, Cursor…) now sit in their own "Subscriptions"
  section up top with a primary Sign in button — "no API billing" says why.
  Key-based providers are grouped separately under "API-key providers" and
  labelled by what actually happens: "Get API key…" for flows that open the
  provider's key console and ask for a pasted key (which previously read as
  a confusing surprise), "Add API key…" for direct storage. Classification
  comes from OMP's own registry (login + refreshToken ⇒ subscription).
- **The paste-code fallback explains itself.** During a subscription sign-in
  the input that appears alongside the browser hand-off now says it's only a
  fallback for when the browser can't hand the code back — not a request for
  an API key.

## 0.5.6

- **API-key providers can finally be connected from the GUI.** Most of the
  catalogue (and the entire top of the alphabetical list — aiand, aimlapi,
  alibaba-\*) authenticates with an API key, not OAuth, and every Connect
  click on those failed with a misleading "manual code entry" error. The
  engine now bridges OMP's login questions to the app: when a flow asks for
  an API key, a paste-code fallback, or GitHub Copilot's enterprise domain,
  an input appears right in the Providers panel and the answer flows back
  into OMP's own login (validation included). Providers with no login flow
  at all get an "Add API key…" button that stores the key through OMP's
  credential store.
- **Honest Connect buttons.** Providers are labelled by how they actually
  connect — sign-in flow vs. pasted API key — and sign-in-capable providers
  sort first in the "Not connected" list.

## 0.5.5

- **Connecting a provider works again for first-time users.** OMP 17.3.4
  changed its OAuth hand-off in two ways the GUI mishandled: the sign-in event
  now leads with a localhost "launch" URL, which the https-only browser gate
  silently refused to open, and the major providers (Anthropic, OpenAI Codex,
  Google) gained a paste-the-code fallback prompt, which the engine answered by
  throwing — so every Connect click errored with "manual code entry is not
  supported" while no browser ever appeared. The engine now opens the real
  https authorize URL, answers optional prompts with their default (GitHub
  Copilot's enterprise-domain question), parks the paste-code fallback so the
  browser callback completes the flow, and fails fast with an actionable
  message only when a flow truly has no local callback.
- **Fixed runaway memory during first-run setup.** OMP retries a rejected
  manual-code prompt in an unthrottled loop; the engine's throwing prompt
  handler sent that loop spinning, flooding the event pipe with identical
  frames until the process ballooned (reported at 90 GB). The prompt handler
  no longer rejects, and the login path now collapses identical consecutive
  lifecycle frames as defense in depth.
- **Sign-in guidance is now visible where you clicked.** Device-code
  instructions ("Enter code: XXXX-XXXX") and browser hand-off notices appear
  in the Providers panel — including inside first-run setup, where the global
  error banner used to hide behind the modal. Refusing to open a non-https
  sign-in URL is now said out loud instead of failing silently.

## 0.5.4

- **"Advisors reviewing" can no longer get stuck.** OMP reports a healthy
  advisor's runtime as "running" forever — it never meant "reviewing right
  now". The engine now opens a review window when a turn actually ends and
  closes it via OMP's real drain signal (`waitForAdvisorCatchup`, the same
  10-minute mechanism OMP's own print mode uses), so "Advisors reviewing…"
  resolves to "✓ Turn finished" the moment reviews drain — including after
  advisor-triggered continuation turns.
- **Multi-answer turns keep every real answer.** An advisor-driven turn can
  produce several substantive reports separated by review notes; previously
  only the literal last message survived condensing, which could leave a
  trailing bookkeeping remark as "the" answer while the real reports folded
  into the "Worked" line. Substantive answers (multi-paragraph or long) now
  stay visible — matching OMP's own never-hide-assistant-text semantics —
  while one-line narration still condenses.
- Fixed a React hook-order violation in the tool card that could crash the
  transcript when a non-native tool's render path changed mid-lifecycle.

## 0.5.3

- **"Turn finished" waits for the advisors.** The end-of-turn marker stays a
  pulsing "Advisors reviewing…" line until the last reviewer settles, then
  becomes "✓ Turn finished in X" — no more "finished" next to "still
  reviewing". The sidebar, command palette, and inbox agree: a session under
  review shows working dots and "Advisors reviewing", and only files as
  Finished when review is done.
- **Watch the agent work, Fable-style.** Nothing condenses mid-turn anymore:
  the live timeline streams expanded — narration between compact activity
  rows ("Ran 6 commands, read 2 files, edited store.ts +12 -1", expandable
  to the full cards), thinking previews that show each thought's first line
  instead of identical "Thought process" rows, and collapsible advisor notes
  (blockers open by default). When the turn actually finishes, it all folds
  into one Codex-style "Worked for X" line — real wall time, expandable —
  followed by the answer and a clickable edited-files row with diffstats.
- **The real final answer stays visible.** Advisor-triggered follow-up work
  no longer swallows the answer that preceded it: turn boundaries are now
  structural, so each finished run keeps its own answer out in the open
  instead of folding a 55-minute report into the thinking dump of the next
  segment.

## 0.5.2

- **Every tool renders properly.** OMP's own `<omp-tool-view>` component now
  draws the ~35 tools that used to show as plain text — todo, task, hub,
  lsp, eval, browser, github, memory, fetch, web_search, and a real card
  for MCP/unknown tools. Bundled with the app and auto-synced to the OMP
  release; bash/edit/write/read/search keep their native cards.
- **Permission mode at launch.** The Manual / Auto edits / Full access
  switch is on the new-session composer too — sessions are born with the
  chosen mode enforced from the first tool call.
- **Ship is branch-safe** — a clean-but-ahead default branch no longer gets
  pushed to directly; shippable work always moves to a new branch first.
- **Updater edge cases** — "no update available" is authoritative (never
  reinstalls a stale pending release), the restart prompt counts running
  sessions at prompt time, and signature-verification failures surface even
  during silent background checks.
- Phantom duplicate tool cards from replay races are gone; the About/
  diagnostics OMP version is real instead of "unknown"; provider credential
  origins are readable; the watchdog config editor reads the actual
  WATCHDOG.yml.

## 0.5.1

- **OMP 17.3.4** ships inside this update: monorepo edit-rejection fix,
  subagent completion stall fix, MCP Streamable-HTTP — and mupdf is gone,
  closing the AGPL exposure.
- **Permission modes.** Every session's composer has a Manual / Auto edits /
  Full access switch, enforced worker-side through OMP's tool-tier gate — so
  Manual now genuinely gates write/eval/browser/computer, not just bash.
  Modes persist per session, changes are recorded in the transcript, and
  Full access asks for confirmation.
- **Security hardening.** Provider sign-in works again (opener permissions
  were missing); all file reads from the UI are confined to open projects'
  symlink-resolved roots; the engine rejects unknown request frames;
  SECURITY.md now tells the truth.
- **Redaction overhaul** — fails closed on depth, redacts events and
  lifecycle frames, catches env-style tokens/URL basic-auth/Stripe/npm/
  OAuth-JSON/PGP, and can no longer be stalled by giant unclosed PEM blocks
  (or flip boolean flags to truthy strings).
- **Turn integrity.** Steering or queueing mid-turn no longer fires a false
  "✓ Done"; double-applied events can't duplicate messages or markers.
- Composer clears when switching sessions; auto-compaction and provider
  retries announce themselves; workers tear down MCP/LSP children on
  shutdown (with SIGKILL escalation); usage history survives transient I/O
  failures; agents stop emitting LaTeX (and the common forms render anyway).
- Requires macOS 14.5+ (the native addon always did; the installer now says
  so). CI: clippy is blocking and releases gate on both typechecks.

## 0.5.0

- **Advisor failures explain themselves and heal.** The real cause (model,
  error text) now reaches the transcript — the app was silently dropping
  OMP's notice events — and a stopped advisor is rebuilt on your next
  message instead of staying dead for the session.
- **Turns condense completely.** Advisor notes stay visible while the agent
  acts on them, then fold into the "Worked for …" line with everything else
  (the line counts them). One line per turn, answer right below, duration in
  a full-width "✓ Done in …" divider.
- **Final answers address you.** Sessions carry a standing instruction:
  weigh advisories, but the last message each turn must be a standalone
  answer to the user — never a reply to the reviewer.
- **Status dots mean something.** Working is an accent-green wave, finished
  is solid blue; the gray-forever look is gone.
- **Quiet scrollbars.** Invisible at rest, faint while hovered — never the
  native bright thumb.
- **Tables stop crushing.** Markdown table columns keep words whole; wide
  tables scroll instead of squeezing to single characters.
- Usage Breakdown numbers right-align; the breadcrumb title survives a
  cramped bar (the live status truncates or hides first).

## 0.4.5

- **Traffic lights sit inside the bar.** The macOS window controls are
  padded down and in, left-aligned with the search box and centred on the
  logo row — like every other Mac app.
- **Panel toggles are real icons.** The sidebar/inspector toggles swap text
  glyphs for stroke icons, so they sit level with the wordmark.
- **Links are blue again** — a dedicated link colour, separate from the
  forest-green accent chrome.
- The redundant folder button left the file preview header; "Open in
  folder" lives in the Open dropdown.

## 0.4.4

- **Agents see your real PATH.** Finder-launched apps get macOS's minimal
  PATH, so agent tools couldn't find Homebrew or user CLIs (chromium, node,
  gh — the reason "Commit, Push & PR" could silently skip the PR). The
  launcher now appends the standard install locations that exist on disk.
- **Workers can no longer escape the project folder.** Worker processes run
  with the project as their working directory, and resuming a session whose
  recorded cwd went stale falls back to the project — not "/".
- **Mislinked file citations resolve themselves.** A cited bare filename
  that isn't at the project root is located by name inside the project and
  the preview opens at the real path, instead of "File not found on disk."
- **Top bar, three ways.** The bar now mirrors the app's three columns: the
  stretches above the sidebar and inspector share their darker ground with
  aligned seams; the breadcrumb stays left in the middle section and the
  chips right-align with it. When cramped it sheds the effort level, the
  word "Context", and the usage chip. "The" is the bold half of the logo now.
- **The plan docks on the composer** — the todo strip sits on top of the
  message bar at half its width, fused to the card's top edge.

## 0.4.3

- **T3-style top bar.** Taller and borderless, blending into the page: the
  logo reads "The **Orchestrator**", followed by a folder › session
  breadcrumb with live activity. The OMP version moved to Settings; the
  review inbox moved to its own tab at the bottom of the sidebar (with its
  badge). Preset, advisors, context, and usage stay on the right.
- **PDFs preview inline** in the file pane, rendered by the webview itself.
- **Sidebar polish.** Search sits above "+ New Session", and the button is
  now input-shaped with a green outline instead of a solid fill. Hiding the
  sidebar (⌘1) no longer collapses the layout.
- Interrupted sessions offer their Resume button in a banner above the
  transcript.

## 0.4.2

- **File links preview in the app.** Clicking a hyperlinked file (inline code
  refs, markdown links, or tool-card paths) opens it in a new "File" tab in
  the right sidebar — line numbers, the cited line highlighted and scrolled
  into view. Top-right buttons open the file in VS Code, reveal it in Finder,
  or hand it to the default app. Files outside the project still open
  externally.
- **Preset pickers tell the whole truth.** "OMP default" is gone from the
  home-screen picker; it lists your presets plus "＋ New preset…", which opens
  the full editor (model, effort, fast mode, advisors) and makes the new
  preset the default. A caption under the composer says which advisors the
  session will start with. The in-session picker shows each preset's model
  and clarifies that advisors don't change mid-session.
- **Deeper accent.** The periwinkle accent is now a deep indigo in both
  themes.
- **Links look like links** — file references are accent-coloured before you
  hover, not after.
- **The right sidebar starts closed.** Open it with ⌘2, the Usage chip, or by
  clicking any file link.

## 0.4.1

- **Presets run the composer.** The composer chip now shows the PRESET the
  session runs with (your default preset for new sessions); picking one
  applies its model, effort, and fast mode live, and "＋ New preset…" saves
  the current setup under a name. Set the default preset in Settings →
  Presets ("Make default") or on the home screen.
- **Settings and Usage moved to the bottom of the sidebar**, T3-style; the
  titlebar gear is gone.
- **Projects look like folders.** Folder icons instead of dropdown chevrons,
  real folder names instead of ALL CAPS, and right-click → "Rename project"
  for a display name of your choosing.
- **No more bold.** Every font weight stepped down — titles and names sit a
  notch above body text instead of shouting.
- **"+ New Session" opens the home screen** (the same launch view you get on
  startup); the full advisor sheet is still one click away from there.
- **Closed sessions stay closed.** The bottom section is now "Closed
  sessions"; single clicks do nothing, double-click arms a row and shows a
  Reopen button. No more accidentally spinning up a worker while browsing
  history.
- **Session usage panel survives restarts** — it now pulls the persisted
  breakdown from the usage index instead of sitting empty until the next
  turn.
- Fast mode wears a proper icon instead of an emoji, everywhere.

## 0.4.0

- **T3-style composer.** A floating rounded card with the session's
  pre-flight contract along the bottom: attach, model picker and effort
  picker (switchable mid-session), fast-mode toggle, and a circular send
  that becomes stop while the agent runs.
- **Session dots that mean something.** Yellow blinking dot = the session
  needs your input (stops blinking once you're looking at it), a quiet
  three-dot wave = working, solid blue = finished since you last looked
  (clears on click), red = failed.
- **Commit, Push & PR in one click** from the Changes panel: branches off the
  default branch when needed, commits everything, pushes, and opens a PR via
  gh — one confirm, then a link to the PR. Degrades gracefully without gh.
- **Review inbox.** A titlebar inbox (with badge) flattens everything waiting
  on you across sessions: approvals answerable right there, finished sessions
  to open or mark reviewed, and failures.
- **Rewind.** Hover a message of yours and click ↺ to rewind the conversation
  to before it (OMP tree navigation, same session file). The message text
  returns to the composer for editing. Conversation-only — files on disk are
  not changed, and rewind is offered only while the session is at rest.
- **Live plan strip.** When the agent keeps a todo list, a pinned strip shows
  "3/7" and the task in flight, expandable to the full phased checklist; the
  sidebar row shows the fraction too. Restored on resume.
- **Updates land on the latest version.** Installing an update now re-checks
  the feed at click time, so stacked releases never require two manual
  updates.

- **Near-black theme.** The session view and sidebars dropped to T3-style
  near-black; cards and bubbles pop harder against both.
- **Drag reorder actually works now.** Tauri's native drag-drop layer was
  swallowing HTML5 drag events in the webview (`dragDropEnabled`), so project
  and session dragging never fired. Disabled it; dragging works.
- **A real home screen.** With no session selected: "What should we build in
  <project>?" over a big composer. Your default preset and last-worked folder
  are pre-selected and changeable inline; Enter creates the session and sends
  the first message. The preset choice persists as your default.
- **Usage, rebuilt T3-style.** Big raw-token-cost headline ("* if billed at
  full API rate"), per-provider share bars, a daily cost/tokens area chart,
  a stat row (processed / cached / uncached / output / estimated cache
  savings), and a Model/Day breakdown table. Session, project, advisor, and
  quota sections remain below.
- **Attach images and files.** + button, paste a screenshot, or drop files
  onto the composer. Images go to the model as real image input (resized and
  capped via OMP's own loader); other files are passed by path for the agent
  to read. Attachment chips render on your message.
- **Clickable files and links.** File paths in responses (inline code,
  markdown links) and in tool cards open the file with one click, routed
  through the engine; bare URLs in prose open in your browser.

## 0.3.10

- **Roomier prose.** Paragraphs, lists, and headings in responses get real
  breathing room, and transcript items sit a little further apart.
- **Deeper backgrounds.** The session view is slightly darker and the
  sidebar/inspector darker still, so the surface hierarchy reads better
  (both themes).

## 0.3.9

- **Live work is one tidy line, not a wall of cards.** While the agent works,
  thinking and tool calls gather behind a single status line ("Thinking…",
  "Running grep") with a small preview of the latest reasoning underneath.
  Click to expand the full step list; each step still opens for its command
  and output. When the answer lands it settles into the usual "Worked for …"
  line.
- **Drag sessions to reorder them** within a project group — resume rows too —
  with a drop line showing where the row will land. The order is remembered
  across relaunches.
- **New sessions start at the top** of their project group.

## 0.3.8

- **Fast-mode toggle lives beside Send.** The ⚡ button sits in the composer
  now; hovering explains that it speeds up responses but uses your provider
  usage significantly faster.
- **One click opens a paused session.** Click anywhere on a previous-session
  row to open it — no separate Resume button to find.
- Titlebar icons enlarged again.

## 0.3.7

- **You can tell when it's done.** Every completed turn ends with a "✓ Done"
  marker in the transcript — or "✓ Turn finished — advisors are still
  reviewing and may add notes" when a reviewer hasn't weighed in yet. The
  session header likewise shows "Advisors reviewing…" instead of a premature
  "Finished".
- **Turn condensing, all the way.** A finished turn is now ONE expandable
  "Worked" line: intermediate narration, thinking, and tool batches all fold
  in; only the final answer stays out. If the agent resumes after an advisor
  blocker, the new work streams below — and folds too once the next answer
  lands.
- **Usage numbers unglued.** Token and cost columns had zero spacing between
  them ("190.5M$168.85"); columns now keep a readable gap.
- **Collapsed projects keep your active session visible**, so folding the
  project you're working in never hides where you are.

## 0.3.6

- **Fast mode** (OpenAI / Anthropic priority tier), wired through OMP's own
  service-tier support: a ⚡ Fast chip in the session header toggles it live,
  New Session has a fast-mode checkbox, and presets can launch with it on.
  Models with no priority tier say so instead of pretending.
- **Drag projects to reorder them.** Grab a project header in the sidebar and
  drop it where you want; the order persists. Projects you never drag keep
  pinned-first alphabetical order.

## 0.3.5

- **Bigger type across the app** — every text size up 2px for readability.
- **Context shows immediately on resume.** A resumed session reports its
  context-window consumption with the replayed transcript, so the titlebar
  chip and Usage meter are accurate before you type anything — no more
  discovering a near-full context after sending a message.

## 0.3.4

- **Fix messages appearing twice.** The app showed your message optimistically
  AND rendered the worker's echo of it as a second bubble. The echo now
  reconciles into the original bubble.
- **Open sessions survive relaunch in place.** Sessions you did not explicitly
  close stay under their project group after a restart, with one-click resume.
  Only "Close session" (or "Stop and close") moves one to Previous sessions.
- **Whole turns condense like Codex.** Once the answer arrives, everything
  that produced it — thinking, tool calls, subagents — collapses into a single
  expandable "Worked for Ns · N steps" line before the answer. Work in
  progress, advisor notes, and pending approvals stay visible.

## 0.3.3

- Update checks no longer leave a 4-hour blind spot: the app rechecks a few
  minutes after launch, hourly, and when the window regains focus, so a new
  release is offered within minutes of publishing.

## 0.3.2

- **Approvals can't hide any more.** A pending approval pins a bar above the
  composer — tool, exact command, and the Allow/Reject buttons right there —
  until you answer. Extension prompts pin too, with a jump to their card.
  "Needs review" is now impossible to miss.
- **Tool calls are one line each.** Every command/edit/read collapses to a
  single header line (name + argument + status); click to expand output or
  diff. Failures auto-expand.
- **Provider limits actually show numbers.** The engine read usage quantities
  from the wrong level of OMP's usage reports, so every window rendered "—".
  It now mirrors OMP's own fraction resolution (explicit fraction, used/limit,
  percent, inverted remaining) and reports reset times. Limits also refresh
  after every finished turn and every 10 minutes, instead of only at launch.

## 0.3.1

Feedback round from real use.

- **Thinking collapses when the answer arrives.** Reasoning streams live while
  the model works (clipped to the latest lines), then tucks behind a "Thought
  process" dropdown so the transcript shows answers, not scratch work.
- **Transcript measure.** Messages now sit in a centred column with proper
  side padding instead of running wall to wall.
- **Sidebar project groups collapse.** Click a project header to fold its
  sessions away (state persists); "Previous sessions" folds too.
- **Effort pickers collapse after choosing**, like the model picker — and
  advisors now have effort selection everywhere (presets included), with the
  current choice always visible.
- **Preset chips read as actions** (“Name” Preset) and deleting a preset asks
  for confirmation first.
- **Provider search** in first-run setup and Settings → Providers.
- Bigger titlebar buttons.

## 0.3.0

Quality-of-life release: first-run setup, real dialogs, and self-updating.

### Setup and presets

- **First-run setup flow.** New installs get a short wizard: connect your
  providers, create a default preset (primary model + two advisors), and
  optionally a second preset. Skippable; everything it writes is local.
- **Settings → Presets.** Create, edit, rename, and delete session presets
  after setup. Presets remain one-click templates in New Session.

### Fixes

- **Dialogs are centred.** New Session (and every other dialog) opened in the
  top-left corner because the backdrop CSS class was never defined. Fixed.
- **"Add advisor", "Save as preset", and "Rename session" work.** They relied
  on `window.prompt()`, which macOS WKWebView silently ignores. All three now
  use real inputs.
- **The window can be dragged by its titlebar.** The titlebar used Electron's
  `-webkit-app-region`; Tauri needs `data-tauri-drag-region`. Double-click to
  zoom works too.
- **The model picker collapses once you pick.** It shows a compact summary row
  and expands on click, instead of a permanently open list.

### Convenience

- Sidebar and inspector are resizable by dragging their edges (widths persist).
- "+ New Session" button at the top of the sidebar; titlebar buttons for
  sidebar, inspector, and settings.
- Settings opens as an overlay instead of replacing the main view.
- Escape consistently dismisses the topmost surface; Escape in the composer
  stops a running turn; the composer refocuses when switching sessions.

### Updates

- **In-app auto-update.** The app checks the GitHub Releases feed at startup
  and every 4 hours; when a new version is published, an Update chip appears
  in the titlebar — one click downloads, verifies the minisign signature,
  installs, and offers a restart. Manual check in Settings → About. No
  telemetry: the check fetches a static JSON file.

## 0.2.0

The daily-driver release: everything between "OMP can run in a desktop app"
and "you don't need the terminal any more".

### Interactive OMP

- **Approvals.** Gated tools (bash, edit, delete, move) now stop and ask.
  Approval cards render inline with the exact command, Allow once / Always
  allow / Reject / Always reject, and route back to the right session even
  with several prompts pending at once. Sessions waiting on you show
  **Needs input** instead of fake progress. Per-session approval policy:
  always-ask, write (file edits auto-allowed), or yolo — never a silent
  default.
- **Extension prompts.** OMP extensions' confirm / select / input / editor /
  notification requests render natively. Terminal-only custom components
  surface an explicit "unsupported interaction" card instead of hanging.

### Sessions

- **Fork** — upstream `forkFrom` semantics: history preserved, new identity
  with recorded lineage, original untouched, fork immediately runnable (and
  on a different model if you want).
- **Resume** — persisted OMP sessions appear in the sidebar and resume with
  their full conversation replayed; CLI and app can hand sessions back and
  forth.
- **Crash recovery** — a dead worker interrupts only its own session, keeps
  the transcript, and offers one-click resume. Quit now confirms when
  sessions are still running.
- Sidebar as control centre: truthful run states, unread markers,
  needs-input badges, shared-working-tree warnings, context menu (rename /
  fork / abort / reveal / close), local archiving, ⌘K session switcher.

### Advisors and subagents

- Advisor notes render as severity cards (nit / concern / blocker) with
  per-advisor usage attribution — validated against live providers, two
  advisors at once, no cross-attribution.
- Session-only advisor overrides and custom advisors in the New Session
  sheet; WATCHDOG files are never written.
- Subagent cards show live progress, tool counts, tokens, and cost, with
  per-response usage attribution from the subagent's own event stream.

### Usage

- **Usage centre** (⌘U): totals, by model, by actor, by session, by project,
  time ranges, provider quota — backed by a persistent engine-wide index
  that survives restarts, dedups retries, and never double-counts fork
  history. `Reindex` rebuilds from OMP's own session files as the
  authoritative source.
- Session usage vs context window remain strictly separate numbers.

### Environment

- **Changes panel**: real git status with per-file diffs and untracked
  previews. **Files panel**: gitignore-aware listing with bounded read-only
  preview.
- **Slash completion** from the session's real command set (builtins,
  skills, extensions, MCP prompts). Command palette (⇧⌘P) with every menu
  action actually wired.
- **MCP status** per session with reconnect. **Provider sign-in** through
  OMP's own OAuth flow (browser opens; secrets never leave OMP's storage).
- Settings: theme, notification preferences, providers, MCP, engine
  diagnostics with per-worker RSS and Copy Diagnostics, About.
- Markdown rendering (safe React nodes, no HTML injection), richer tool
  cards with MCP identity, hunk-aware diff viewer, scrollback paging that
  never destroys history.

### Foundation

- Test suite grew 20 → 67 (protocol framing/redaction, event mapping,
  usage identity incl. fork/retry cases, approval round-trips, transcript
  replay, spaces-in-path, exact-once completion, worker crash containment,
  fork divergence). Packaged smoke grew 19 → 24 checks (approval, replay,
  fork inside the built .app).
- Live-model validation suite (`bun run validate:live`) covering primary /
  advisor / multi-advisor / subagent / resume / concurrent / fork against
  real providers.
- Worker stderr surfaced at info level with a diagnostic ring; worker exit
  errors are actionable; events are ownership-checked per worker.
- Measured performance published in docs/PERFORMANCE.md.

## 0.1.0

Initial technical MVP: process-per-session engine over the OMP SDK, real
streaming and tools, OMP-compatible persistence, per-actor usage
attribution, Tauri shell, packaged Apple Silicon DMG.
