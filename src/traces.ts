// Trace ingestion.
//
// Numeric-only logs in CSV or JSONL. Column names are aliased across the common
// platforms (OpenAI/Anthropic SDK logs, Langfuse, PostHog, Helicone/Portkey,
// OpenTelemetry attribute dumps) and normalized into canonical events. Prompt and
// completion text never enters this module — only tokens, identifiers and timing.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import type { LlmEvent, ToolEvent, TraceSet } from "./types.ts";

type Row = Record<string, unknown>;
type EventStatus = LlmEvent["status"];
type ToolStatus = ToolEvent["status"];

const ALIASES: Record<string, string[]> = {
  timestamp: [
    "timestamp", "ts", "time", "created_at", "createdAt", "start_time",
    "request_time", "startTimeUnixNano", "observed_at",
  ],
  model: [
    "model", "model_id", "modelId", "request_model", "response_model",
    "gen_ai.request.model", "gen_ai.response.model", "ai_model", "$ai_model",
  ],
  input: [
    "input_tokens", "inputTokens", "prompt_tokens", "promptTokens",
    "usage.prompt_tokens", "usage.input", "usage_input_tokens",
    "gen_ai.usage.input_tokens", "$ai_input_tokens", "usage_prompt_tokens",
    "input_tokens_uncached",
  ],
  output: [
    "output_tokens", "outputTokens", "completion_tokens", "completionTokens",
    "usage.completion_tokens", "usage.output", "usage_output_tokens",
    "gen_ai.usage.output_tokens", "$ai_output_tokens", "usage_completion_tokens",
  ],
  cache_read: [
    "cache_read_tokens", "cache_read_input_tokens", "cacheReadInputTokens",
    "cached_tokens", "prompt_tokens_details.cached_tokens", "usage.input_cache",
    "usage.cache_read_input_tokens", "cache_read_tokens_cached", "cached_input_tokens",
    "$ai_cache_read_input_tokens",
  ],
  cache_write: [
    "cache_write_tokens", "cache_write_input_tokens", "cacheWriteTokens",
    "cache_creation_input_tokens", "cacheCreationInputTokens",
    "usage.cache_creation_input_tokens", "$ai_cache_write_input_tokens",
  ],
  cache_write_short: ["cache_write_5m_tokens", "cache_write_short_tokens", "cache_creation_5m"],
  cache_write_long: ["cache_write_1h_tokens", "cache_write_long_tokens", "cache_creation_1h"],
  reasoning: [
    "reasoning_tokens", "completion_tokens_details.reasoning_tokens",
    "usage.reasoning_tokens", "$ai_reasoning_tokens",
  ],
  session: [
    "session_id", "sessionId", "conversation_id", "conversationId", "chat_id",
    "trace.session_id", "user_id",
  ],
  trace: ["trace_id", "traceId", "run_id", "runId", "generation_id", "observation_id"],
  feature: ["feature", "feature_key", "featureKey", "surface", "app", "service"],
  function: ["function_id", "functionId", "function", "operation", "span_name", "name"],
  status: ["status", "response_status", "level", "outcome"],
  error_code: ["error_code", "errorCode", "status_code", "http_status"],
  duration: [
    "duration_ms", "latency_ms", "durationMs", "latency", "$ai_latency",
    "gen_ai.server.request.duration",
  ],
  cost: ["cost_usd", "cost", "total_cost_usd", "reported_cost_usd", "$ai_cost", "usd_cost"],
  request_id: ["provider_request_id", "request_id", "requestId", "id", "generation_id"],
  iteration: ["iteration_index", "iterationIndex", "iteration", "attempt"],
  eligible_prefix: ["eligible_prefix_tokens", "prefix_tokens", "cached_prefix_tokens"],
  prefix_hash: ["prefix_hash", "prompt_cache_key", "system_fingerprint", "prefixHash"],
  billing: ["billing_mode", "billingMode", "plan"],
  service_tier: ["service_tier", "serviceTier", "tier"],
  deployment: ["deployment_id", "deploymentId", "release", "version"],
  tool_errors: ["tool_error_count", "toolErrorCount"],
  usage_completeness: ["usage_completeness", "usageCompleteness"],
  cache_miss_reason: ["cache_miss_reason", "cacheMissReason"],
  tool_name: ["tool_name", "toolName", "tool"],
  entered_model_tokens: ["entered_model_tokens", "tool_result_tokens"],
  output_bytes: ["output_bytes", "outputBytes", "result_bytes"],
};

function isPlainObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(value: unknown): boolean {
  return value === null || value === undefined || value === "";
}

function flatten(record: Row): Row {
  const flat: Row = {};
  for (const [key, value] of Object.entries(record)) {
    if (isPlainObject(value)) {
      for (const [innerKey, innerValue] of Object.entries(value)) {
        if (!isPlainObject(innerValue) && !Array.isArray(innerValue)) {
          flat[`${key}.${innerKey}`] = innerValue;
        }
      }
      flat[key] = value;
    } else {
      flat[key] = value;
    }
  }
  return flat;
}

function get(record: Row, field: string): unknown {
  const aliases = ALIASES[field];
  if (aliases === undefined) return null;
  for (const alias of aliases) {
    if (Object.hasOwn(record, alias) && !isMissing(record[alias])) {
      return record[alias];
    }
  }
  return null;
}

function parseNumeric(value: unknown): number {
  if (typeof value === "number") return value;
  const text = String(value).trim().replace(/[,\s_]/g, "");
  return text === "" ? Number.NaN : Number(text);
}

function toInt(value: unknown): number {
  if (isMissing(value)) return 0;
  const number = parseNumeric(value);
  if (!Number.isFinite(number)) return 0;
  return Math.trunc(number);
}

function toFloat(value: unknown): number | null {
  if (isMissing(value)) return null;
  const number = parseNumeric(value);
  if (!Number.isFinite(number)) return null;
  return number;
}

// Python's ``value or ""``: falsy scalars collapse to the empty string.
function truthyText(value: unknown): string {
  if (value === null || value === undefined || value === "" || value === false || value === 0) {
    return "";
  }
  return String(value);
}

function optionalString(value: unknown): string | undefined {
  if (isMissing(value)) return undefined;
  return String(value);
}

function isDate(year: number, month: number, day: number, hour: number, minute: number, second: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

function parseIso(text: string): number | null {
  const match = ISO_PATTERN.exec(text);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const fraction = match[7] === undefined ? 0 : Number(match[7].padEnd(6, "0").slice(0, 6));
  const offset = match[8];
  if (!isDate(year, month, day, hour, minute, second)) return null;
  const base = Date.UTC(year, month - 1, day, hour, minute, second);
  let offsetMs = 0;
  if (offset !== undefined && offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const digits = offset.slice(1).replace(":", "");
    offsetMs = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4))) * 60_000;
  }
  return base + Math.trunc(fraction / 1000) - offsetMs;
}

function parseLegacy(text: string): number | null {
  let match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
  if (match === null) match = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(text);
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (!isDate(year, month, day, hour, minute, second)) return null;
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

export function parseTimestamp(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "number") {
    return value > 1e15 ? Math.trunc(value / 1_000_000) : Math.trunc(value); // ns -> ms
  }
  let text = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(text)) return parseTimestamp(Number(text));
  if (text.endsWith("Z")) text = `${text.slice(0, -1)}+00:00`;
  const iso = parseIso(text);
  if (iso !== null) return iso;
  const legacy = parseLegacy(text);
  if (legacy !== null) return legacy;
  return 0;
}

function statusFrom(record: Row): { status: EventStatus; error_code: string | null } {
  const raw = get(record, "status");
  const errorCode = get(record, "error_code");
  const code = errorCode !== null && errorCode !== undefined ? String(errorCode) : "";
  const text = truthyText(raw).trim().toLowerCase();
  if (code.startsWith("4") || code.startsWith("5")) {
    const status: EventStatus = code === "408" || code === "504" ? "timeout" : "error";
    return { status, error_code: code };
  }
  if (text === "error" || text === "failed" || text === "failure" || text === "exception") {
    return { status: "error", error_code: code === "" ? null : code };
  }
  if (text === "timeout" || text === "deadline_exceeded") {
    return { status: "timeout", error_code: code === "" ? null : code };
  }
  if (text === "length" || text === "length_limit" || text === "max_tokens") {
    return { status: "length_limit", error_code: code === "" ? null : code };
  }
  if (text === "content_filter" || text === "filtered") {
    return { status: "content_filter", error_code: code === "" ? null : code };
  }
  return { status: "ok", error_code: code === "" ? null : code };
}

function eventFrom(record: Row, index: number, source: string): LlmEvent | null {
  const flat = flatten(record);
  if (Object.hasOwn(flat, "resourceSpans") || Object.hasOwn(flat, "scopeSpans")) return null;
  const timestamp = parseTimestamp(get(flat, "timestamp"));
  const model = get(flat, "model");
  if (!model && !get(flat, "input")) return null;
  const { status, error_code } = statusFrom(flat);
  const inputTokens = toInt(get(flat, "input"));
  const cacheRead = toInt(get(flat, "cache_read"));
  let cacheWrite = toInt(get(flat, "cache_write"));
  const short = toInt(get(flat, "cache_write_short"));
  const long = toInt(get(flat, "cache_write_long"));
  if (short !== 0 || long !== 0) cacheWrite = short + long;
  const trace = get(flat, "trace");
  const session = get(flat, "session");
  const eventId = `${source}:${index}`;
  let prefixHash = get(flat, "prefix_hash");
  if (prefixHash === null && trace) {
    prefixHash = createHash("sha1")
      .update(`${String(trace)}:${toInt(get(flat, "iteration"))}`)
      .digest("hex")
      .slice(0, 16);
  }
  const feature = get(flat, "feature");
  const functionId = get(flat, "function");
  const durationRaw = get(flat, "duration");
  const requestId = get(flat, "request_id");
  const usageCompleteness = get(flat, "usage_completeness");
  const cacheMissReason = get(flat, "cache_miss_reason");
  const deployment = get(flat, "deployment");
  return {
    event_id: eventId,
    timestamp_ms: timestamp,
    model_id: model ? String(model) : "unknown",
    input_tokens: inputTokens,
    total_input_tokens: inputTokens + cacheRead + cacheWrite,
    cache_read_tokens: cacheRead,
    cache_write_short_tokens: short !== 0 ? short : cacheWrite,
    cache_write_long_tokens: long,
    output_tokens: toInt(get(flat, "output")),
    reasoning_tokens: toInt(get(flat, "reasoning")),
    trace_id: trace ? String(trace) : undefined,
    session_id: session ? String(session) : undefined,
    feature: feature ? String(feature) : undefined,
    function_id: functionId ? String(functionId) : undefined,
    status,
    error_code: error_code ?? undefined,
    duration_ms: durationRaw !== null ? toInt(durationRaw) : undefined,
    reported_cost_usd: toFloat(get(flat, "cost")) ?? undefined,
    service_tier: (truthyText(get(flat, "service_tier")) || "standard").toLowerCase(),
    iteration_index: toInt(get(flat, "iteration")),
    provider_request_id: requestId ? String(requestId) : undefined,
    eligible_prefix_tokens: toInt(get(flat, "eligible_prefix")) || undefined,
    prefix_hash: prefixHash ? String(prefixHash) : undefined,
    billing_mode: (truthyText(get(flat, "billing")) || "payg").toLowerCase(),
    usage_completeness: truthyText(usageCompleteness) || "complete",
    cache_miss_reason: cacheMissReason ? String(cacheMissReason) : undefined,
    deployment_id: deployment ? String(deployment) : undefined,
    tool_error_count: toInt(get(flat, "tool_errors")),
    tool_call_names: [],
  };
}

function toolEventFrom(record: Row): ToolEvent | null {
  const flat = flatten(record);
  const name = get(flat, "tool_name");
  if (!name) return null;
  const trace = get(flat, "trace");
  const functionId = get(flat, "function");
  const status: ToolStatus = truthyText(flat["status"] ?? "ok").toLowerCase() === "error" ? "error" : "ok";
  return {
    timestamp_ms: parseTimestamp(get(flat, "timestamp")),
    tool_name: String(name),
    trace_id: trace ? String(trace) : undefined,
    function_id: functionId ? String(functionId) : undefined,
    tool_call_id: truthyText(flat["tool_call_id"]),
    args_hash: optionalString(flat["args_hash"]),
    result_hash: optionalString(flat["result_hash"]),
    error_code: truthyText(flat["error_code"]) || undefined,
    entered_model_tokens: toInt(get(flat, "entered_model_tokens")) || undefined,
    duration_ms: toInt(get(flat, "duration")) || undefined,
    output_bytes: toInt(get(flat, "output_bytes")) || undefined,
    status,
  };
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

function parseCsv(text: string, delimiter: string): Row[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length === 0) return [];
  const header = splitCsvLine(lines[0], delimiter);
  const rows: Row[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === "") continue;
    const fields = splitCsvLine(line, delimiter);
    const row: Row = {};
    for (let column = 0; column < header.length; column += 1) {
      row[header[column]] = column < fields.length ? fields[column] : null;
    }
    rows.push(row);
  }
  return rows;
}

interface Rows {
  rows: Row[];
  detected: string;
  skipped: number;
}

function windowDaysOf(start: number | null, end: number | null): number {
  if (start === null || end === null) return 1.0;
  return Math.max(1 / 24, (end - start) / 86_400_000);
}

function readRows(path: string): Rows {
  const text = readFileSync(path, "utf8").trim();
  if (!text) return { rows: [], detected: "jsonl", skipped: 0 };
  const extension = extname(path).toLowerCase();
  if (extension === ".csv" || extension === ".tsv") {
    const delimiter = extension === ".tsv" ? "\t" : ",";
    return { rows: parseCsv(text, delimiter), detected: "csv", skipped: 0 };
  }
  let payload: unknown = undefined;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (Array.isArray(payload)) {
    return { rows: payload.filter(isPlainObject), detected: "jsonl", skipped: 0 };
  }
  if (isPlainObject(payload)) {
    for (const key of ["events", "data", "results", "observations", "logs"]) {
      const list = payload[key];
      if (Array.isArray(list)) {
        return { rows: list.filter(isPlainObject), detected: "jsonl", skipped: 0 };
      }
    }
    return { rows: [payload], detected: "jsonl", skipped: 0 };
  }
  const rows: Row[] = [];
  let skipped = 0;
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown = undefined;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    if (isPlainObject(parsed)) rows.push(parsed);
    else skipped += 1;
  }
  return { rows, detected: "jsonl", skipped };
}

export function loadTraces(path: string, fmt?: string): TraceSet {
  const { rows, detected, skipped: initialSkipped } = readRows(path);
  const source = path.split(/[\\/]/).pop() ?? path;
  const events: LlmEvent[] = [];
  const toolEvents: ToolEvent[] = [];
  let skipped = initialSkipped;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const tool = toolEventFrom(row);
    if (tool !== null) {
      toolEvents.push(tool);
      continue;
    }
    const event = eventFrom(row, index, source);
    if (event === null) {
      skipped += 1;
      continue;
    }
    events.push(event);
  }
  events.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  let start: number | null = null;
  let end: number | null = null;
  for (const event of events) {
    if (start === null || event.timestamp_ms < start) start = event.timestamp_ms;
    if (end === null || event.timestamp_ms > end) end = event.timestamp_ms;
  }
  return {
    format: fmt ? fmt : detected,
    source_path: path,
    events,
    tool_events: toolEvents,
    skipped_rows: skipped,
    window_start_ms: start,
    window_end_ms: end,
    windowDays(): number {
      return windowDaysOf(this.window_start_ms, this.window_end_ms);
    },
  };
}

export function loadMany(paths: string[]): TraceSet {
  let merged: TraceSet | null = null;
  for (const path of paths) {
    const part = loadTraces(path);
    if (merged === null) {
      merged = part;
      continue;
    }
    merged.events.push(...part.events);
    merged.tool_events.push(...part.tool_events);
    merged.skipped_rows += part.skipped_rows;
    merged.events.sort((a, b) => a.timestamp_ms - b.timestamp_ms);
    const starts: number[] = [];
    if (merged.window_start_ms !== null) starts.push(merged.window_start_ms);
    if (part.window_start_ms !== null) starts.push(part.window_start_ms);
    const ends: number[] = [];
    if (merged.window_end_ms !== null) ends.push(merged.window_end_ms);
    if (part.window_end_ms !== null) ends.push(part.window_end_ms);
    merged.window_start_ms = starts.length > 0 ? Math.min(...starts) : null;
    merged.window_end_ms = ends.length > 0 ? Math.max(...ends) : null;
  }
  if (merged === null) throw new Error("no trace files");
  return merged;
}
