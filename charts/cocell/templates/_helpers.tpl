{{- define "cocell.container" -}}
image: {{ .Values.image | quote }}
imagePullPolicy: IfNotPresent
securityContext:
{{- if and .agent .Values.tools.policyConfigMap }}
  runAsNonRoot: false
  runAsUser: 0
  runAsGroup: 0
  capabilities: {drop: ["ALL"], add: ["SETUID", "SETGID", "CHOWN", "KILL"]}
{{- else }}
  capabilities: {drop: ["ALL"]}
{{- if .agent }}
  runAsUser: 11000
  runAsGroup: 11000
{{- end }}
{{- end }}
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
resources:
  {{- toYaml .Values.resources | nindent 2 }}
{{- end -}}
