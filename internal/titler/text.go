package titler

import (
	"regexp"
	"strings"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
)

// The words of a title: what the titler agent is asked and how its reply becomes a session name.

const (
	// MaxWords is the most words a title keeps.
	MaxWords = 10
	// maxChars is kagent's limit on a session name.
	maxChars = 200
	// exchanges is how many of a chat's latest exchanges (a message and its answer) are sent.
	exchanges = 3
	// Each message is cut to messageChars characters, and the whole excerpt to excerptChars.
	messageChars = 800
	excerptChars = 4000
)

// Said is one message's text: role "user" or "agent".
type Said struct{ Role, Text string }

// Transcript is what a chat's turns said, oldest first: in each turn the user's text (its USER history
// messages), then the agent's: the turn's artifacts if they hold text (where a finished reply lives), else its
// AGENT history messages. Only text parts count, so tool calls, results and the runtime's control-plane data
// parts are left out, as the UI does not render them as prose either.
func Transcript(tasks []*a2apb.Task) []Said {
	var out []Said
	for _, t := range tasks {
		for _, m := range t.GetHistory() {
			if m.GetRole() == a2apb.Role_ROLE_USER {
				if s := partsText(m.GetParts()); s != "" {
					out = append(out, Said{"user", s})
				}
			}
		}
		var art []string
		for _, a := range t.GetArtifacts() {
			if s := partsText(a.GetParts()); s != "" {
				art = append(art, s)
			}
		}
		if len(art) > 0 {
			out = append(out, Said{"agent", strings.Join(art, "\n")})
			continue
		}
		for _, m := range t.GetHistory() {
			if m.GetRole() == a2apb.Role_ROLE_AGENT {
				if s := partsText(m.GetParts()); s != "" {
					out = append(out, Said{"agent", s})
				}
			}
		}
		if m := t.GetStatus().GetMessage(); len(art) == 0 && m.GetRole() == a2apb.Role_ROLE_AGENT && !inHistory(t, m) {
			if s := partsText(m.GetParts()); s != "" {
				out = append(out, Said{"agent", s})
			}
		}
	}
	return out
}

func inHistory(t *a2apb.Task, m *a2apb.Message) bool {
	for _, h := range t.GetHistory() {
		if h.GetMessageId() != "" && h.GetMessageId() == m.GetMessageId() {
			return true
		}
	}
	return false
}

// ReplyText is the text of a finished turn's answer: the agent text its transcript ends with.
func ReplyText(tasks ...*a2apb.Task) string {
	said := Transcript(tasks)
	for i := len(said) - 1; i >= 0; i-- {
		if said[i].Role == "agent" {
			return said[i].Text
		}
	}
	return ""
}

func partsText(parts []*a2apb.Part) string {
	// Concatenated, not one per line: a streamed reply is stored as many text parts, each a piece of the
	// text (as the vendored client's textOf reads them).
	var b strings.Builder
	for _, p := range parts {
		b.WriteString(p.GetText())
	}
	return strings.TrimSpace(b.String())
}

func cut(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n-1]) + "…"
	}
	return s
}

func runeLen(s string) int { return len([]rune(s)) }

// Prompt is what the titler is asked: the chat's last exchanges (text only), and nothing else. ok is false while
// the agent has said nothing yet, since there is nothing to title.
//
// The chat's current title is deliberately left out: asked to keep it or change it, the model answered the
// question ("Current title still fits, but the chat has moved from…") and that became the title. The titler's own
// chat is reused across turns, so the prompt also tells it to disregard what it was asked and answered before.
func Prompt(said []Said) (prompt string, ok bool) {
	var users []int
	agent := false
	for i, s := range said {
		if s.Role == "user" {
			users = append(users, i)
		} else {
			agent = true
		}
	}
	if !agent {
		return "", false
	}
	from := 0
	if len(users) > exchanges {
		from = users[len(users)-exchanges]
	}
	var lines []string
	for _, s := range said[from:] {
		who := "Agent"
		if s.Role == "user" {
			who = "User"
		}
		lines = append(lines, who+": "+cut(s.Text, messageChars))
	}
	// Over budget, the oldest go first; the newest exchange always stays.
	for len(lines) > 2 && runeLen(strings.Join(lines, "\n\n")) > excerptChars {
		lines = lines[1:]
	}
	head := []string{
		"Title the chat below in under 10 words. Reply with the title only: one line, no quotes, no full stop.",
		"Derive the title only from the chat text below: a short noun phrase naming what that chat is about.",
		"Ignore every earlier request and title in this conversation; each is for a different moment or a different chat.",
		"Never comment on the title, compare it with another one, or explain your choice.",
	}
	return strings.Join(append(head, "", "<chat>", cut(strings.Join(lines, "\n\n"), excerptChars), "</chat>"), "\n"), true
}

var (
	reLead   = regexp.MustCompile(`(?i)^(?:#+|[-*>]\s|title\s*:)\s*`)
	reMarks  = regexp.MustCompile("\\*\\*|__|[*`]")
	reQuotes = regexp.MustCompile(`^["'“”‘’«»]+|["'“”‘’«»]+$`)
	reCtl    = regexp.MustCompile(`\p{Cc}`)
	reSpace  = regexp.MustCompile(`[\s\p{Z}]+`)
	reStop   = regexp.MustCompile(`[.,;:]+$`)
	reEnds   = regexp.MustCompile(`^[\s\p{Z}]+|[\s\p{Z}]+$`)
)

// CleanTitle turns the model's reply into a session name: its first line without markdown, quotes, a "Title:"
// label or a final full stop, at most MaxWords words and 200 characters, with no control characters and no space
// at either end (kagent's name pattern). Empty when nothing is left.
func CleanTitle(raw string) string {
	t := ""
	for _, l := range regexp.MustCompile(`\r?\n`).Split(raw, -1) {
		if l = strings.TrimSpace(l); l != "" {
			t = l
			break
		}
	}
	for prev := "\x00"; prev != t; {
		prev = t
		t = reMarks.ReplaceAllString(reLead.ReplaceAllString(t, ""), "")
		t = strings.TrimSpace(reQuotes.ReplaceAllString(t, ""))
	}
	t = strings.TrimSpace(reSpace.ReplaceAllString(reCtl.ReplaceAllString(t, " "), " "))
	words := strings.Split(t, " ")
	if len(words) > MaxWords {
		words = words[:MaxWords]
	}
	t = reStop.ReplaceAllString(strings.Join(words, " "), "")
	if r := []rune(t); len(r) > maxChars {
		t = string(r[:maxChars])
	}
	return reEnds.ReplaceAllString(t, "")
}
