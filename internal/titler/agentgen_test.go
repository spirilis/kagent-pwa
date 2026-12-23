package titler

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
)

func testInv() Inventory {
	return Inventory{
		Namespace:    "kagent",
		Harnesses:    []HarnessInfo{{Name: "k8s-agent", Runtime: "kagent"}, {Name: "claude", Runtime: "claude"}},
		ModelConfigs: []string{"default-model-config", "haiku-model-config"},
		ToolServers: []ToolServerInfo{
			{
				Name: "grafana-mcp",
				Tools: []ToolInfo{
					{Name: "grafana_query", Description: "Run a PromQL query."},
					{Name: "grafana_list_dashboards", Description: "List dashboards."},
				},
			},
		},
		EgressPolicies: []EgressPolicyInfo{{Name: "internal-tools", Origins: []string{"https://internal.example.com"}}},
		Agents:         []string{"existing-bot"},
		ManualSecrets:  true,
	}
}

func TestBuildAgentGenPromptRedactsSecretsAndBoundsInventory(t *testing.T) {
	inv := testInv()
	for i := range 60 {
		inv.ToolServers = append(inv.ToolServers, ToolServerInfo{
			Name:  "srv-" + strings.Repeat("x", 10) + string(rune('a'+i%26)),
			Tools: []ToolInfo{{Name: "t1", Description: strings.Repeat("desc ", 40)}},
		})
	}
	req := GenerateRequest{
		Prompt: "add approval",
		Draft: &AgentDraft{
			Name: "my-bot",
			NewMCPServers: []NewMCPServerDraft{{
				Name: "custom-mcp",
				URL:  "https://mcp.example.com/mcp",
				Headers: []MCPHeaderDraft{
					{Name: "Authorization", Value: "SUPERSECRET", Secret: true},
					{Name: "X-Env", Value: "prod", Secret: false},
				},
			}},
		},
	}
	p := BuildAgentGenPrompt(req, inv)
	if !strings.HasPrefix(p, "<agent-gen>\n") || !strings.HasSuffix(p, "</agent-gen>") {
		t.Fatalf("missing wrapper tags")
	}
	if strings.Contains(p, "SUPERSECRET") {
		t.Fatalf("secret header value leaked into prompt")
	}
	if !strings.Contains(p, `"value":"prod"`) {
		t.Fatalf("non-secret header value should be preserved in prompt")
	}
	if !strings.Contains(p, "<current-draft>") || !strings.Contains(p, "<refinement>") {
		t.Fatalf("refinement tags missing")
	}
	for _, want := range []string{"WebSearch", "www.google.com", "claude harness", "kagent harness"} {
		if !strings.Contains(p, want) {
			t.Errorf("prompt missing expected guidance %q", want)
		}
	}
	if len(p) > 20000 {
		t.Fatalf("prompt unexpectedly large: %d bytes", len(p))
	}
}

func TestParseAgentDraftSanitizesAndValidates(t *testing.T) {
	inv := testInv()
	raw := "```json\n" + `{
  "summary": "Grafana assistant",
  "name": "Existing_Bot",
  "description": "Checks Grafana",
  "harness": "missing-harness",
  "modelConfig": "missing-model",
  "systemPrompt": "Be helpful.",
  "mcpBindings": [
    { "server": "grafana-mcp", "tools": ["grafana_query", "nonexistent"], "requireApproval": true },
    { "server": "grafana-mcp", "tools": ["grafana_list_dashboards"] },
    { "server": "unknown-srv" }
  ],
  "newMcpServers": [
    {
      "name": "Docs MCP",
      "description": "",
      "url": "https://mcp.docs.example.com/mcp",
      "protocol": "invalid",
      "headers": [ { "name": "Authorization", "value": "LEAKED", "secret": true } ]
    },
    { "name": "bad-url", "url": "ftp://nope" }
  ],
  "existingEgressPolicies": ["internal-tools", "missing-policy"],
  "newEgressPolicy": {
    "name": "Docs Policy",
    "destinations": [
      {
        "origin": "https://api.docs.example.com/v1/search?q=1",
        "rules": [
          { "header": "Authorization", "prefix": "Bearer", "credential": "manual", "note": "Docs API token" }
        ]
      },
      {
        "origin": "https://*.wildcard.example.com",
        "rules": [ { "header": "X-Key", "credential": "manual" } ]
      },
      { "origin": "not-a-url" }
    ]
  }
}` + "\n```"

	d, warnings, err := ParseAgentDraft(raw, inv)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if d.Name != "existing-bot-2" {
		t.Errorf("name = %q, want existing-bot-2", d.Name)
	}
	if d.Harness != "claude" {
		t.Errorf("harness = %q, want claude", d.Harness)
	}
	if d.ModelConfig != "default-model-config" {
		t.Errorf("modelConfig = %q, want default-model-config", d.ModelConfig)
	}
	if len(d.NewMCPServers) != 1 || d.NewMCPServers[0].Name != "docs-mcp" || d.NewMCPServers[0].Protocol != "STREAMABLE_HTTP" {
		t.Fatalf("newMcpServers = %+v", d.NewMCPServers)
	}
	if d.NewMCPServers[0].Headers[0].Value != "" {
		t.Errorf("secret header value was not cleared: %q", d.NewMCPServers[0].Headers[0].Value)
	}
	if len(d.MCPBindings) != 2 {
		t.Fatalf("mcpBindings = %+v, want 2 (grafana-mcp + auto-bound docs-mcp)", d.MCPBindings)
	}
	if len(d.MCPBindings[0].Tools) != 1 || d.MCPBindings[0].Tools[0] != "grafana_query" || !d.MCPBindings[0].RequireApproval {
		t.Errorf("binding[0] = %+v", d.MCPBindings[0])
	}
	if d.MCPBindings[1].Server != "docs-mcp" {
		t.Errorf("binding[1] = %+v, want docs-mcp", d.MCPBindings[1])
	}
	if len(d.ExistingEgressPolicies) != 1 || d.ExistingEgressPolicies[0] != "internal-tools" {
		t.Errorf("existingEgressPolicies = %+v", d.ExistingEgressPolicies)
	}
	if d.NewEgressPolicy == nil || len(d.NewEgressPolicy.Destinations) != 2 {
		t.Fatalf("newEgressPolicy = %+v", d.NewEgressPolicy)
	}
	first := d.NewEgressPolicy.Destinations[0]
	if first.Origin != "https://api.docs.example.com" || first.Rules[0].Prefix != "Bearer " {
		t.Errorf("dest[0] = %+v", first)
	}
	if len(d.NewEgressPolicy.Destinations[1].Rules) != 0 {
		t.Errorf("wildcard destination kept rules: %+v", d.NewEgressPolicy.Destinations[1])
	}
	if len(warnings) == 0 {
		t.Errorf("expected sanitizer warnings")
	}

	// ManualSecrets disabled switches manual egress rules to secret.
	inv.ManualSecrets = false
	d2, _, err := ParseAgentDraft(raw, inv)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if d2.NewEgressPolicy.Destinations[0].Rules[0].Credential != "secret" {
		t.Errorf("expected fallback to secret, got %q", d2.NewEgressPolicy.Destinations[0].Rules[0].Credential)
	}

	if _, _, err := ParseAgentDraft("not json at all", inv); !errors.Is(err, ErrBadGenReply) {
		t.Errorf("expected ErrBadGenReply, got %v", err)
	}
}

func TestGenerateAgentConcurrentWithTitlerAndSeparateChats(t *testing.T) {
	f := newFake()
	f.gate = make(chan struct{})
	f.reply = func(prompt string) string {
		if strings.Contains(prompt, "<agent-gen>") {
			b, _ := json.Marshal(AgentDraft{
				Summary:      "Drafted bot",
				Name:         "ops-bot",
				Description:  "Ops helper",
				Harness:      "k8s-agent",
				ModelConfig:  "default-model-config",
				SystemPrompt: "Help with ops.",
			})
			return string(b)
		}
		return "A chat title"
	}
	svc := newService(t, f, Options{MaxConcurrent: 2, RotateAfter: 10, KeepRetired: 1, ManualSecrets: true})
	chat := f.add("alice", k8sRef, "", apiv1.RuntimeState_RUNTIME_STATE_READY, answered("hello"))

	var wg sync.WaitGroup
	var genRes GenerateResult
	var genErr error
	wg.Add(1)
	go func() {
		defer wg.Done()
		genRes, genErr = svc.GenerateAgent(context.Background(), user("alice"), GenerateRequest{Prompt: "make an ops bot"})
	}()
	if _, err := svc.Request(context.Background(), user("alice"), chat); err != nil {
		t.Fatalf("title request: %v", err)
	}
	// Wait until both turns are running concurrently (they share MaxConcurrent=2, separate chats).
	wait(t, "both turns running", func() bool { return f.running.Load() == 2 })

	// Same user trying a second GenerateAgent concurrently gets ErrGenBusy.
	if _, err := svc.GenerateAgent(context.Background(), user("alice"), GenerateRequest{Prompt: "second"}); !errors.Is(err, ErrGenBusy) {
		t.Errorf("concurrent gen = %v, want ErrGenBusy", err)
	}
	close(f.gate)
	wg.Wait()
	if genErr != nil || genRes.Draft.Name != "ops-bot" {
		t.Fatalf("gen = %+v, err = %v", genRes, genErr)
	}
	wait(t, "chat titled", func() bool { return f.name(chat) == "A chat title" })

	// Verify separate managed chats exist.
	f.mu.Lock()
	var names []string
	for _, s := range f.sessions {
		if s.agent == titlerRef {
			names = append(names, s.s.Name)
		}
	}
	f.mu.Unlock()
	if !strings.Contains(strings.Join(names, ","), ChatName) || !strings.Contains(strings.Join(names, ","), GenChatName) {
		t.Fatalf("expected both %q and %q chats, got %v", ChatName, GenChatName, names)
	}
	st := svc.Stats()
	if st.TitlerChats["current"] != 1 || st.Generator.Chats["current"] != 1 || st.Generator.Totals["ok"] != 1 {
		t.Fatalf("unexpected stats: %+v", st)
	}
}

func TestGenerateAgentRotatesBySizeAndCleansBothChats(t *testing.T) {
	f := newFake()
	f.reply = func(prompt string) string {
		if strings.Contains(prompt, "<agent-gen>") {
			return `{"summary":"ok","name":"bot-a","description":"d","harness":"k8s-agent","modelConfig":"default-model-config","systemPrompt":"p"}`
		}
		return "Some title"
	}
	// Very small MaxGenChatChars forces rotation on the 2nd generation turn even though RotateAfter is 10.
	svc := newService(t, f, Options{MaxConcurrent: 2, RotateAfter: 10, KeepRetired: 0, MaxGenChatChars: 100})
	if _, err := svc.GenerateAgent(context.Background(), user("alice"), GenerateRequest{Prompt: "first"}); err != nil {
		t.Fatalf("first gen: %v", err)
	}
	if _, err := svc.GenerateAgent(context.Background(), user("alice"), GenerateRequest{Prompt: "second"}); err != nil {
		t.Fatalf("second gen: %v", err)
	}
	st := svc.Stats()
	if st.Generator.Chats["rotated"] != 1 || st.Generator.Chats["deleted"] != 1 {
		t.Fatalf("expected 1 rotated and 1 deleted gen chat, got %+v", st.Generator)
	}
	// Leader loss stops GenerateAgent.
	svc.SetLeader(false)
	if _, err := svc.GenerateAgent(context.Background(), user("alice"), GenerateRequest{Prompt: "third"}); !errors.Is(err, ErrNotLeader) {
		t.Errorf("after losing lead: %v, want ErrNotLeader", err)
	}
}

func TestGenerateAgentStreamEmitsLiveEvents(t *testing.T) {
	f := newFake()
	f.reply = func(prompt string) string {
		if strings.Contains(prompt, "<agent-gen>") {
			return `{"summary":"ok","name":"stream-bot","description":"d","harness":"k8s-agent","modelConfig":"default-model-config","systemPrompt":"p"}`
		}
		return "Title"
	}
	svc := newService(t, f, Options{MaxConcurrent: 2})
	var events []GenEvent
	res, err := svc.GenerateAgentStream(context.Background(), user("alice"), GenerateRequest{Prompt: "build stream bot"}, func(ev GenEvent) {
		events = append(events, ev)
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Draft.Name != "stream-bot" {
		t.Fatalf("draft name = %q, want stream-bot", res.Draft.Name)
	}
	seen := map[string]bool{}
	var streamedText strings.Builder
	for _, ev := range events {
		seen[ev.Type] = true
		if ev.Type == "tool_call" && ev.Name != "WebSearch" {
			t.Errorf("tool_call name = %q, want WebSearch", ev.Name)
		}
		if ev.Type == "tool_result" && (ev.Name != "WebSearch" || ev.IsError) {
			t.Errorf("tool_result = %+v", ev)
		}
		if ev.Type == "text" {
			if !ev.Append {
				streamedText.Reset()
			}
			streamedText.WriteString(ev.Text)
		}
	}
	for _, want := range []string{"prompt", "status", "session", "tool_call", "tool_result", "text"} {
		if !seen[want] {
			t.Errorf("missing event type %q in %+v", want, events)
		}
	}
	if !strings.Contains(streamedText.String(), `"stream-bot"`) {
		t.Errorf("streamed text = %q", streamedText.String())
	}
}
