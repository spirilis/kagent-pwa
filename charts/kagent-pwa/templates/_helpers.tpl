{{- define "kagent-pwa.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end }}

{{- define "kagent-pwa.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end }}

{{- define "kagent-pwa.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "kagent-pwa.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "kagent-pwa.selectorLabels" -}}
app.kubernetes.io/name: {{ include "kagent-pwa.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Name of the Secret holding the TLS certificate. */}}
{{- define "kagent-pwa.tlsSecretName" -}}
{{- default (printf "%s-tls" (include "kagent-pwa.fullname" .)) .Values.certManager.secretName -}}
{{- end }}

{{/* True when a Certificate is rendered: cert-manager on and something exposes the host. */}}
{{- define "kagent-pwa.certificateEnabled" -}}
{{- if and .Values.certManager.enabled (or .Values.ingress.enabled .Values.gateway.enabled) -}}
true
{{- end -}}
{{- end }}


{{/* The namespace the app works in (config.yaml `namespace`, and the Role's namespace). */}}
{{- define "kagent-pwa.appNamespace" -}}
{{- default .Release.Namespace .Values.namespace -}}
{{- end }}

{{- define "kagent-pwa.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "kagent-pwa.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end }}

{{/* The OAuth issuer: oauth.issuer, or https://<host>. */}}
{{- define "kagent-pwa.issuer" -}}
{{- default (printf "https://%s" .Values.host) .Values.oauth.issuer -}}
{{- end }}

{{/* True when more than one pod may run (replicaCount > 1, or autoscaling). */}}
{{- define "kagent-pwa.multiReplica" -}}
{{- if or .Values.autoscaling.enabled (gt (int .Values.replicaCount) 1) -}}
true
{{- end -}}
{{- end }}

{{/* True when the PodDisruptionBudget renders: more than one replica, always. */}}
{{- define "kagent-pwa.pdbEnabled" -}}
{{- if .Values.podDisruptionBudget.enabled -}}
{{- if .Values.autoscaling.enabled -}}
{{- if gt (int .Values.autoscaling.minReplicas) 1 }}true{{ end -}}
{{- else if gt (int .Values.replicaCount) 1 -}}
true
{{- end -}}
{{- end -}}
{{- end }}

{{/* True when the OAuth store is the BoltDB file (OAuth on, store bolt). */}}
{{- define "kagent-pwa.boltStore" -}}
{{- if and .Values.oauth.enabled (eq .Values.oauth.store "bolt") -}}
true
{{- end -}}
{{- end }}

{{/* True when the OAuth store is generic-go-mcp's file store (OAuth on, store file). */}}
{{- define "kagent-pwa.fileStore" -}}
{{- if and .Values.oauth.enabled (eq .Values.oauth.store "file") -}}
true
{{- end -}}
{{- end }}

{{/* The directory the OAuth store lives in, where the oauth-data volume is mounted ("" with OAuth off). */}}
{{- define "kagent-pwa.oauthDataDir" -}}
{{- if include "kagent-pwa.boltStore" . -}}
{{- dir .Values.oauth.bolt.dbPath -}}
{{- else if include "kagent-pwa.fileStore" . -}}
{{- dir .Values.oauth.file.dir -}}
{{- end -}}
{{- end }}

{{/*
True when the Deployment must use Recreate: a BoltDB file has one writer, and a
volume other than ReadWriteMany may not attach to a second node mid-rollout.
*/}}
{{- define "kagent-pwa.recreate" -}}
{{- if and .Values.persistence.enabled (include "kagent-pwa.oauthDataDir" .) -}}
{{- if or (include "kagent-pwa.boltStore" .) (ne .Values.persistence.accessMode "ReadWriteMany") -}}
true
{{- end -}}
{{- end -}}
{{- end }}

{{- define "kagent-pwa.pvcName" -}}
{{- default (printf "%s-oauth" (include "kagent-pwa.fullname" .)) .Values.persistence.existingClaim -}}
{{- end }}

{{/* Where the Secret's keys are mounted as files. */}}
{{- define "kagent-pwa.secretDir" -}}/etc/kagent-pwa/secret{{- end }}

{{/*
The chart-managed Secret's data (YAML; empty when nothing is configured).
Only the keys of enabled features are included.
*/}}
{{- define "kagent-pwa.secretData" -}}
{{- $d := dict -}}
{{- if .Values.local.enabled -}}
{{- with .Values.local.users }}{{ $_ := set $d "users" (toString .) }}{{ end -}}
{{- with .Values.local.sessionKey }}{{ $_ := set $d "session-key" (toString .) }}{{ end -}}
{{- end -}}
{{- if .Values.oauth.enabled -}}
{{- range $p := .Values.oauth.providers -}}
{{- with $p.clientId }}{{ $_ := set $d (printf "%s-client-id" $p.name) (toString .) }}{{ end -}}
{{- with $p.clientSecret }}{{ $_ := set $d (printf "%s-client-secret" $p.name) (toString .) }}{{ end -}}
{{- end -}}
{{- end -}}
{{- if $d }}{{ toYaml $d }}{{ end -}}
{{- end }}

{{/* True when the chart renders its own Secret (no existingSecret, something to store). */}}
{{- define "kagent-pwa.managedSecret" -}}
{{- if and (not .Values.existingSecret) (include "kagent-pwa.secretData" .) -}}
true
{{- end -}}
{{- end }}

{{/* Name of the Secret mounted at secretDir ("" when there is none). */}}
{{- define "kagent-pwa.secretName" -}}
{{- if .Values.existingSecret -}}
{{- .Values.existingSecret -}}
{{- else if include "kagent-pwa.managedSecret" . -}}
{{- include "kagent-pwa.fullname" . -}}
{{- end -}}
{{- end }}

{{/*
config.yaml, built as a dict and emitted with toYaml. The app decodes it with
KnownFields, so a key is only emitted when its feature is on: no empty blocks.
*/}}
{{- define "kagent-pwa.titlerAgent" -}}
{{- default (printf "%s-titler" (include "kagent-pwa.fullname" .)) .Values.titler.agentName -}}
{{- end }}

{{- define "kagent-pwa.titlerLease" -}}
{{- default (printf "%s-titler" (include "kagent-pwa.fullname" .)) .Values.titler.leaseName -}}
{{- end }}

{{- define "kagent-pwa.config" -}}
{{- $sd := include "kagent-pwa.secretDir" . -}}
{{- $c := dict "listen" ":8080" "metricsListen" ":9090" "namespace" (include "kagent-pwa.appNamespace" .) -}}
{{- with .Values.credentialProviders }}{{ $_ := set $c "credentialProviders" . }}{{ end -}}
{{- $idv := .Values.controller.identity -}}
{{- $id := dict "mode" $idv.mode -}}
{{- with $idv.userIdClaim }}{{ $_ := set $id "userIdClaim" . }}{{ end -}}
{{- with $idv.localIssuer }}{{ $_ := set $id "localIssuer" . }}{{ end -}}
{{- with $idv.audience }}{{ $_ := set $id "audience" . }}{{ end -}}
{{- with $idv.userIdMap }}{{ $_ := set $id "userIdMap" . }}{{ end -}}
{{- $_ := set $c "controller" (dict "url" .Values.controller.url "identity" $id) -}}
{{- if not .Values.rbac.create -}}
{{- $_ := set $c "kube" (dict "disabled" true) -}}
{{- end -}}
{{- $auth := dict -}}
{{- if .Values.local.enabled -}}
{{- $l := dict "usersFile" (printf "%s/users" $sd) "sessionKeyFile" (printf "%s/session-key" $sd) -}}
{{- with .Values.local.sessionTTL }}{{ $_ := set $l "sessionTTL" (toString .) }}{{ end -}}
{{- $_ := set $auth "local" $l -}}
{{- end -}}
{{- if .Values.oauth.enabled -}}
{{- $o := dict "enabled" true "issuer" (include "kagent-pwa.issuer" .) -}}
{{- $providers := list -}}
{{- range $p := .Values.oauth.providers -}}
{{- $q := omit $p "clientId" "clientSecret" "publicClient" -}}
{{- $_ := set $q "clientIdFile" (printf "%s/%s-client-id" $sd $p.name) -}}
{{- if not $p.publicClient -}}
{{- $_ := set $q "clientSecretFile" (printf "%s/%s-client-secret" $sd $p.name) -}}
{{- end -}}
{{- $providers = append $providers $q -}}
{{- end -}}
{{- $_ := set $o "providers" $providers -}}
{{- with .Values.oauth.access }}{{ $_ := set $o "access" . }}{{ end -}}
{{- if include "kagent-pwa.boltStore" . -}}
{{- $_ := set $o "storage" (dict "dbPath" .Values.oauth.bolt.dbPath) -}}
{{- else if include "kagent-pwa.fileStore" . -}}
{{- $_ := set $o "storage" (dict "type" "file" "dir" .Values.oauth.file.dir) -}}
{{- end -}}
{{- $_ := set $auth "oauth" $o -}}
{{- end -}}
{{- if $auth }}{{ $_ := set $c "auth" $auth }}{{ end -}}
{{- if .Values.titler.enabled -}}
{{- $t := .Values.titler -}}
{{- $_ := set $c "titler" (dict "agent" (include "kagent-pwa.titlerAgent" .) "maxConcurrent" (int $t.maxConcurrent) "maxQueuedPerUser" (int $t.maxQueuedPerUser) "pollIntervalMs" (int $t.pollIntervalMs) "rotateAfter" (int $t.rotateAfter) "keepRetired" (int $t.keepRetired) "gcInterval" (toString $t.gcInterval) "leaseName" (include "kagent-pwa.titlerLease" .)) -}}
{{- end -}}
{{- toYaml $c -}}
{{- end }}

{{/*
Value checks that span several templates. Included from deployment.yaml,
which always renders, so a bad combination fails every install/template/lint.
*/}}
{{- define "kagent-pwa.validate" -}}
{{- if and .Values.controller.identity.userIdMap (ne .Values.controller.identity.mode "insecure") }}
{{- fail "controller.identity.userIdMap needs controller.identity.mode insecure (a trusted-proxy JWT keeps each user's own identity)" }}
{{- end }}
{{- range $user, $id := .Values.controller.identity.userIdMap }}
{{- if or (not $user) (not $id) (not (kindIs "string" $id)) }}
{{- fail (printf "controller.identity.userIdMap: %q must map to a non-empty user id string" $user) }}
{{- end }}
{{- end }}
{{- $providers := default list .Values.credentialProviders }}
{{- if not (kindIs "slice" $providers) }}
{{- fail "credentialProviders must be a list of names" }}
{{- end }}
{{- range $providers }}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$" (toString .)) }}
{{- fail (printf "credentialProviders: %q must be a lowercase DNS name" (toString .)) }}
{{- end }}
{{- if or (eq (toString .) "k8s.io") (eq (toString .) "kagent.dev") (hasSuffix ".kagent.dev" (toString .)) }}
{{- fail (printf "credentialProviders: %q is reserved by kagent" (toString .)) }}
{{- end }}
{{- end }}
{{- if ne (len $providers) (len (uniq $providers)) }}
{{- fail "credentialProviders lists a name twice" }}
{{- end }}
{{- if and .Values.titler.enabled (include "kagent-pwa.multiReplica" .) (not .Values.rbac.create) }}
{{- fail "titler.enabled with more than one replica (replicaCount > 1 or autoscaling) needs rbac.create: the replicas pick the one that titles with a Lease, and without the Kubernetes API each of them would title" }}
{{- end }}
{{- if and .Values.titler.enabled .Values.titler.create (not .Values.titler.harness) }}
{{- fail "titler.harness must name a kagent Harness when titler.create is true" }}
{{- end }}
{{- if and .Values.titler.enabled .Values.titler.create .Values.titler.model.create (not (and .Values.titler.model.apiKeySecret .Values.titler.model.apiKeySecretKey)) }}
{{- fail "titler.model.create needs titler.model.apiKeySecret and titler.model.apiKeySecretKey" }}
{{- end }}
{{- if and (or .Values.ingress.enabled .Values.gateway.enabled) (not .Values.host) }}
{{- fail "host must be set when ingress.enabled or gateway.enabled is true" }}
{{- end }}
{{- if .Values.gateway.enabled }}
{{- if not .Values.gateway.parentRefs }}
{{- fail "gateway.enabled requires at least one entry in gateway.parentRefs" }}
{{- end }}
{{- if .Values.gateway.httpRedirect.enabled }}
{{- if not .Values.gateway.httpRedirect.sectionName }}
{{- fail "gateway.httpRedirect.enabled requires gateway.httpRedirect.sectionName (the plain-HTTP listener)" }}
{{- end }}
{{- range .Values.gateway.parentRefs }}
{{- if not .sectionName }}
{{- fail (printf "gateway.httpRedirect.enabled requires a sectionName on every gateway.parentRefs entry (%q has none); otherwise the main route and the redirect both attach to the HTTP listener" (.name | default "")) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- if .Values.persistence.enabled }}
{{- if not .Values.oauth.enabled }}
{{- fail "persistence.enabled keeps the OAuth store; it needs oauth.enabled" }}
{{- end }}
{{- if not (has .Values.persistence.accessMode (list "ReadWriteOnce" "ReadWriteMany" "ReadWriteOncePod")) }}
{{- fail (printf "persistence.accessMode must be ReadWriteOnce, ReadWriteMany or ReadWriteOncePod, not %q" (toString .Values.persistence.accessMode)) }}
{{- end }}
{{- if and (include "kagent-pwa.multiReplica" .) (eq .Values.persistence.accessMode "ReadWriteOncePod") }}
{{- fail "persistence.accessMode ReadWriteOncePod lets one pod mount the volume: with replicaCount > 1 or autoscaling, use ReadWriteMany (or ReadWriteOnce on a single node)" }}
{{- end }}
{{- end }}
{{- /* Sign-in. */}}
{{- if not (or .Values.local.enabled .Values.oauth.enabled) }}
{{- fail "no sign-in configured: enable local (local.enabled with local.users and local.sessionKey) and/or oauth (oauth.enabled with oauth.providers); the app refuses to start without one" }}
{{- end }}
{{- if and .Values.local.enabled (not .Values.existingSecret) }}
{{- if not .Values.local.sessionKey }}
{{- fail "local.enabled requires a session key shared by every replica: set local.sessionKey (e.g. --set-string local.sessionKey=$(openssl rand -base64 48)) or existingSecret with a session-key key" }}
{{- end }}
{{- if lt (len (toString .Values.local.sessionKey)) 32 }}
{{- fail "local.sessionKey must be at least 32 characters (e.g. openssl rand -base64 48)" }}
{{- end }}
{{- if not .Values.local.users }}
{{- fail "local.enabled requires local.users (name:<bcrypt> lines from `kagent-pwa hash-password`) or existingSecret with a users key" }}
{{- end }}
{{- end }}
{{- if .Values.oauth.enabled }}
{{- if not (or .Values.oauth.issuer .Values.host) }}
{{- fail "oauth.enabled requires host (the issuer defaults to https://<host>) or oauth.issuer" }}
{{- end }}
{{- if not .Values.oauth.providers }}
{{- fail "oauth.enabled requires at least one entry in oauth.providers" }}
{{- end }}
{{- range $i, $p := .Values.oauth.providers }}
{{- if not $p.name }}
{{- fail (printf "oauth.providers[%d] needs a name" $i) }}
{{- end }}
{{- if not $.Values.existingSecret }}
{{- if not $p.clientId }}
{{- fail (printf "oauth.providers[%d] (%s): set clientId, or use existingSecret with a %s-client-id key" $i $p.name $p.name) }}
{{- end }}
{{- if and (not $p.clientSecret) (not $p.publicClient) }}
{{- fail (printf "oauth.providers[%d] (%s): set clientSecret (or publicClient: true for an OIDC public client), or use existingSecret with a %s-client-secret key" $i $p.name $p.name) }}
{{- end }}
{{- end }}
{{- end }}
{{- if not (has .Values.oauth.store (list "bolt" "file")) }}
{{- fail (printf "oauth.store must be bolt or file, not %q" (toString .Values.oauth.store)) }}
{{- end }}
{{- if and (include "kagent-pwa.boltStore" .) (include "kagent-pwa.multiReplica" .) }}
{{- fail "oauth.store bolt is a file one process opens: with replicaCount > 1 or autoscaling, use oauth.store file with persistence.enabled (or run one replica)" }}
{{- end }}
{{- if and (include "kagent-pwa.fileStore" .) (include "kagent-pwa.multiReplica" .) (not .Values.persistence.enabled) }}
{{- fail "oauth.store file with replicaCount > 1 or autoscaling needs persistence.enabled: the replicas share the store only on one volume (without it each pod has its own emptyDir)" }}
{{- end }}
{{- if include "kagent-pwa.fileStore" . }}
{{- if not (and (kindIs "string" .Values.oauth.file.dir) (hasPrefix "/" .Values.oauth.file.dir) (ne (dir .Values.oauth.file.dir) "/")) }}
{{- fail "oauth.file.dir must be an absolute path below a directory of its own (e.g. /var/lib/kagent-pwa/oauth): the volume is mounted on its parent" }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
