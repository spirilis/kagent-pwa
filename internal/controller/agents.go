package controller

import (
	"context"
	"fmt"

	"google.golang.org/protobuf/types/known/structpb"

	apiv1 "github.com/spirilis/kagent-pwa/internal/gen/kagent/api/v1"
)

// APIVersion is the apiVersion of kagent's resources.
const APIVersion = "api.kagent.dev/v1alpha3"

func (r Ref) proto() *apiv1.ResourceReference {
	return &apiv1.ResourceReference{Namespace: r.Namespace, Name: r.Name}
}

// object wraps a spec as the whole resource a Create call takes.
func object(kind string, ref Ref, spec map[string]any) (*apiv1.StructuredObject, error) {
	v, err := structpb.NewStruct(map[string]any{
		"apiVersion": APIVersion, "kind": kind,
		"metadata": map[string]any{"name": ref.Name, "namespace": ref.Namespace},
		"spec":     spec,
	})
	if err != nil {
		return nil, fmt.Errorf("controller: %s %s: %w", kind, ref.Tenant(), err)
	}
	return &apiv1.StructuredObject{ApiVersion: APIVersion, Kind: kind, Value: v}, nil
}

// AgentSpec is the agent's spec as kagent holds it; NotFound when there is no such agent.
func (u *User) AgentSpec(ctx context.Context, ref Ref) (map[string]any, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.agents.GetAgent(ctx, &apiv1.GetAgentRequest{Ref: ref.proto()})
	if err != nil {
		return nil, err
	}
	spec, _ := r.GetAgent().GetResource().GetValue().AsMap()["spec"].(map[string]any)
	return spec, nil
}

// CreateAgent creates an agent; AlreadyExists when the name is taken.
func (u *User) CreateAgent(ctx context.Context, ref Ref, spec map[string]any) error {
	obj, err := object("Agent", ref, spec)
	if err != nil {
		return err
	}
	if ctx, err = u.ctx(ctx, false); err != nil {
		return err
	}
	_, err = u.c.agents.CreateAgent(ctx, &apiv1.CreateAgentRequest{Ref: ref.proto(), Resource: obj})
	return err
}

// CreateEgressPolicy creates an egress policy; AlreadyExists when the name is taken.
func (u *User) CreateEgressPolicy(ctx context.Context, ref Ref, spec map[string]any) error {
	obj, err := object("EgressPolicy", ref, spec)
	if err != nil {
		return err
	}
	if ctx, err = u.ctx(ctx, false); err != nil {
		return err
	}
	_, err = u.c.policies.CreateEgressPolicy(ctx, &apiv1.CreateEgressPolicyRequest{Ref: ref.proto(), Resource: obj})
	return err
}

// DeleteEgressPolicy deletes an egress policy.
func (u *User) DeleteEgressPolicy(ctx context.Context, ref Ref) error {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return err
	}
	_, err = u.c.policies.DeleteEgressPolicy(ctx, &apiv1.DeleteEgressPolicyRequest{Ref: ref.proto()})
	return err
}

// ListToolServers lists all tool servers visible to the user.
func (u *User) ListToolServers(ctx context.Context) ([]*apiv1.ToolServer, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.tools.ListToolServers(ctx, &apiv1.ListToolServersRequest{})
	if err != nil {
		return nil, err
	}
	return r.GetToolServers(), nil
}

// CreateToolServer creates a RemoteMCPServer with optional secret header material.
func (u *User) CreateToolServer(ctx context.Context, ref Ref, spec map[string]any, secrets []*apiv1.SecretMaterial) error {
	obj, err := object("RemoteMCPServer", ref, spec)
	if err != nil {
		return err
	}
	if ctx, err = u.ctx(ctx, false); err != nil {
		return err
	}
	_, err = u.c.tools.CreateToolServer(ctx, &apiv1.CreateToolServerRequest{
		Type:     "RemoteMCPServer",
		Ref:      ref.proto(),
		Resource: obj,
		Secrets:  secrets,
	})
	return err
}

// DeleteToolServer deletes a RemoteMCPServer.
func (u *User) DeleteToolServer(ctx context.Context, ref Ref) error {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return err
	}
	_, err = u.c.tools.DeleteToolServer(ctx, &apiv1.DeleteToolServerRequest{Ref: ref.proto()})
	return err
}

// ListHarnesses lists harnesses in namespace.
func (u *User) ListHarnesses(ctx context.Context, namespace string) ([]*apiv1.Harness, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.harnesses.ListHarnesses(ctx, &apiv1.ListHarnessesRequest{Namespace: namespace})
	if err != nil {
		return nil, err
	}
	return r.GetHarnesses(), nil
}

// ListModelConfigs lists all model configs visible to the user.
func (u *User) ListModelConfigs(ctx context.Context) ([]*apiv1.ModelConfig, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.models.ListModelConfigs(ctx, &apiv1.ListModelConfigsRequest{})
	if err != nil {
		return nil, err
	}
	return r.GetModelConfigs(), nil
}

// ListEgressPolicies lists egress policies in namespace.
func (u *User) ListEgressPolicies(ctx context.Context, namespace string) ([]*apiv1.EgressPolicy, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	r, err := u.c.policies.ListEgressPolicies(ctx, &apiv1.ListEgressPoliciesRequest{Namespace: namespace})
	if err != nil {
		return nil, err
	}
	return r.GetEgressPolicies(), nil
}

// ListAgents lists all agents in namespace (paginated).
func (u *User) ListAgents(ctx context.Context, namespace string) ([]*apiv1.Agent, error) {
	ctx, err := u.ctx(ctx, false)
	if err != nil {
		return nil, err
	}
	var out []*apiv1.Agent
	token := ""
	for range 50 {
		r, err := u.c.agents.ListAgents(ctx, &apiv1.ListAgentsRequest{
			Namespace: namespace,
			Page:      &apiv1.PageRequest{Limit: 100, PageToken: token},
		})
		if err != nil {
			return nil, err
		}
		out = append(out, r.GetAgents()...)
		if token = r.GetPage().GetNextPageToken(); token == "" {
			return out, nil
		}
	}
	return out, nil
}
