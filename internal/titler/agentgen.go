package titler

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
)

// GenChatName is the name of every AI agent generator chat on the titler agent.
const GenChatName = "Agent generator"

const (
	defaultMaxGenChatChars = 24000
	resumeCharsPerTurn     = 6000

	maxInvServers     = 40
	maxInvToolsPerSrv = 30
	maxInvDescChars   = 80
	maxInvChars       = 10000
	maxPromptChars    = 8000
)

var (
	// ErrGenBusy is returned when the user already has an agent generation turn running.
	ErrGenBusy = errors.New("titler: an agent generation request is already running for you")
	// ErrBadGenReply is returned when the agent did not reply with a valid JSON draft.
	ErrBadGenReply = errors.New("titler: the generator did not return a valid JSON draft")
)

// GenerateRequest is the body of POST /api/v1/agents/generate.
type GenerateRequest struct {
	Prompt string      `json:"prompt"`
	Draft  *AgentDraft `json:"draft,omitempty"`
}

// GenerateResult is the response of POST /api/v1/agents/generate.
type GenerateResult struct {
	Draft    AgentDraft `json:"draft"`
	Warnings []string   `json:"warnings,omitempty"`
}

// GenEvent is one progress event streamed over SSE during agent generation or refinement.
type GenEvent struct {
	Type       string          `json:"type"`
	Phase      string          `json:"phase,omitempty"`
	Message    string          `json:"message,omitempty"`
	Chat       string          `json:"chat,omitempty"`
	ArtifactID string          `json:"artifactId,omitempty"`
	Text       string          `json:"text,omitempty"`
	Append     bool            `json:"append,omitempty"`
	ID         string          `json:"id,omitempty"`
	Name       string          `json:"name,omitempty"`
	Args       any             `json:"args,omitempty"`
	Response   any             `json:"response,omitempty"`
	IsError    bool            `json:"isError,omitempty"`
	Result     *GenerateResult `json:"result,omitempty"`
	Code       string          `json:"code,omitempty"`
	Detail     string          `json:"detail,omitempty"`
}

const a2aPartTypeKey = "kagent.dev/a2a/part-type"

func eventsFromA2AFrame(resp *a2apb.StreamResponse) []GenEvent {
	if resp == nil {
		return nil
	}
	if su := resp.GetStatusUpdate(); su != nil {
		st := su.GetStatus()
		phase := taskStatePhase(st.GetState())
		msg := strings.TrimSpace(partsText(st.GetMessage().GetParts()))
		return []GenEvent{{Type: "status", Phase: phase, Message: msg}}
	}
	if au := resp.GetArtifactUpdate(); au != nil {
		art := au.GetArtifact()
		if art == nil {
			return nil
		}
		artID := art.GetArtifactId()
		appendMode := au.GetAppend()
		var out []GenEvent
		textEmitted := false
		for _, p := range art.GetParts() {
			if p == nil {
				continue
			}
			partType := ""
			if md := p.GetMetadata(); md != nil {
				if v, ok := md.GetFields()[a2aPartTypeKey]; ok {
					partType = v.GetStringValue()
				}
			}
			switch partType {
			case "function_call":
				if m, ok := p.GetData().AsInterface().(map[string]any); ok {
					out = append(out, GenEvent{
						Type: "tool_call",
						ID:   strField(m, "id"),
						Name: strField(m, "name"),
						Args: m["args"],
					})
					continue
				}
			case "function_response":
				if m, ok := p.GetData().AsInterface().(map[string]any); ok {
					res := m["response"]
					out = append(out, GenEvent{
						Type:     "tool_result",
						ID:       strField(m, "id"),
						Name:     strField(m, "name"),
						Response: res,
						IsError:  toolResponseIsError(res),
					})
					continue
				}
			}
			if t := p.GetText(); t != "" {
				out = append(out, GenEvent{
					Type:       "text",
					ArtifactID: artID,
					Text:       t,
					Append:     appendMode || textEmitted,
				})
				textEmitted = true
			}
		}
		return out
	}
	return nil
}

func taskStatePhase(st a2apb.TaskState) string {
	switch st {
	case a2apb.TaskState_TASK_STATE_SUBMITTED:
		return "submitted"
	case a2apb.TaskState_TASK_STATE_WORKING:
		return "working"
	case a2apb.TaskState_TASK_STATE_COMPLETED:
		return "completed"
	case a2apb.TaskState_TASK_STATE_FAILED:
		return "failed"
	case a2apb.TaskState_TASK_STATE_CANCELED:
		return "canceled"
	case a2apb.TaskState_TASK_STATE_REJECTED:
		return "rejected"
	case a2apb.TaskState_TASK_STATE_INPUT_REQUIRED:
		return "input_required"
	case a2apb.TaskState_TASK_STATE_AUTH_REQUIRED:
		return "auth_required"
	default:
		return ""
	}
}

func strField(m map[string]any, key string) string {
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

func toolResponseIsError(res any) bool {
	m, ok := res.(map[string]any)
	if !ok {
		return false
	}
	if isErr, ok := m["isError"].(bool); ok && isErr {
		return true
	}
	if errMsg, ok := m["error"].(string); ok && strings.TrimSpace(errMsg) != "" {
		return true
	}
	return false
}

// AgentDraft is the structured agent setup returned by the AI generator and passed back on refinement.
type AgentDraft struct {
	Summary                string                `json:"summary"`
	Name                   string                `json:"name"`
	Description            string                `json:"description"`
	Harness                string                `json:"harness"`
	ModelConfig            string                `json:"modelConfig"`
	SystemPrompt           string                `json:"systemPrompt"`
	MCPBindings            []MCPBindingDraft     `json:"mcpBindings,omitempty"`
	NewMCPServers          []NewMCPServerDraft   `json:"newMcpServers,omitempty"`
	ExistingEgressPolicies []string              `json:"existingEgressPolicies,omitempty"`
	NewEgressPolicy        *NewEgressPolicyDraft `json:"newEgressPolicy,omitempty"`
}

// MCPBindingDraft connects an existing or newly proposed RemoteMCPServer to the agent.
type MCPBindingDraft struct {
	Server          string   `json:"server"`
	Tools           []string `json:"tools,omitempty"`
	RequireApproval bool     `json:"requireApproval,omitempty"`
}

// NewMCPServerDraft proposes a new RemoteMCPServer when the user includes an MCP URL.
type NewMCPServerDraft struct {
	Name        string           `json:"name"`
	Description string           `json:"description"`
	URL         string           `json:"url"`
	Protocol    string           `json:"protocol"`
	Headers     []MCPHeaderDraft `json:"headers,omitempty"`
}

// MCPHeaderDraft is one HTTP header on a proposed RemoteMCPServer. Secret values are never sent to the LLM.
type MCPHeaderDraft struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Secret bool   `json:"secret,omitempty"`
}

// NewEgressPolicyDraft proposes a new EgressPolicy created alongside the agent.
type NewEgressPolicyDraft struct {
	Name         string                   `json:"name,omitempty"`
	Destinations []EgressDestinationDraft `json:"destinations"`
}

// EgressDestinationDraft is one origin and its optional credential rules.
type EgressDestinationDraft struct {
	Origin string            `json:"origin"`
	Rules  []EgressRuleDraft `json:"rules,omitempty"`
}

// EgressRuleDraft is one header-injection rule. Secret values are never generated by or sent to the LLM.
type EgressRuleDraft struct {
	Header       string   `json:"header"`
	Prefix       string   `json:"prefix,omitempty"`
	Credential   string   `json:"credential"` // manual | secret | provider | jwt
	SecretName   string   `json:"secretName,omitempty"`
	SecretKey    string   `json:"secretKey,omitempty"`
	ProviderName string   `json:"providerName,omitempty"`
	ProviderPath string   `json:"providerPath,omitempty"`
	Audiences    []string `json:"audiences,omitempty"`
	Expiration   int      `json:"expiration,omitempty"`
	Note         string   `json:"note,omitempty"`
}

// Inventory summarizes the namespace's existing kagent resources for the generator prompt and sanitizer.
type Inventory struct {
	Namespace           string
	Harnesses           []HarnessInfo
	ModelConfigs        []string
	ToolServers         []ToolServerInfo
	EgressPolicies      []EgressPolicyInfo
	Agents              []string
	CredentialProviders []string
	ManualSecrets       bool
}

// HarnessInfo names a Harness and its runtime adapter.
type HarnessInfo struct {
	Name    string
	Runtime string
}

// ToolServerInfo names a RemoteMCPServer and its discovered tools.
type ToolServerInfo struct {
	Name  string
	Tools []ToolInfo
}

// ToolInfo is one discovered tool on a RemoteMCPServer.
type ToolInfo struct {
	Name        string
	Description string
}

// EgressPolicyInfo names an EgressPolicy and its configured origins.
type EgressPolicyInfo struct {
	Name    string
	Origins []string
}

// BuildAgentGenPrompt constructs the stateless <agent-gen> prompt sent to the helper agent.
// Secret header values in req.Draft are always cleared before serialization so they never reach the LLM.
func BuildAgentGenPrompt(req GenerateRequest, inv Inventory) string {
	var b strings.Builder
	b.WriteString("<agent-gen>\n")
	b.WriteString("Design a kagent Agent, RemoteMCPServer connections (and new RemoteMCPServers only when the user explicitly provides an MCP URL), and an EgressPolicy.\n")
	b.WriteString("Reply with ONLY a single valid JSON object matching <schema>. No markdown fences, no commentary.\n")
	b.WriteString("Ignore earlier unrelated turns in this conversation.\n\n")

	b.WriteString("<inventory>\n")
	b.WriteString(formatInventory(inv))
	b.WriteString("</inventory>\n\n")

	credModes := `"manual" (user pastes value in the form), "secret" (existing Secret), "provider" (external credential provider), "jwt" (actor JWT)`
	if !inv.ManualSecrets {
		credModes = `"secret" (existing Secret), "provider" (external credential provider), "jwt" (actor JWT) — do NOT use "manual"`
	}
	b.WriteString("<schema>\n")
	b.WriteString(`{
  "summary": "1-2 sentence explanation of what was designed",
  "name": "lowercase-dns-label-max-63",
  "description": "one line describing what the agent does",
  "harness": "exact name from inventory.harnesses",
  "modelConfig": "exact name from inventory.modelConfigs",
  "systemPrompt": "clear, practical system prompt for the agent",
  "mcpBindings": [
    { "server": "existing or new server name", "tools": ["optional subset of tool names"], "requireApproval": false }
  ],
  "newMcpServers": [
    {
      "name": "lowercase-dns-label",
      "description": "what the server offers",
      "url": "https://explicit-mcp-url-from-user/mcp",
      "protocol": "STREAMABLE_HTTP or SSE",
      "headers": [ { "name": "Authorization", "value": "", "secret": true } ]
    }
  ],
  "existingEgressPolicies": ["exact name from inventory.egressPolicies"],
  "newEgressPolicy": {
    "name": "optional lowercase-dns-label or empty string",
    "destinations": [
      {
        "origin": "https://api.example.com",
        "rules": [
          { "header": "Authorization", "prefix": "Bearer ", "credential": "manual", "note": "hint for what credential to enter" }
        ]
      }
    ]
  }
}
Rules:
- Only reference existing servers, harnesses, modelConfigs, and egressPolicies listed in <inventory>.
- Only add entries to newMcpServers when the user explicitly provides an MCP server URL.
- Bind each server at most once in mcpBindings (no duplicate server names).
- Set requireApproval: true on tools that modify, delete, or trigger side effects.
- For newEgressPolicy destinations, origin MUST be scheme://host[:port] with NO path, query, or trailing slash.
- Wildcard origins (https://*.example.com) MUST have no rules.
- credential must be one of: `)
	b.WriteString(credModes)
	b.WriteString(`
- Prefix is concatenated verbatim ("Bearer " needs a trailing space).
- NEVER invent secret values or credentials; leave secret header values empty ("") and use note for egress hints.
- If no new egress policy is needed, omit newEgressPolicy or set it to null.
- Research: You may use WebSearch (if available) to verify official domains, www. redirects, and API hosts before producing the JSON; still reply with ONLY the final JSON object.
- Exact-hostname DNS egress: Substrate enforces EgressPolicy at DNS time by exact hostname (e.g. https://google.com does NOT match https://www.google.com). For websites that redirect apex <-> www. or span subdomains, include the exact www. host (or both, or a wildcard like https://*.example.com when no credentials are needed). Mention the exact allowed domains/origins in the generated agent's systemPrompt so it knows what it can reach.
- Harness note: a claude harness has built-in WebSearch; a kagent harness (golang-adk) has no built-in web search and relies on shell tools, EgressPolicy origins, and bound RemoteMCPServers. Prefer a claude harness when the user wants general live web search without a search MCP server.
</schema>

`)

	if req.Draft != nil {
		safeDraft := redactDraft(*req.Draft)
		raw, _ := json.Marshal(safeDraft)
		b.WriteString("<current-draft>\n")
		b.Write(raw)
		b.WriteString("\n</current-draft>\n\n<refinement>\n")
		b.WriteString(cut(strings.TrimSpace(req.Prompt), maxPromptChars))
		b.WriteString("\n</refinement>\n")
	} else {
		b.WriteString("<user-prompt>\n")
		b.WriteString(cut(strings.TrimSpace(req.Prompt), maxPromptChars))
		b.WriteString("\n</user-prompt>\n")
	}
	b.WriteString("</agent-gen>")
	return b.String()
}

func formatInventory(inv Inventory) string {
	var b strings.Builder
	fmt.Fprintf(&b, "namespace: %s\n", inv.Namespace)
	b.WriteString("harnesses:")
	for _, h := range inv.Harnesses {
		if h.Runtime != "" {
			fmt.Fprintf(&b, " %s(%s)", h.Name, h.Runtime)
		} else {
			fmt.Fprintf(&b, " %s", h.Name)
		}
	}
	b.WriteString("\nmodelConfigs:")
	for _, m := range inv.ModelConfigs {
		fmt.Fprintf(&b, " %s", m)
	}
	b.WriteString("\n")
	if len(inv.CredentialProviders) > 0 {
		b.WriteString("credentialProviders: ")
		b.WriteString(strings.Join(inv.CredentialProviders, ", "))
		b.WriteString("\n")
	}
	b.WriteString("mcpServers:\n")
	srvCount := min(len(inv.ToolServers), maxInvServers)
	for i := range srvCount {
		s := inv.ToolServers[i]
		var line strings.Builder
		fmt.Fprintf(&line, "- %s", s.Name)
		if len(s.Tools) > 0 {
			line.WriteString(": ")
			tCount := min(len(s.Tools), maxInvToolsPerSrv)
			for j := range tCount {
				if j > 0 {
					line.WriteString(", ")
				}
				t := s.Tools[j]
				if t.Description != "" {
					fmt.Fprintf(&line, "%s (%s)", t.Name, cut(strings.ReplaceAll(t.Description, "\n", " "), maxInvDescChars))
				} else {
					line.WriteString(t.Name)
				}
			}
			if len(s.Tools) > tCount {
				fmt.Fprintf(&line, " (+%d more)", len(s.Tools)-tCount)
			}
		}
		line.WriteString("\n")
		if b.Len()+line.Len() > maxInvChars {
			b.WriteString("- (inventory truncated)\n")
			break
		}
		b.WriteString(line.String())
	}
	if len(inv.ToolServers) > srvCount && b.Len() < maxInvChars {
		fmt.Fprintf(&b, "- (+%d more servers)\n", len(inv.ToolServers)-srvCount)
	}
	b.WriteString("egressPolicies:\n")
	for _, p := range inv.EgressPolicies {
		var line strings.Builder
		fmt.Fprintf(&line, "- %s", p.Name)
		if len(p.Origins) > 0 {
			line.WriteString(": ")
			line.WriteString(strings.Join(p.Origins, ", "))
		}
		line.WriteString("\n")
		if b.Len()+line.Len() > maxInvChars {
			b.WriteString("- (inventory truncated)\n")
			break
		}
		b.WriteString(line.String())
	}
	if len(inv.Agents) > 0 && b.Len() < maxInvChars {
		names := inv.Agents
		if len(names) > 40 {
			names = names[:40]
		}
		line := "existingAgents: " + strings.Join(names, ", ") + "\n"
		if b.Len()+len(line) <= maxInvChars {
			b.WriteString(line)
		}
	}
	return b.String()
}

func redactDraft(d AgentDraft) AgentDraft {
	out := d
	if len(d.NewMCPServers) > 0 {
		out.NewMCPServers = make([]NewMCPServerDraft, len(d.NewMCPServers))
		for i, s := range d.NewMCPServers {
			sc := s
			if len(s.Headers) > 0 {
				sc.Headers = make([]MCPHeaderDraft, len(s.Headers))
				for j, h := range s.Headers {
					if h.Secret {
						h.Value = ""
					}
					sc.Headers[j] = h
				}
			}
			out.NewMCPServers[i] = sc
		}
	}
	return out
}

// ParseAgentDraft extracts a JSON object from raw and sanitizes it against inv.
func ParseAgentDraft(raw string, inv Inventory) (*AgentDraft, []string, error) {
	jsonText, ok := extractJSONObject(raw)
	if !ok {
		return nil, nil, ErrBadGenReply
	}
	var d AgentDraft
	if err := json.Unmarshal([]byte(jsonText), &d); err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrBadGenReply, err)
	}
	warnings := sanitizeDraft(&d, inv)
	return &d, warnings, nil
}

func extractJSONObject(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	// Strip markdown fences if the model included them despite instructions.
	if strings.HasPrefix(s, "```") {
		if nl := strings.IndexByte(s, '\n'); nl >= 0 {
			s = s[nl+1:]
		}
		if end := strings.LastIndex(s, "```"); end >= 0 {
			s = s[:end]
		}
		s = strings.TrimSpace(s)
	}
	start := strings.IndexByte(s, '{')
	if start < 0 {
		return "", false
	}
	depth := 0
	inStr := false
	escaped := false
	for i := start; i < len(s); i++ {
		c := s[i]
		if inStr {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inStr = false
			}
			continue
		}
		switch c {
		case '"':
			inStr = true
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return s[start : i+1], true
			}
		}
	}
	return "", false
}

var (
	reNonDNS   = regexp.MustCompile(`[^a-z0-9-]+`)
	reMultiHyp = regexp.MustCompile(`-+`)
	reDNSLabel = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`)
)

func toDNSLabel(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = reNonDNS.ReplaceAllString(s, "-")
	s = reMultiHyp.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 63 {
		s = strings.TrimRight(s[:63], "-")
	}
	return s
}

func freeAgentName(base string, taken []string) (string, bool) {
	if !slices.Contains(taken, base) {
		return base, false
	}
	for n := 2; n <= 99; n++ {
		suffix := fmt.Sprintf("-%d", n)
		stem := base
		if len(stem) > 63-len(suffix) {
			stem = strings.TrimRight(stem[:63-len(suffix)], "-")
		}
		cand := stem + suffix
		if !slices.Contains(taken, cand) {
			return cand, true
		}
	}
	return base, true
}

func preferredHarness(list []HarnessInfo) string {
	for _, pref := range []string{"claude", "k8s-agent"} {
		for _, h := range list {
			if h.Name == pref {
				return h.Name
			}
		}
	}
	if len(list) > 0 {
		return list[0].Name
	}
	return ""
}

func preferredModel(list []string) string {
	if slices.Contains(list, "default-model-config") {
		return "default-model-config"
	}
	if len(list) > 0 {
		return list[0]
	}
	return ""
}

func normalizeOrigin(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	if u.Host == "" {
		return "", false
	}
	host := strings.ToLower(u.Host)
	return scheme + "://" + host, true
}

func sanitizeDraft(d *AgentDraft, inv Inventory) []string {
	var warnings []string

	d.Summary = strings.TrimSpace(d.Summary)
	d.Description = strings.TrimSpace(d.Description)
	d.SystemPrompt = strings.TrimSpace(d.SystemPrompt)

	// Name
	name := toDNSLabel(d.Name)
	if name == "" {
		name = "new-agent"
	}
	if renamed, collided := freeAgentName(name, inv.Agents); collided {
		warnings = append(warnings, fmt.Sprintf("Agent name %q already exists; suggested %q instead.", name, renamed))
		name = renamed
	}
	d.Name = name

	// Harness
	harnessNames := make([]string, len(inv.Harnesses))
	for i, h := range inv.Harnesses {
		harnessNames[i] = h.Name
	}
	if len(harnessNames) > 0 && !slices.Contains(harnessNames, d.Harness) {
		prev := d.Harness
		d.Harness = preferredHarness(inv.Harnesses)
		if prev != "" {
			warnings = append(warnings, fmt.Sprintf("Harness %q was not found; switched to %q.", prev, d.Harness))
		}
	}

	// ModelConfig
	if len(inv.ModelConfigs) > 0 && !slices.Contains(inv.ModelConfigs, d.ModelConfig) {
		prev := d.ModelConfig
		d.ModelConfig = preferredModel(inv.ModelConfigs)
		if prev != "" {
			warnings = append(warnings, fmt.Sprintf("Model config %q was not found; switched to %q.", prev, d.ModelConfig))
		}
	}

	// Build lookup maps for existing inventory.
	existingTools := map[string][]string{}
	for _, s := range inv.ToolServers {
		names := make([]string, 0, len(s.Tools))
		for _, t := range s.Tools {
			names = append(names, t.Name)
		}
		existingTools[s.Name] = names
	}
	existingPolicies := map[string]bool{}
	for _, p := range inv.EgressPolicies {
		existingPolicies[p.Name] = true
	}

	// New MCP servers
	hasSecrets := false
	seenNewSrv := map[string]bool{}
	var cleanNewSrvs []NewMCPServerDraft
	reusedExisting := map[string]bool{}
	for _, s := range d.NewMCPServers {
		sn := toDNSLabel(s.Name)
		if sn == "" {
			warnings = append(warnings, "Dropped a proposed MCP server with an invalid name.")
			continue
		}
		if seenNewSrv[sn] {
			continue
		}
		if _, exists := existingTools[sn]; exists {
			warnings = append(warnings, fmt.Sprintf("MCP server %q already exists; will reuse it instead of creating a new one.", sn))
			reusedExisting[sn] = true
			continue
		}
		u, err := url.Parse(strings.TrimSpace(s.URL))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			warnings = append(warnings, fmt.Sprintf("Dropped proposed MCP server %q: invalid URL %q.", sn, s.URL))
			continue
		}
		proto := strings.ToUpper(strings.TrimSpace(s.Protocol))
		if proto != "SSE" {
			proto = "STREAMABLE_HTTP"
		}
		desc := strings.TrimSpace(s.Description)
		if desc == "" {
			desc = "MCP server " + sn
		}
		var headers []MCPHeaderDraft
		seenHdr := map[string]bool{}
		for _, h := range s.Headers {
			hn := strings.TrimSpace(h.Name)
			if hn == "" || seenHdr[strings.ToLower(hn)] {
				continue
			}
			seenHdr[strings.ToLower(hn)] = true
			if h.Secret {
				h.Value = "" // never accept or forward secret values from the model
				hasSecrets = true
			}
			headers = append(headers, MCPHeaderDraft{Name: hn, Value: h.Value, Secret: h.Secret})
		}
		seenNewSrv[sn] = true
		cleanNewSrvs = append(cleanNewSrvs, NewMCPServerDraft{
			Name:        sn,
			Description: desc,
			URL:         strings.TrimSpace(s.URL),
			Protocol:    proto,
			Headers:     headers,
		})
	}
	d.NewMCPServers = cleanNewSrvs

	// MCP bindings (deduplicated; Claude/Codex harnesses reject duplicate server bindings).
	seenBind := map[string]bool{}
	var cleanBinds []MCPBindingDraft
	for _, b := range d.MCPBindings {
		sn := strings.TrimSpace(b.Server)
		if sn == "" {
			continue
		}
		normNew := toDNSLabel(sn)
		_, isExisting := existingTools[sn]
		if !isExisting && seenNewSrv[normNew] {
			sn = normNew
		} else if !isExisting && reusedExisting[normNew] {
			sn = normNew
			isExisting = true
		} else if !isExisting {
			warnings = append(warnings, fmt.Sprintf("Dropped unknown MCP server binding %q.", sn))
			continue
		}
		if seenBind[sn] {
			warnings = append(warnings, fmt.Sprintf("Removed duplicate MCP binding for %q.", sn))
			continue
		}
		seenBind[sn] = true
		var tools []string
		if isExisting && len(b.Tools) > 0 && len(existingTools[sn]) > 0 {
			known := existingTools[sn]
			for _, t := range b.Tools {
				if slices.Contains(known, t) && !slices.Contains(tools, t) {
					tools = append(tools, t)
				}
			}
			if len(tools) == 0 {
				warnings = append(warnings, fmt.Sprintf("None of the suggested tools for %q matched discovered tools; exposing all tools instead.", sn))
			}
		} else if len(b.Tools) > 0 && !isExisting {
			// New servers have no discovered tools yet.
			tools = nil
		}
		cleanBinds = append(cleanBinds, MCPBindingDraft{Server: sn, Tools: tools, RequireApproval: b.RequireApproval})
	}
	// Ensure every proposed new MCP server is bound, and every reused collision server is bound.
	for _, s := range d.NewMCPServers {
		if !seenBind[s.Name] {
			seenBind[s.Name] = true
			cleanBinds = append(cleanBinds, MCPBindingDraft{Server: s.Name})
		}
	}
	for sn := range reusedExisting {
		if !seenBind[sn] {
			seenBind[sn] = true
			cleanBinds = append(cleanBinds, MCPBindingDraft{Server: sn})
		}
	}
	d.MCPBindings = cleanBinds

	// Existing egress policies
	var cleanExistingPol []string
	for _, p := range d.ExistingEgressPolicies {
		p = strings.TrimSpace(p)
		if p == "" || slices.Contains(cleanExistingPol, p) {
			continue
		}
		if !existingPolicies[p] {
			warnings = append(warnings, fmt.Sprintf("Dropped unknown existing egress policy %q.", p))
			continue
		}
		cleanExistingPol = append(cleanExistingPol, p)
	}
	d.ExistingEgressPolicies = cleanExistingPol

	// New egress policy
	if d.NewEgressPolicy != nil {
		pn := strings.TrimSpace(d.NewEgressPolicy.Name)
		if pn != "" {
			pn = toDNSLabel(pn)
			if !reDNSLabel.MatchString(pn) {
				pn = ""
			}
		}
		seenOrigin := map[string]bool{}
		var cleanDests []EgressDestinationDraft
		for _, dest := range d.NewEgressPolicy.Destinations {
			origin, ok := normalizeOrigin(dest.Origin)
			if !ok {
				warnings = append(warnings, fmt.Sprintf("Dropped invalid egress origin %q.", dest.Origin))
				continue
			}
			if seenOrigin[origin] {
				continue
			}
			seenOrigin[origin] = true
			if strings.Contains(origin, "*") {
				if len(dest.Rules) > 0 {
					warnings = append(warnings, fmt.Sprintf("Removed credential rules from wildcard origin %q (not allowed by kagent).", origin))
				}
				cleanDests = append(cleanDests, EgressDestinationDraft{Origin: origin})
				continue
			}
			var cleanRules []EgressRuleDraft
			seenRuleHdr := map[string]bool{}
			for _, r := range dest.Rules {
				hdr := strings.TrimSpace(r.Header)
				if hdr == "" || seenRuleHdr[strings.ToLower(hdr)] {
					continue
				}
				seenRuleHdr[strings.ToLower(hdr)] = true
				prefix := r.Prefix
				if prefix == "Bearer" || prefix == "Basic" || prefix == "Token" {
					prefix += " "
				}
				cred := strings.ToLower(strings.TrimSpace(r.Credential))
				switch cred {
				case "manual":
					if !inv.ManualSecrets {
						cred = "secret"
						warnings = append(warnings, fmt.Sprintf("Switched egress rule %s on %s from manual value to Existing Secret (server has no Kubernetes API access).", hdr, origin))
					} else {
						hasSecrets = true
					}
				case "secret", "provider", "jwt":
				default:
					if inv.ManualSecrets {
						cred = "manual"
						hasSecrets = true
					} else {
						cred = "secret"
					}
				}
				exp := r.Expiration
				if exp != 0 && (exp < 300 || exp > 3600) {
					exp = 0
				}
				cleanRules = append(cleanRules, EgressRuleDraft{
					Header:       hdr,
					Prefix:       prefix,
					Credential:   cred,
					SecretName:   strings.TrimSpace(r.SecretName),
					SecretKey:    strings.TrimSpace(r.SecretKey),
					ProviderName: strings.TrimSpace(r.ProviderName),
					ProviderPath: strings.TrimSpace(r.ProviderPath),
					Audiences:    r.Audiences,
					Expiration:   exp,
					Note:         strings.TrimSpace(r.Note),
				})
			}
			cleanDests = append(cleanDests, EgressDestinationDraft{Origin: origin, Rules: cleanRules})
		}
		if len(cleanDests) == 0 {
			d.NewEgressPolicy = nil
		} else {
			d.NewEgressPolicy = &NewEgressPolicyDraft{Name: pn, Destinations: cleanDests}
		}
	}

	if hasSecrets {
		warnings = append(warnings, "Remember to enter any credential values before clicking Create agent.")
	}
	return warnings
}
