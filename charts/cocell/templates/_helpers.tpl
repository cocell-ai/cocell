{{- define "cocell.container" -}}
image: {{ .Values.image | quote }}
imagePullPolicy: IfNotPresent
securityContext:
  capabilities: {drop: ["ALL"]}
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
resources:
  {{- toYaml .Values.resources | nindent 2 }}
{{- end -}}
