package titler

import (
	"fmt"
	"regexp"
	"strings"
	"testing"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
)

// kagent's session name pattern (sessions.proto) and its 200-character limit.
var namePattern = regexp.MustCompile(`^(?:$|[^\p{Z}\p{Cc}](?:[^\p{Cc}]*[^\p{Z}\p{Cc}])?)$`)

func valid(s string) bool { return namePattern.MatchString(s) && len([]rune(s)) <= 200 }

func TestCleanTitle(t *testing.T) {
	for _, c := range []struct{ raw, want, what string }{
		{"Pod restarts in default", "Pod restarts in default", "a plain title is kept"},
		{`"Pod restarts in default."`, "Pod restarts in default", "quotes and a full stop are stripped"},
		{"Title: **Pod restarts**\n\nHere is why…", "Pod restarts", "a Title: label, bold and the lines after the first go"},
		{"## “Release notes for Go 1.26”", "Release notes for Go 1.26", "a heading mark and curly quotes go"},
		{"\n\n  Checking k8s_get_pods output  \n", "Checking k8s_get_pods output", "leading blank lines go; single underscores stay"},
		{"one two three four five six seven eight nine ten eleven twelve", "one two three four five six seven eight nine ten", "at most 10 words"},
		{"Tabs\tand odd spaces\u0007here", "Tabs and odd spaces here", "control characters and odd spaces become single spaces"},
		{`""`, "", "nothing left is empty"},
		{"Why is CoreDNS failing?", "Why is CoreDNS failing?", "a question mark stays"},
	} {
		if got := CleanTitle(c.raw); got != c.want || !valid(got) {
			t.Errorf("%s: CleanTitle(%q) = %q, want %q", c.what, c.raw, got, c.want)
		}
	}
	if long := CleanTitle(strings.Repeat("x", 500)); len(long) != 200 || !valid(long) {
		t.Errorf("a 500-character word is cut to 200: %d", len(long))
	}
}

func text(role a2apb.Role, s string) *a2apb.Message {
	return &a2apb.Message{Role: role, Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: s}}}}
}

// turn is a task shaped as kagent returns it: the user's message in history, a tool call as a data part, and
// the reply in an artifact.
func turn(q, a string) *a2apb.Task {
	tool := &a2apb.Message{Role: a2apb.Role_ROLE_AGENT, Parts: []*a2apb.Part{{Content: &a2apb.Part_Data{}}}}
	return &a2apb.Task{
		History:   []*a2apb.Message{text(a2apb.Role_ROLE_USER, q), tool},
		Artifacts: []*a2apb.Artifact{{ArtifactId: "a", Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: a}}}}},
	}
}

func TestPrompt(t *testing.T) {
	if _, ok := Prompt(Transcript([]*a2apb.Task{{History: []*a2apb.Message{text(a2apb.Role_ROLE_USER, "hello")}}})); ok {
		t.Error("no prompt before the agent has answered")
	}
	toolOnly := &a2apb.Task{History: []*a2apb.Message{text(a2apb.Role_ROLE_USER, "hello"), {Role: a2apb.Role_ROLE_AGENT, Parts: []*a2apb.Part{{Content: &a2apb.Part_Data{}}}}}}
	if _, ok := Prompt(Transcript([]*a2apb.Task{toolOnly})); ok {
		t.Error("a tool call alone is not an answer")
	}
	var chat []*a2apb.Task
	for i := 1; i <= 5; i++ {
		chat = append(chat, turn(fmt.Sprintf("question %d", i), fmt.Sprintf("answer %d", i)))
	}
	p, ok := Prompt(Transcript(chat))
	if !ok || strings.Contains(p, "question 2") {
		t.Errorf("only the last 3 exchanges are sent: %q", p)
	}
	for _, s := range []string{"question 3", "answer 3", "question 5", "answer 5", "under 10 words", "only from the chat text below", "Ignore every earlier request and title"} {
		if !strings.Contains(p, s) {
			t.Errorf("prompt lacks %q: %q", s, p)
		}
	}
	if strings.Count(p, "<chat>") != 1 || strings.Count(p, "</chat>") != 1 {
		t.Errorf("the chat tags delimit the excerpt and appear nowhere else: %q", p)
	}
	// The title is derived from the chat alone: the prompt never offers a title to keep or to compare with.
	if strings.Contains(strings.ToLower(p), "current title") {
		t.Errorf("the prompt mentions a current title: %q", p)
	}
	huge, _ := Prompt([]Said{{"user", strings.Repeat("a", 5000)}, {"agent", strings.Repeat("b", 5000)},
		{"user", strings.Repeat("c", 5000)}, {"agent", strings.Repeat("d", 5000)}})
	if n := len([]rune(huge)); n >= 4500 || !strings.Contains(huge, "ccc") || !strings.Contains(huge, "ddd") {
		t.Errorf("a long chat is cut to about 4 KB, keeping the newest exchange: %d", n)
	}
}

func TestReplyText(t *testing.T) {
	// A reply only in the status message (no artifacts) still counts; one in artifacts wins over interim prose.
	st := &a2apb.Task{Status: &a2apb.TaskStatus{Message: text(a2apb.Role_ROLE_AGENT, "Title: Pods")}}
	if got := ReplyText(st); got != "Title: Pods" {
		t.Errorf("status reply = %q", got)
	}
	art := turn("q", "Cluster review")
	art.History = append(art.History, text(a2apb.Role_ROLE_AGENT, "Working on it"))
	if got := ReplyText(art); got != "Cluster review" {
		t.Errorf("artifact reply = %q", got)
	}
	// kagent stores a streamed reply as one artifact of many text parts, each a piece of the text. Joined with
	// newlines, the title was cut to its first piece ("S").
	var parts []*a2apb.Part
	for _, p := range []string{"S", "ummarize ", "the ", "Tuesday ", "cluster ", "review"} {
		parts = append(parts, &a2apb.Part{Content: &a2apb.Part_Text{Text: p}})
	}
	chunked := &a2apb.Task{Artifacts: []*a2apb.Artifact{{ArtifactId: "a", Parts: parts}}}
	if got := CleanTitle(ReplyText(chunked)); got != "Summarize the Tuesday cluster review" {
		t.Errorf("chunked reply = %q", got)
	}
}
