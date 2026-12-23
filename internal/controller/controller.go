// Package controller is the server's own gRPC client to the kagent controller, for work the server does itself
// (chat titles, creating agents). The browser's calls go through grpcproxy instead.
//
// Every call is made as one user: kagent keeps sessions, turns and names per owner, so a client is bound to a
// user (As) and asserts them on each call with upstream.Asserter. There is no ambient identity: in insecure mode
// the controller files a call without X-User-Id under admin@kagent.dev, which owns real chats, so a user with no
// id is refused before anything is sent.
package controller

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"
	"time"

	a2apb "github.com/a2aproject/a2a-go/v2/a2apb/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"

	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
	"github.com/spirilis/kagent-pwa/internal/identity"
	"github.com/spirilis/kagent-pwa/internal/upstream"
)

// ErrNoUser is a call for a user the controller could not tell apart from nobody.
var ErrNoUser = errors.New("controller: no user id to assert")

// A2AVersion is the protocol version the A2A gateway requires on every A2A call.
const A2AVersion = "1.0"

// Client holds the connection. It makes no calls itself; see As.
type Client struct {
	conn      *grpc.ClientConn
	sessions  apiv1.SessionServiceClient
	agents    apiv1.AgentServiceClient
	policies  apiv1.EgressPolicyServiceClient
	tools     apiv1.ToolServiceClient
	harnesses apiv1.HarnessServiceClient
	models    apiv1.ModelServiceClient
	a2a       a2apb.A2AServiceClient
	assert    *upstream.Asserter
}

// New connects to the controller at target (http://host:port; its port serves native gRPC over cleartext
// HTTP/2). The connection is lazy: nothing is dialled until the first call.
func New(target string, assert *upstream.Asserter) (*Client, error) {
	u, err := url.Parse(target)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, fmt.Errorf("controller: url must be http(s)://host:port, not %q", target)
	}
	if u.Scheme == "https" {
		return nil, fmt.Errorf("controller: the server's own calls need a plain-text controller URL (got %q)", target)
	}
	conn, err := grpc.NewClient(u.Host, grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.MaxCallRecvMsgSize(16<<20)))
	if err != nil {
		return nil, err
	}
	return &Client{conn: conn, sessions: apiv1.NewSessionServiceClient(conn),
		agents: apiv1.NewAgentServiceClient(conn), policies: apiv1.NewEgressPolicyServiceClient(conn),
		tools: apiv1.NewToolServiceClient(conn), harnesses: apiv1.NewHarnessServiceClient(conn),
		models: apiv1.NewModelServiceClient(conn), a2a: a2apb.NewA2AServiceClient(conn), assert: assert}, nil
}

// Close closes the connection.
func (c *Client) Close() error { return c.conn.Close() }

// User is the client bound to one user. Every call asserts them.
type User struct {
	c  *Client
	u  identity.User
	id string
}

// As binds the client to u. ErrNoUser when the controller would not know who u is.
func (c *Client) As(u identity.User) (*User, error) {
	id := c.assert.UserID(u)
	if strings.TrimSpace(id) == "" || (c.assert.Mode != upstream.ModeInsecure && (u.Issuer == "" || u.Subject == "")) {
		return nil, ErrNoUser
	}
	return &User{c: c, u: u, id: id}, nil
}

// ID is the id the controller files this user's chats under.
func (u *User) ID() string { return u.id }

func (u *User) ctx(ctx context.Context, a2a bool) (context.Context, error) {
	if u == nil || u.id == "" {
		return nil, ErrNoUser
	}
	k, v, err := u.c.assert.Header(u.u)
	if err != nil {
		return nil, err
	}
	kv := []string{strings.ToLower(k), v}
	if a2a {
		kv = append(kv, "a2a-version", A2AVersion)
	}
	return metadata.NewOutgoingContext(ctx, metadata.Pairs(kv...)), nil
}

// Ref names an agent.
type Ref struct{ Namespace, Name string }

// Tenant is how A2A calls name the agent.
func (r Ref) Tenant() string { return r.Namespace + "/" + r.Name }

// GetSession reads one of the user's chats; kagent answers NotFound for anyone else's.
func (u *User) GetSession(ctx context.Context, id string) (*apiv1.Session, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.sessions.GetSession(ctx, &apiv1.GetSessionRequest{SessionId: id})
	if err != nil {
		return nil, err
	}
	return r.GetSession(), nil
}

// ListSessions is all of the user's chats with agent, oldest first (never all_creators).
func (u *User) ListSessions(ctx context.Context, agent Ref) ([]*apiv1.Session, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	var out []*apiv1.Session
	token := ""
	for range 50 { // 5000 chats with one agent is far past anything a titler holds
		r, err := u.c.sessions.ListSessions(ctx, &apiv1.ListSessionsRequest{
			Agent: &apiv1.ResourceReference{Namespace: agent.Namespace, Name: agent.Name},
			Page:  &apiv1.PageRequest{Limit: 100, PageToken: token},
		})
		if err != nil {
			return nil, err
		}
		out = append(out, r.GetSessions()...)
		if token = r.GetPage().GetNextPageToken(); token == "" {
			return out, nil
		}
	}
	return out, nil
}

// CreateSession starts a chat with agent; requestID makes a retry idempotent.
func (u *User) CreateSession(ctx context.Context, agent Ref, name, requestID string) (*apiv1.Session, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.sessions.CreateSession(ctx, &apiv1.CreateSessionRequest{
		Agent: &apiv1.ResourceReference{Namespace: agent.Namespace, Name: agent.Name}, Name: name, RequestId: requestID,
	})
	if err != nil {
		return nil, err
	}
	return r.GetSession(), nil
}

// DeleteSession deletes one of the user's chats.
func (u *User) DeleteSession(ctx context.Context, id string) error {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return err
	}
	_, err = u.c.sessions.DeleteSession(ctx, &apiv1.DeleteSessionRequest{SessionId: id})
	return err
}

// Rename sets one of the user's chats' name.
func (u *User) Rename(ctx context.Context, id, name string) error {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return err
	}
	_, err = u.c.sessions.UpdateSessionName(ctx, &apiv1.UpdateSessionNameRequest{SessionId: id, Name: name})
	return err
}

// ListTasks is a chat's turns, oldest first. With history false, only their ids and states (to count turns).
func (u *User) ListTasks(ctx context.Context, agent Ref, chat string, history bool) ([]*a2apb.Task, error) {
	ctx, err := u.ctx(ctx, true)
	if err != nil {
		return nil, err
	}
	var out []*a2apb.Task
	token := ""
	size := int32(100)
	for range 50 {
		req := &a2apb.ListTasksRequest{Tenant: agent.Tenant(), ContextId: chat, PageSize: &size, PageToken: token}
		if history {
			req.IncludeArtifacts = ptr(true)
		} else {
			req.HistoryLength = ptr(int32(0))
			req.IncludeArtifacts = ptr(false)
		}
		r, err := u.c.a2a.ListTasks(ctx, req)
		if err != nil {
			return nil, err
		}
		out = append(out, r.GetTasks()...)
		if next := r.GetNextPageToken(); next == "" || next == token {
			return out, nil
		} else {
			token = next
		}
	}
	return out, nil
}

// Send runs one turn in chat and waits for it (a unary SendMessage blocks until the turn ends). messageID must
// be new to the chat: kagent answers a messageId it already holds by replaying that old turn.
func (u *User) Send(ctx context.Context, agent Ref, chat, messageID, text string) (*a2apb.SendMessageResponse, error) {
	ctx, err := u.ctx(ctx, true)
	if err != nil {
		return nil, err
	}
	return u.c.a2a.SendMessage(ctx, &a2apb.SendMessageRequest{
		Tenant: agent.Tenant(),
		Message: &a2apb.Message{
			MessageId: messageID, ContextId: chat, Role: a2apb.Role_ROLE_USER,
			Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: text}}},
		},
	})
}

// SendStream runs one turn in chat using SendStreamingMessage, passing each frame to onFrame as it arrives.
// If ctx ends while a task is in flight, it sends a best-effort CancelTask before returning the error.
func (u *User) SendStream(ctx context.Context, agent Ref, chat, messageID, text string, onFrame func(*a2apb.StreamResponse)) (*a2apb.Task, error) {
	outCtx, err := u.ctx(ctx, true)
	if err != nil {
		return nil, err
	}
	stream, err := u.c.a2a.SendStreamingMessage(outCtx, &a2apb.SendMessageRequest{
		Tenant: agent.Tenant(),
		Message: &a2apb.Message{
			MessageId: messageID, ContextId: chat, Role: a2apb.Role_ROLE_USER,
			Parts: []*a2apb.Part{{Content: &a2apb.Part_Text{Text: text}}},
		},
	})
	if err != nil {
		return nil, err
	}
	var taskID string
	var lastTask *a2apb.Task
	for {
		resp, err := stream.Recv()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			if ctx.Err() != nil && taskID != "" {
				cctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				if mctx, merr := u.ctx(cctx, true); merr == nil {
					_, _ = u.c.a2a.CancelTask(mctx, &a2apb.CancelTaskRequest{Tenant: agent.Tenant(), Id: taskID})
				}
				cancel()
			}
			return nil, err
		}
		if t := resp.GetTask(); t != nil {
			lastTask = t
			if t.GetId() != "" {
				taskID = t.GetId()
			}
		} else if su := resp.GetStatusUpdate(); su != nil && su.GetTaskId() != "" {
			taskID = su.GetTaskId()
		} else if au := resp.GetArtifactUpdate(); au != nil && au.GetTaskId() != "" {
			taskID = au.GetTaskId()
		} else if m := resp.GetMessage(); m != nil && m.GetTaskId() != "" {
			taskID = m.GetTaskId()
		}
		if onFrame != nil {
			onFrame(resp)
		}
	}
	if lastTask != nil && isTerminalTaskState(lastTask.GetStatus().GetState()) {
		return lastTask, nil
	}
	if taskID != "" {
		t, err := u.c.a2a.GetTask(outCtx, &a2apb.GetTaskRequest{Tenant: agent.Tenant(), Id: taskID})
		if err == nil {
			return t, nil
		}
		if lastTask != nil {
			return lastTask, nil
		}
		return nil, err
	}
	if lastTask != nil {
		return lastTask, nil
	}
	return nil, errors.New("controller: streaming turn ended with no task")
}

func isTerminalTaskState(s a2apb.TaskState) bool {
	switch s {
	case a2apb.TaskState_TASK_STATE_COMPLETED,
		a2apb.TaskState_TASK_STATE_FAILED,
		a2apb.TaskState_TASK_STATE_CANCELED,
		a2apb.TaskState_TASK_STATE_REJECTED:
		return true
	}
	return false
}

func ptr[T any](v T) *T { return &v }
