const asObject = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === 'string' ? value : '';

/** Read the native error envelope. Raw provider bodies, headers, diagnostics and stacks stay local. */
export function nativeFailureSummary(value: unknown) {
  const error = asObject(value);
  const data = asObject(error.data);
  const attribution = asObject(error.attribution ?? data.attribution);
  const info = error.codexErrorInfo;
  const code = error.code ?? data.code ?? error.type ?? (string(info) || Object.keys(asObject(info))[0]);
  const kind = string(code) || (Number.isSafeInteger(code) ? String(code) : '') || string(error.name);
  const safeKind = /^(?:-?\d{1,6}|[a-z][\w.-]{0,63})$/i.test(kind)
    && !/^(?:sk-|gh[pousr]_|xox[baprs]-|AIza|AKIA|eyJ)/i.test(kind) ? kind : '';
  const status = attribution.statusCode ?? error.statusCode ?? asObject(Object.values(asObject(info))[0]).httpStatusCode;
  const message = (string(value) || string(error.message) || string(data.message))
    .split(/[\r\n]/, 1)[0]!.slice(0, 4096)
    .replace(/\b(?:headers?|(?:request|response)(?:\s+body)?|stack(?:\s+trace)?|payload|prompt|input)\s*[:=].*$/i, '')
    .replace(/(?:\s+at\s+(?:\S+\s*\(|[/\\])|\{\s*["']|\[\s*\{).*$/, '')
    .replace(/^\s*(?:\{|\[\s*(?:"|\{|\[)).*$/, '')
    .replace(/\b(?:https?|wss?|file):\/\/[^\s<>"']+|\b[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[REDACTED]')
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[REDACTED]')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|xox[baprs]-[\w-]+|(?:AIza|AKIA|eyJ)[\w.-]{12,})\b/g, '[REDACTED]')
    .replace(/["']?\b(?:authorization|api[-_ ]?key|cookie|(?:access[-_ ]?|refresh[-_ ]?)token|credential|secret|password)["']?\s*[:=]\s*.*$/i, '[REDACTED]')
    .replace(/\b(?:api[-_ ]?key|token|secret|password)\s+["']?[\w+./=-]{12,}["']?/gi, '[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b|(?:^|\s)(?:~?\/|[A-Z]:\\)[^\s,;]+/gi, ' [REDACTED]')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim().slice(0, 380);
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}` : '';
  return [safeKind, httpStatus, message].filter(Boolean).join(' · ');
}
