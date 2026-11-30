{{- define "reporter.name" -}}cronmonitor-reporter{{- end -}}
{{- define "reporter.labels" -}}
app.kubernetes.io/name: {{ include "reporter.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
