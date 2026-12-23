#!/usr/bin/env python3
"""Vendor from a kagent checkout what the PWA reuses:

  ui/src/generated            -> web/src/gen                 protobuf-es clients for the controller's gRPC-Web API
  ui/src/api/conversation/*   -> web/src/kagent/conversation  A2A -> conversation port (HITL, ordering, turn state)
  ui/src/api/ApiError.ts      -> web/src/kagent/ApiError.ts
  ui/src/api/hooks/useConversation.ts, ui/src/api/randomId.ts -> web/src/kagent/...
  ui/src/components/conversation/useDictation.ts -> web/src/kagent/useDictation.ts
  go/api/gen/kagent/api/v1/{sessions,agents,egress_policies}{,_grpc}.pb.go, {common,runtime}.pb.go -> internal/gen/kagent/api/v1
                              grpc-go stubs for the server's own calls (titling, creating agents)

Copied as they are, except three files, each marked with a one-line banner:
  attachments.ts                loses its markdown link finder (textLinks, isPrivateHost: they pull in remark/unified)
  hooks/useConversation.ts      P1: refreshTranscript also follows a running turn (a woken phone, another tab's turn)
  a2aGrpcConversationClient.ts  C1: an artifact's createdAt comes from its timeline position (pages/chats/toolActivity.ts
                                times a running call with it after a reload)
Each edit is an exact replacement with a count check. When upstream moves an anchor the script stops with
"changed upstream: update this script" before it writes anything, so an edit is never lost silently.

Their app-level imports are small shims this script does not touch: web/src/kagent/{transport,shareToken,
runtimeConfig}.ts and web/src/kagent/conversation/index.ts.

    python3 -I scripts/sync-kagent.py [--src ../kagent/kagent] [--go-only]

The TypeScript is copied from the checkout's working tree, so a tree with changes under ui/src or go/api/gen is
refused (SOURCE would name the wrong content). A HEAD on no remote branch gets a warning: git prunes such a commit
in time, and then --go-only cannot find it (as happened to 5844fc1).

--go-only re-vendors just the Go stubs, from the kagent commit web/src/kagent/SOURCE already names (git show),
so the Go and TypeScript stubs always come from one commit.

kagent is Apache-2.0; web/src/kagent/SOURCE records the commit.
"""
import argparse, os, re, shutil, subprocess, sys

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GO_STUBS = ['sessions.pb.go', 'sessions_grpc.pb.go', 'common.pb.go', 'runtime.pb.go', 'agents.pb.go', 'agents_grpc.pb.go',
            'egress_policies.pb.go', 'egress_policies_grpc.pb.go',
            'tools.pb.go', 'tools_grpc.pb.go', 'harnesses.pb.go', 'harnesses_grpc.pb.go',
            'models.pb.go', 'models_grpc.pb.go']
GO_SRC = 'go/api/gen/kagent/api/v1'

def vendor_go(src, rev):
    """Copies the Go stubs at kagent commit rev (git show, so the checkout's own state does not matter)."""
    out = os.path.join(HERE, 'internal', 'gen', 'kagent', 'api', 'v1')
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    for f in GO_STUBS:
        body = subprocess.run(['git', '-C', src, 'show', f'{rev}:{GO_SRC}/{f}'], capture_output=True, text=True, check=True).stdout
        open(os.path.join(out, f), 'w').write(body)
    full = subprocess.run(['git', '-C', src, 'log', '-1', '--format=%H %s', rev], capture_output=True, text=True, check=True).stdout.strip()
    open(os.path.join(out, 'SOURCE'), 'w').write(f'{full}\n')
    print(f'vendored kagent Go stubs {full[:12]} into internal/gen/kagent/api/v1')

CONV = ['a2aMetadata.ts', 'hitl.ts', 'transcriptOrder.ts', 'turnMachine.ts', 'types.ts']

# P1 (useConversation.ts): refreshTranscript, which the chat page calls when a phone wakes and after a send refused
# as busy, follows the turn it finds running, as the hook already does when a chat is opened. Not once the page has
# gone away: the hook aborts its turn when it unmounts, and a turn followed after that would have nothing to end it.
P1 = [(
    '      setPending(history.awaitingReply ? { key, request: history.awaitingReply } : null);\n'
    '    } catch {\n'
    '      // Silent on purpose',
    '      setPending(history.awaitingReply ? { key, request: history.awaitingReply } : null);\n'
    "      // A turn running that this page is not following (a woken phone, another tab's turn): follow it, as on open.\n"
    '      if (history.runningTaskId && !abortRef.current && !goneRef.current) void run({ text: "", attachTo: history.runningTaskId }, null);\n'
    '    } catch {\n'
    '      // Silent on purpose',
), (
    '  useEffect(() => () => abortRef.current?.abort(), []);\n',
    '  useEffect(() => () => abortRef.current?.abort(), []);\n'
    '  // P1: whether the page has gone away, for a refreshTranscript that comes back after it did.\n'
    '  const goneRef = useRef(false);\n'
    '  useEffect(() => {\n'
    '    goneRef.current = false;\n'
    '    return () => {\n'
    '      goneRef.current = true;\n'
    '    };\n'
    '  }, []);\n',
)]

# C1 (a2aGrpcConversationClient.ts): an artifact read from history is dated by its timeline position (an RFC 3339
# time) rather than by its task's status, so a call still running after a reload shows how long it has run.
C1 = [(
    '      parts,\n'
    '      createdAt,\n'
    '      taskId: task.id || undefined,\n'
    '    };\n'
    '    agent.push(converted);\n',
    '      parts,\n'
    '      // When it was written (the timeline position is an RFC 3339 time), so a call still running after a\n'
    "      // reload shows how long it has run; the task's own time otherwise.\n"
    '      createdAt: positionTime(timelinePosition(artifact.metadata)) ?? createdAt,\n'
    '      taskId: task.id || undefined,\n'
    '    };\n'
    '    agent.push(converted);\n',
), (
    '\nfunction timelinePosition(metadata: JsonObject | undefined): string | undefined {\n',
    '\n/** A timeline position as an ISO time to the millisecond, when it is one. */\n'
    'function positionTime(position: string | undefined): string | undefined {\n'
    '  if (!position) return undefined;\n'
    '  const ms = Date.parse(position.replace(/(\\.\\d{3})\\d+/, "$1"));\n'
    '  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();\n'
    '}\n'
    '\n'
    'function timelinePosition(metadata: JsonObject | undefined): string | undefined {\n',
)]

def patched(body, edits, name):
    """Applies exact replacements, each of whose anchors must occur exactly once."""
    for i, (old, new) in enumerate(edits, 1):
        n = body.count(old)
        if n != 1:
            sys.exit(f'{name} changed upstream (edit {i} of {len(edits)}: anchor found {n}/1): update this script')
        body = body.replace(old, new)
    return body

def banner(path, what):
    return f'// Vendored from kagent {path} {what} (see scripts/sync-kagent.py).\n'

def git(src, *args):
    return subprocess.run(['git', '-C', src, *args], capture_output=True, text=True)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', default=os.path.join(HERE, '..', 'kagent', 'kagent'))
    ap.add_argument('--go-only', action='store_true')
    args = ap.parse_args()
    src = os.path.abspath(args.src)
    if args.go_only:
        return vendor_go(src, open(os.path.join(HERE, 'web', 'src', 'kagent', 'SOURCE')).read().split()[0])
    ui = os.path.join(src, 'ui', 'src')
    if not os.path.isdir(ui):
        sys.exit(f'no kagent UI at {ui}')
    dirty = git(src, 'status', '--porcelain', '--', 'ui/src', 'go/api/gen')
    if dirty.returncode != 0:
        sys.exit(f'git status failed in {src}: {dirty.stderr.strip()}')
    if dirty.stdout.strip():
        sys.exit(f'{src} has changes under ui/src or go/api/gen, so SOURCE would name the wrong content; commit or stash them:\n{dirty.stdout}')
    if not git(src, 'branch', '-r', '--contains', 'HEAD').stdout.strip():
        print('warning: kagent HEAD is on no remote branch; once git prunes it, `make sync-go` cannot find it', file=sys.stderr)

    # The edited files are built and checked before anything is written, so a failed run changes nothing.
    conv = os.path.join(ui, 'api', 'conversation')
    read = lambda *path: open(os.path.join(*path)).read()
    # attachments.ts: keep everything but the markdown link finder (it pulls in remark/unified, and the
    # conversation client does not use it).
    a = read(conv, 'attachments.ts')
    a, n1 = re.subn(r'^import .* from "(remark-gfm|remark-parse|unified|unist-util-visit)";\n', '', a, flags=re.M)
    a, n2 = re.subn(r'\n// The model reads the text as markdown.*?\nexport function textLinks\(.*?\n}\n', '\n', a, flags=re.S)
    a, n3 = re.subn(r'\n// An IP, dotless or LAN host.*?\nfunction isPrivateHost\(.*?\n}\n', '\n', a, flags=re.S)
    if (n1, n2, n3) != (4, 1, 1):
        sys.exit(f'attachments.ts changed upstream (imports {n1}/4, textLinks {n2}/1, isPrivateHost {n3}/1): update this script')
    edited = {
        os.path.join('conversation', 'attachments.ts'):
            banner('ui/src/api/conversation/attachments.ts', 'minus textLinks/isPrivateHost') + a,
        os.path.join('hooks', 'useConversation.ts'):
            banner('ui/src/api/hooks/useConversation.ts', 'with P1: refreshTranscript follows a running turn')
            + patched(read(ui, 'api', 'hooks', 'useConversation.ts'), P1, 'useConversation.ts'),
        os.path.join('conversation', 'a2aGrpcConversationClient.ts'):
            banner('ui/src/api/conversation/a2aGrpcConversationClient.ts', "with C1: an artifact's time from its timeline position")
            + patched(read(conv, 'a2aGrpcConversationClient.ts'), C1, 'a2aGrpcConversationClient.ts'),
    }

    web = os.path.join(HERE, 'web', 'src')
    gen = os.path.join(web, 'gen')
    shutil.rmtree(gen, ignore_errors=True)
    shutil.copytree(os.path.join(ui, 'generated'), gen)

    kagent = os.path.join(web, 'kagent')
    os.makedirs(os.path.join(kagent, 'conversation'), exist_ok=True)
    os.makedirs(os.path.join(kagent, 'hooks'), exist_ok=True)
    for f in CONV:
        shutil.copy(os.path.join(conv, f), os.path.join(kagent, 'conversation', f))
    shutil.copy(os.path.join(ui, 'api', 'ApiError.ts'), os.path.join(kagent, 'ApiError.ts'))
    shutil.copy(os.path.join(ui, 'api', 'randomId.ts'), os.path.join(kagent, 'randomId.ts'))
    # Voice input for the composer (Web Speech API, with the Android Chrome duplicate-result fix).
    shutil.copy(os.path.join(ui, 'components', 'conversation', 'useDictation.ts'), os.path.join(kagent, 'useDictation.ts'))
    # The conversation client, and the chat state machine (optimistic and queued sends, following a running turn,
    # stop-before-named, HITL answers, timeouts).
    for path, body in edited.items():
        open(os.path.join(kagent, path), 'w').write(body)

    rev = git(src, 'log', '-1', '--format=%H %s').stdout.strip()
    open(os.path.join(kagent, 'SOURCE'), 'w').write(f'{rev}\n')
    open(os.path.join(gen, 'SOURCE'), 'w').write(f'{rev}\n')
    print(f'vendored kagent {rev[:12]} into web/src/gen and web/src/kagent (with P1, C1 and the attachments.ts cut)')
    vendor_go(src, rev.split()[0])

main()
