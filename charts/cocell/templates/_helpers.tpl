{{- define "cocell.container" -}}
image: {{ .Values.image | quote }}
imagePullPolicy: IfNotPresent
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: {drop: ["ALL"]}
resources:
  {{- toYaml .Values.resources | nindent 2 }}
{{- end -}}
