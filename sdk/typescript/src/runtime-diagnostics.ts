import { integer, utf8Length } from './protocol'
import type { Properties } from './types'

export interface RuntimeErrorDetails {
  error?: unknown
  sanitizedMessage?: string
  errorName?: string
  stackTrace?: string
  bundleName?: string
  assetPath?: string
  assetType?: string
  sourceFile?: string
  lineNumber?: number
  columnNumber?: number
  scene?: string
  level?: number
  wave?: number
}

const sensitive = /\b(?:authorization|cookies?|(?:access[_ -]?|refresh[_ -]?|id[_ -]?|auth[_ -]?)?token|password|passwd|secret|credentials?|nickname|email|phone(?:number)?|player[_ -]?save|save[_ -]?data|login[_ -]?(?:code|ticket)|session[_ -]?id|user[_ -]?id|anonymous[_ -]?id|api[_ -]?key)\b\s*["']?\s*[:=]|\b(?:bearer|basic)\s+\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?\d[ ().-]*){7,}\d|[\w-]{16,}\.[\w-]{16,}\.[\w-]{16,}|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/i
const url = /(?:\b[a-z][a-z\d+.-]*:\/\/|\/\/)[^\s"'<>()[\]{}]+/gi
const pathPattern = /^[\w@./+~\-\u0080-\uffff]+$/
const invisible = /[\u0080-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|\s/

function read(input: unknown, key: string): unknown {
  try {
    if (!input || typeof input !== 'object') return undefined
    return (input as Record<string, unknown>)[key]
  } catch (_) { return undefined }
}

function clip(value: string, bytes: number): string {
  let length = 0
  let end = 0
  for (const char of value) {
    length += utf8Length(char)
    if (length > bytes) break
    end += char.length
  }
  return value.slice(0, end).trim()
}

function cleanPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192) return undefined
  let path = value.trim().split(/[?#]/, 1)[0].replace(/\\/g, '/')
  if (/^(?:[a-z][\w+.-]*:)?\/\//i.test(path)) {
    path = path.replace(/^(?:[a-z][\w+.-]*:)?\/\/[^/]*/i, '').replace(/^\/+/, '')
  } else if (/^(?:[a-z]:)?\//i.test(path)) {
    path = path.slice(path.lastIndexOf('/') + 1)
  }
  path = path.replace(/^(?:\.\/)+/, '')
  if (!pathPattern.test(path) || invisible.test(path) || sensitive.test(path) ||
      path.split('/').some(part => !part || part === '..' || part === '.')) return undefined
  if (utf8Length(path) <= 512) return path
  let suffix = ''
  let size = 0
  for (const char of Array.from(path).reverse()) {
    size += utf8Length(char)
    if (size > 510) break
    suffix = char + suffix
  }
  return '~/' + (suffix.slice(suffix.indexOf('/') + 1) || suffix)
}

function message(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 16384) return undefined
  // Strip URL credentials, host and query before checking the remaining text.
  const text = value.replace(url, match => cleanPath(match) || '[url]')
    .replace(/(?:\/[\w.-]+)*\/(?:home|Users|private|data)\/[^\s"'<>()[\]{}]+|\b[a-z]:\\[^\s"'<>()[\]{}]+/gi,
      match => cleanPath(match) || '[path]')
  if (sensitive.test(text) || /[{}]|<\s*\/?\s*[a-z!][^>]*>|(?:^|\s)(?:data|javascript):|\S[?&][^\s=]*=/i.test(text)) return undefined
  return clip(text.replace(/\s+/g, ' '), 512) || undefined
}

function label(value: unknown): string | undefined {
  return typeof value === 'string' && utf8Length(value) <= 128 &&
    /^[\w.\-\u0080-\uffff]+$/.test(value) && !invisible.test(value) && !sensitive.test(value) ? value : undefined
}

function frames(value: unknown): string[] {
  if (typeof value !== 'string') return []
  const result: string[] = []
  let bytes = 0
  for (const line of value.slice(0, 32768).split(/\r?\n/)) {
    const candidate = line.trim().replace(/^[^\s@]+@(?=\S)/, '')
    const location = /(?:^|\s|\()([^\s()]+?):(\d{1,9})(?::(\d{1,9}))?\)?\s*$/.exec(candidate)
    if (!location || !/\.[a-z0-9]+(?:[?#]|$)/i.test(location[1])) continue
    const file = cleanPath(location[1])
    if (!file) continue
    const frame = file + ':' + location[2] + (location[3] ? ':' + location[3] : '')
    bytes += utf8Length(frame) + 1
    if (bytes > 4097) break
    result.push(frame)
    if (result.length === 12) break
  }
  return result
}

function stable(text: string): string {
  return text.toLowerCase().replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/g, '#')
    .replace(/\b(?:0x[\da-f]+|[\da-f]{12,}|\d+(?:\.\d+)?)\b/g, '#')
}

function fingerprint(parts: string[]): string {
  const key = JSON.stringify(parts)
  let first = 2166136261
  let second = 2246822519
  for (let index = 0; index < key.length; index++) {
    const unit = key.charCodeAt(index)
    first = Math.imul(first ^ unit, 16777619)
    second = Math.imul(second ^ unit, 1597334677)
  }
  const hex = (value: number) => ('00000000' + (value >>> 0).toString(16)).slice(-8)
  return 'gap1-' + hex(first) + hex(second)
}

/** Extract only the supported scalar fields. Never stringify a host error. */
export function runtimeErrorDiagnostics(code: string, input?: RuntimeErrorDetails | string): Properties {
  const host = read(input, 'error')
  const error = read(host, 'error') ?? host
  const summary = message(typeof input === 'string' ? input : read(input, 'sanitizedMessage')) ??
    message(typeof error === 'string' ? error : read(error, 'message')) ?? message(read(host, 'errMsg')) ?? message(read(host, 'message'))
  const stack = frames(read(input, 'stackTrace') ?? read(error, 'stack') ?? read(host, 'stack'))
  const first = /^(.+?):(\d+)(?::(\d+))?$/.exec(stack[0] || '')
  const name = label(read(input, 'errorName')) ?? label(read(error, 'name'))
  const bundle = label(read(input, 'bundleName'))
  const path = cleanPath(read(input, 'assetPath'))
  const type = label(read(input, 'assetType'))
  const source = cleanPath(read(input, 'sourceFile')) ?? cleanPath(read(error, 'fileName')) ??
    cleanPath(read(host, 'filename')) ?? (first ? first[1] : undefined)
  const count = (value: unknown) => integer(value) ? value as number : undefined
  const line = count(read(input, 'lineNumber')) ?? count(read(error, 'lineNumber')) ?? count(read(host, 'lineno')) ??
    (first ? Number(first[2]) : undefined)
  const column = count(read(input, 'columnNumber')) ?? count(read(error, 'columnNumber')) ?? count(read(host, 'colno')) ??
    (first && first[3] ? Number(first[3]) : undefined)
  const resource = Boolean(bundle || path || type)
  const reasons = stable(summary || '')
  const key = resource || code === 'ASSET_LOAD_FAILED' ? ['asset', code, bundle || '', path || '', type || '', reasons] :
    ['error', code, name || '', reasons, ...stack.slice(0, 3)]
  if (!resource && !stack.length && source) key.push(source + ':' + (line ?? '') + ':' + (column ?? ''))
  return {
    sanitized_message: summary, stack_trace: stack.length ? stack.join('\n') : undefined,
    error_name: name, bundle_name: bundle, asset_path: path, asset_type: type,
    source_file: source, line_number: line, column_number: column, scene: label(read(input, 'scene')),
    level: count(read(input, 'level')) || undefined, wave: count(read(input, 'wave')),
    error_fingerprint: resource || name || summary || stack.length || source ? fingerprint(key) : undefined,
  }
}
