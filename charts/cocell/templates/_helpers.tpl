{{- define "cocell.container" -}}
image: {{ .Values.image | quote }}
imagePullPolicy: IfNotPresent
securityContext:
  capabilities: {drop: ["ALL"]}
{{- if .agent }}
  runAsUser: 11000
  runAsGroup: 11000
{{- end }}
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
resources:
  {{- toYaml .Values.resources | nindent 2 }}
{{- end -}}
