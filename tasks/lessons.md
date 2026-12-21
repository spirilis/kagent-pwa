# Lessons

- **A failing browser check after a save: suspect the test's wait before the product.** A toast stays up 3.5 s,
  so `toast()` is satisfied by the toast of the save before; Save is also disabled while a save is pending. Wait
  on a state that only the finished save produces (here: "Undo changes" goes away), and assert every effect of
  the save (the Secret and the policy), not just the first one written.
- **Don't debug one step by rerunning the whole 2½-minute smoke.** Read the result first: an end state that the
  code cannot produce from the assumed form (no rules left after removing one of two) means the assumed form is
  wrong. Make failing checks print what they saw, so one run is enough.
- **A list in the CRD means test the list.** A feature that maps "each rule" to something needs a test with
  several rules and several destinations, including two that collide.
- **A chart with a database owns the database.** Don't hand the user setup.sql and a `kubectl create secret` with
  passwords to invent: the chart makes the CNPG Cluster, random passwords kept with `lookup`, the DSNs, and a
  per-revision Job that runs the setup on every install/upgrade. Manual DSNs are the opt-out, not the default.
- **Never diff or print a rendered or live manifest without stripping Secret objects first.** `helm get
  manifest` includes Secret data; a raw `diff live.yaml local.yaml` printed live DB passwords. Drop `kind: Secret`
  documents (e.g. yq/python filter) before comparing, then compare those separately by key name only.

- Before building on a kagent field's meaning (e.g. Session.updatedAt = "last used"), find every place the
  controller writes it, and check that the fake controller writes it the same way. 0.1.3 sorted by updatedAt:
  the fake changed it on every turn, kagent does not, so the test passed and the phone did not.

- **Dry-run a chart change the way Helm applies it: server-side.** `kubectl apply --dry-run=server` (client-side
  apply) accepted RollingUpdate→Recreate; Helm 4's server-side apply then failed on the defaulted
  `rollingUpdate`, which no field manager owns (an explicit `rollingUpdate: null` doesn't help). Use
  `kubectl apply --server-side --field-manager=helm --force-conflicts --dry-run=server` against the live object.

- **`pkill -f <pattern>` inside a Bash call matches that call's own shell** when the pattern appears in the
  command line, and kills it before the rest runs (exit 144; an edit chained after it silently never happened).
  Same for `kill $(pgrep -f …)`. Kill by PID (e.g. `ps -eo pid,args | awk '$2=="kubectl" …'`), and never chain
  edits after a pkill.
- **A raw A2A stream is not the app's view of a reply.** The gateway can end a SendStreamingMessage early and
  sends the answer as appended artifact chunks; read the stored task (ListTasks with artifacts) or go through
  the vendored conversation client before judging what an agent answered.


- A2A messageIds must be unique per chat for all time, not per page load: kagent dedupes on them and replays the
  old turn. Never derive ids from in-memory counters; use `randomId()`. When a fake stands in for kagent, make it
  enforce the same idempotency rules, or the tests can't see this class of bug.

- Work that several users, tabs or devices could each start (titling, cleanup of shared resources) belongs in
  the server, with one place that knows what is underway, not in every browser. The user corrected the
  browser-side titler design on 2026-12-09.

## Porting a reader: copy its joins exactly, and test the stored shape the real system writes (2026-12-09)
The Go port of the A2A transcript joined text parts with "\n"; the TS original (`textOf`) joins with "".
kagent stores a streamed reply as one artifact holding a text part per piece, so live titles were cut to their
first piece ("S", "N"). The fake always finished a stream with a full-text replacement (one part), so no test
saw the multi-part shape.
- When porting parsing code, diff every join/split/trim against the original line by line.
- Make the fake produce each shape the real system is known to store (here: pieces with and without the final
  replacement), and keep a unit test with the awkward shape.

- "Our local kagent" is `../kagent/kagent` (sync-kagent.py's default), not `kagent.main` or the k8s folders. Read it
  directly, and check for a staged, unfinished merge: `git log`/`git diff HEAD` alone can miss the newest upstream work.

- Don't hand a one-line-output model a decision to make ("keep the title if it still fits"): it answers the
  decision, and the answer gets saved ("Current title still fits, but the chat has moved from"). Give it only the
  material to produce the output from, and say that earlier turns in its reused chat don't count. (2026-12-12)

- Before listing something about a cluster as "not verified", look: the kubectl contexts are there and
  read-only checks need no asking. The first audit report called linode's versions and data unverified when
  `helm list`, the CRD schema and the objects were one command away. The user said so on 2026-12-13.

- A sign-in throttle that is full treats every name the same. Offered "evict unknown names only" (keeps real
  lockouts, but under a spray a name that stays locked is a real one) or "refuse every sign-in until entries
  expire", the user chose refusing all: nothing may be revealed, even at the cost of availability. Apply the
  same weighting to other sign-in and enumeration trade-offs. (2026-12-13)

- An endpoint addressed by a name alone means "in my namespace". A page that can show the same kind of object
  from another namespace must say which one it means, and the server must refuse the others; hiding a button
  in the client is not the guard (the save path never looked at it). (0.1.28, S3)

- A test of "X stops after Y" must first show X running just before Y, on the same page load. The first draft
  of the sign-out smoke reached the Me page with `goto`, which reloads and drops the poller by itself: it
  would have passed without the fix. (0.1.28)

- A comment that states a rule ("a 401 speaks only for the credential the request went out with") is a claim
  about every case it covers, and each needs its test. In 0.1.28 the rule held for local sessions, which the
  checks covered, and not for OAuth, where a refreshed token and a different sign-in both look like "the
  stored token changed". The second audit round found it. Before writing such a sentence, list the cases
  (each credential kind, each pair of them, each await in between) and write one check for each. (0.1.29, A1)

- A claim that a browser "may" behave some way is checked in the engines before any handler changes. The
  audit said `onMouseDown` would not stop a tap from blurring a field and asked for `onPointerDown`. A
  five-minute page in Chromium and WebKit, touch and mouse, showed the opposite: `mousedown` prevention keeps
  the focus in all four, and `pointerdown` prevention loses it on WebKit touch. The Playwright image has both
  engines; a `setContent` page is enough. (2026-12-13)

- When one side releases something on shutdown (the Lease), everything that depended on holding it stops at
  the same moment (running turns), or the next holder overlaps it. "The process exits in 10 s anyway" was the
  wrong reason to leave the turns running. (0.1.29, C4.1)

- A vendored file edited in place must have its edit re-applied by the sync script, by exact replacement with a
  count check that stops the sync when the anchor moves. Otherwise the next sync drops the edit without a word. In
  0.1.11 and 0.1.17, `useConversation.ts`, `a2aGrpcConversationClient.ts` and `types.ts` were edited by hand and
  the script copied over them. Only `attachments.ts` had its cut in the script. (0.1.30)

- "kagent does X" read from one runtime's code is a claim about that runtime. kagent has two A2A executors
  (`go/adk/pkg/a2a` for its own runtime, `go/harness/runtime/a2a` for Claude and Codex), and they differ: I told the
  user a scheduled run's approval can never be answered after reading only the ADK one, where the harness one attaches
  the payload always. Before reporting runtime behaviour, grep both, and say which agents on the cluster use which.
  (0.1.37)

- A card that grows after it is shown (a field opens, a row appears) and a screen that shrinks (the phone keyboard)
  both move a chat's end under the sticky composer; the scroll-to-end only ran on new messages. Check any new control
  in a chat at 412x560 as well as 412x891. (0.1.37)

- **Undo a temporary edit by copying the file back, never with `git checkout -- <file>`** while the file has
  uncommitted work: checking a test against the old sources that way threw away the two tests just written
  (0.1.38). Copy the file aside with its checksum first, edit, run, copy back, verify the checksum.
- **`scripts/sync-kagent.py` runs `main()` when imported.** To check a patch against the pin, exec the source up to
  `def main` and call `patched()` on `git show <pin>:…`; an import re-vendors from the checkout's HEAD (only a stray
  argument stopped it). (0.1.38)

- **Change only the project the user named.** Asked to squelch Gemini's thought signature in kagent-pwa, I also
  wrote and committed a root-cause fix in kagent itself (a worktree branch); the user had me revert it: kagent
  changes go through the kagent community, by the user. When the cause is upstream, describe it and offer the
  change; don't make it. (0.1.40)
