package grpcproxy

// Method is one controller RPC the PWA may call. Verb and Resource say what it does in Kubernetes RBAC
// terms (group api.kagent.dev), so a future Authorizer can ask a SubjectAccessReview
// "may <user> <verb> <resource>?" without another table. Resources that are not Kubernetes objects
// (sessions and scheduled runs live in the controller's database) still get a resource name here.
type Method struct {
	Verb      string // get, list, create, update, delete
	Resource  string // agents, agenttemplates, sessions, scheduledruns, remotemcpservers, egresspolicies, ...
	Streaming bool   // server-streaming: no write deadline, not buffered
}

const (
	kagent = "/kagent.api.v1."
	a2a    = "/lf.a2a.v1.A2AService/"
)

// Methods is the allowlist. Anything else under /api is refused before it reaches the controller:
// runtime-only services (task store, memory, bootstrap, agent identity), reflection, health, and admin
// surfaces the phone UI does not offer (Substrate, sandboxes, changing harnesses or model configs).
var Methods = map[string]Method{
	kagent + "SystemService/GetVersion":     {"get", "version", false},
	kagent + "SystemService/GetCurrentUser": {"get", "users", false},

	kagent + "AgentService/ListAgents":  {"list", "agents", false},
	kagent + "AgentService/GetAgent":    {"get", "agents", false},
	kagent + "AgentService/UpdateAgent": {"update", "agents", false},
	kagent + "AgentService/DeleteAgent": {"delete", "agents", false}, // created through POST /api/v1/agents

	kagent + "AgentTemplateService/ListAgentTemplates":  {"list", "agenttemplates", false},
	kagent + "AgentTemplateService/GetAgentTemplate":    {"get", "agenttemplates", false},
	kagent + "AgentTemplateService/CreateAgentTemplate": {"create", "agenttemplates", false},
	kagent + "AgentTemplateService/DeleteAgentTemplate": {"delete", "agenttemplates", false},
	kagent + "AgentTemplateService/UpdateAgentTemplate": {"update", "agenttemplates", false},

	kagent + "SessionService/CreateSession":     {"create", "sessions", false},
	kagent + "SessionService/GetSession":        {"get", "sessions", false},
	kagent + "SessionService/ListSessions":      {"list", "sessions", false},
	kagent + "SessionService/UpdateSessionName": {"update", "sessions", false},
	kagent + "SessionService/DeleteSession":     {"delete", "sessions", false},
	// Moves a chat to its agent's latest revision (kagent's own policy: AccessUpdate). One unary call the controller
	// bounds at 2 minutes; the browser gives it 150 s. RevertSession stays off: the UI does not offer it.
	kagent + "SessionService/UpgradeSession": {"update", "sessions", false},

	kagent + "ScheduledRunService/CreateScheduledRun":         {"create", "scheduledruns", false},
	kagent + "ScheduledRunService/GetScheduledRun":            {"get", "scheduledruns", false},
	kagent + "ScheduledRunService/ListScheduledRuns":          {"list", "scheduledruns", false},
	kagent + "ScheduledRunService/UpdateScheduledRun":         {"update", "scheduledruns", false},
	kagent + "ScheduledRunService/DeleteScheduledRun":         {"delete", "scheduledruns", false},
	kagent + "ScheduledRunService/TriggerScheduledRun":        {"create", "scheduledruns/executions", false},
	kagent + "ScheduledRunService/GetScheduledRunExecution":   {"get", "scheduledruns/executions", false},
	kagent + "ScheduledRunService/ListScheduledRunExecutions": {"list", "scheduledruns/executions", false},

	kagent + "ToolService/ListTools":           {"list", "tools", false},
	kagent + "ToolService/ListToolServers":     {"list", "remotemcpservers", false},
	kagent + "ToolService/CreateToolServer":    {"create", "remotemcpservers", false},
	kagent + "ToolService/DeleteToolServer":    {"delete", "remotemcpservers", false},
	kagent + "ToolService/ListToolServerTypes": {"list", "toolservertypes", false},

	kagent + "EgressPolicyService/ListEgressPolicies": {"list", "egresspolicies", false},
	kagent + "EgressPolicyService/GetEgressPolicy":    {"get", "egresspolicies", false},
	kagent + "EgressPolicyService/CreateEgressPolicy": {"create", "egresspolicies", false},
	kagent + "EgressPolicyService/UpdateEgressPolicy": {"update", "egresspolicies", false},
	kagent + "EgressPolicyService/DeleteEgressPolicy": {"delete", "egresspolicies", false},

	kagent + "HarnessService/ListHarnesses":  {"list", "harnesses", false},
	kagent + "ModelService/ListModelConfigs": {"list", "modelconfigs", false},

	// Chat. The tenant ("namespace/agent") and contextId (the session id) are inside the message.
	a2a + "SendMessage":          {"create", "agents/invoke", false},
	a2a + "SendStreamingMessage": {"create", "agents/invoke", true},
	a2a + "SubscribeToTask":      {"get", "agents/tasks", true},
	a2a + "GetTask":              {"get", "agents/tasks", false},
	a2a + "ListTasks":            {"list", "agents/tasks", false},
	a2a + "CancelTask":           {"update", "agents/tasks", false},
}
