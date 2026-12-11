#!/usr/bin/env python3
"""Vendor from a kagent checkout what the PWA reuses verbatim:

  ui/src/generated            -> web/src/gen                 protobuf-es clients for the controller's gRPC-Web API
  ui/src/api/conversation/*   -> web/src/kagent/conversation  A2A -> conversation port (HITL, ordering, turn state)
  ui/src/api/ApiError.ts      -> web/src/kagent/ApiError.ts
  ui/src/api/hooks/useConversation.ts, ui/src/api/randomId.ts -> web/src/kagent/...
  ui/src/components/conversation/useDictation.ts -> web/src/kagent/useDictation.ts
  go/api/gen/kagent/api/v1/{sessions,agents,egress_policies}{,_grpc}.pb.go, {common,runtime}.pb.go -> internal/gen/kagent/api/v1
                              grpc-go stubs for the server's own calls (titling, creating agents)

Their app-level imports are small shims this script does not touch: web/src/kagent/{transport,shareToken,
runtimeConfig}.ts and web/src/kagent/conversation/index.ts; attachments.ts loses its markdown link finder.

    python3 -I scripts/sync-kagent.py [--src ../kagent/kagent] [--go-only]

--go-only re-vendors just the Go stubs, from the kagent commit web/src/kagent/SOURCE already names (git show),
so the Go and TypeScript stubs always come from one commit.

kagent is Apache-2.0; the copied files keep their content and web/src/kagent/SOURCE records the commit.
"""
import argparse, os, re, shutil, subprocess, sys

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GO_STUBS = ['sessions.pb.go', 'sessions_grpc.pb.go', 'common.pb.go', 'runtime.pb.go', 'agents.pb.go', 'agents_grpc.pb.go',
            'egress_policies.pb.go', 'egress_policies_grpc.pb.go']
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

CONV = ['a2aGrpcConversationClient.ts', 'a2aMetadata.ts', 'hitl.ts', 'transcriptOrder.ts', 'turnMachine.ts', 'types.ts']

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
    web = os.path.join(HERE, 'web', 'src')

    gen = os.path.join(web, 'gen')
    shutil.rmtree(gen, ignore_errors=True)
    shutil.copytree(os.path.join(ui, 'generated'), gen)

    out = os.path.join(web, 'kagent', 'conversation')
    os.makedirs(out, exist_ok=True)
    for f in CONV:
        shutil.copy(os.path.join(ui, 'api', 'conversation', f), os.path.join(out, f))
    shutil.copy(os.path.join(ui, 'api', 'ApiError.ts'), os.path.join(web, 'kagent', 'ApiError.ts'))
    # The chat state machine (optimistic sends, stop-before-named, HITL answers, timeouts).
    os.makedirs(os.path.join(web, 'kagent', 'hooks'), exist_ok=True)
    shutil.copy(os.path.join(ui, 'api', 'hooks', 'useConversation.ts'), os.path.join(web, 'kagent', 'hooks', 'useConversation.ts'))
    shutil.copy(os.path.join(ui, 'api', 'randomId.ts'), os.path.join(web, 'kagent', 'randomId.ts'))
    # Voice input for the composer (Web Speech API, with the Android Chrome duplicate-result fix).
    shutil.copy(os.path.join(ui, 'components', 'conversation', 'useDictation.ts'), os.path.join(web, 'kagent', 'useDictation.ts'))

    # attachments.ts: keep everything but the markdown link finder (it pulls in remark/unified, and the
    # conversation client does not use it).
    a = open(os.path.join(ui, 'api', 'conversation', 'attachments.ts')).read()
    a, n1 = re.subn(r'^import .* from "(remark-gfm|remark-parse|unified|unist-util-visit)";\n', '', a, flags=re.M)
    a, n2 = re.subn(r'\n// The model reads the text as markdown.*?\nexport function textLinks\(.*?\n}\n', '\n', a, flags=re.S)
    a, n3 = re.subn(r'\n// An IP, dotless or LAN host.*?\nfunction isPrivateHost\(.*?\n}\n', '\n', a, flags=re.S)
    if (n1, n2, n3) != (4, 1, 1):
        sys.exit(f'attachments.ts changed upstream (imports {n1}/4, textLinks {n2}/1, isPrivateHost {n3}/1): update this script')
    open(os.path.join(out, 'attachments.ts'), 'w').write(
        '// Vendored from kagent ui/src/api/conversation/attachments.ts minus textLinks/isPrivateHost (see scripts/sync-kagent.py).\n' + a)

    rev = subprocess.run(['git', '-C', src, 'log', '-1', '--format=%H %s'], capture_output=True, text=True).stdout.strip()
    open(os.path.join(web, 'kagent', 'SOURCE'), 'w').write(f'{rev}\n')
    open(os.path.join(gen, 'SOURCE'), 'w').write(f'{rev}\n')
    print(f'vendored kagent {rev[:12]} into web/src/gen and web/src/kagent')
    vendor_go(src, rev.split()[0])

main()
