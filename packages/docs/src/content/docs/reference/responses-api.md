---
title: Responses API
description: Request, response, stream, error, and model-resolution behavior for Bound's stateless inference endpoint.
---

`POST /v1/responses` is Bound's stateless, OpenAI Responses-compatible inference endpoint.
Use it when a client supplies model input and manages conversation and tool state itself.

## Responses API compared with the agent interface

The Responses API provides model inference without the stateful context and tool execution
of Bound's agent interface.

| Capability | Bound agent interface | `POST /v1/responses` |
| --- | --- | --- |
| Execution path | Runs the Bound agent loop | Calls the model router directly |
| Context | Loads agent context, including persona, memory, skills, and history | Uses only the request's `instructions` and `input` |
| Conversation state | Managed by the agent interface | Not stored; the caller sends the complete conversation |
| Tool lifecycle | The agent can execute tools | The caller provides tool definitions, executes returned calls, and sends results in a later request |
| Model routing | Can use cluster models | Can resolve any cluster model, including one served by another host |

## Request

Send JSON to `POST /v1/responses`:

```bash
curl http://localhost:3001/v1/responses \
  -H "Content-Type: application/json" \
  -d '{
    "model": "opus",
    "input": "What is the cant deficiency on a 500系 at 300 km/h?",
    "stream": false
  }'
```

### Request fields

The endpoint accepts the subset of the Responses schema that maps to Bound model input.

| Field | Type | Default | Meaning |
|-------|------|---------|---------|
| `model` | string | router default | Model id to resolve. `"default"` and omitted both use the cluster default role, or the host's bootstrap default when no role is set. A model held by another host relays over the cluster transport. |
| `input` | string \| item[] | none | A string is one user turn. An item array carries the complete conversation. |
| `instructions` | string | none | Maps to the system prompt. |
| `tools` | tool[] | none | Responses-flat function tools: `{ type: "function", name, description?, parameters }`. |
| `tool_choice` | string \| object | `"auto"` | Forwarded to the driver when tools are present. Echoed on the response for strict software development kit (SDK) parsers. |
| `parallel_tool_calls` | boolean | `true` | Echoed on the response. The driver ignores it for now. |
| `reasoning.effort` | string | per-model | Maps to effort (`low`, `medium`, `high`, `xhigh`, or `max` for Anthropic). |
| `max_output_tokens` | number | per-model | Caps output length. Clamped to the model's own maximum-output ceiling. |
| `temperature` | number | per-model | Sampling temperature. |
| `top_p` | number | per-model | Nucleus sampling. |
| `stream` | boolean | `false` | `true` returns a server-sent event (SSE) stream; `false` returns one JSON response. |

### Input items

`input` is either a string or an array of items. Message items carry `role` and `content`.
Tool calls, tool results, and reasoning are standalone item types without `role`.

| Item type | Fields | Meaning |
|-----------|--------|---------|
| Message | `role`, `content` | A conversation message with the supplied role |
| `function_call` | `type`, `call_id`, `name`, `arguments` | A function the model asks the caller to run |
| `function_call_output` | `type`, `call_id`, `output` | The caller-provided result for the matching function call. `output` is a string or a parts array; parts use the same handling as message content below, so an `input_image` screenshot reaches the model as an image rather than as text. |
| `reasoning` | `type`, `summary`, `encrypted_content` | A reasoning item from an earlier response, replayed as part of the conversation. The endpoint attaches it to the assistant turn that follows it. |

Replay `reasoning` items exactly as an earlier response returned them. For models that return
`encrypted_content`, the replayed item restores the model's prior reasoning state across
stateless requests; dropping the items degrades multi-step tool use. A reasoning item
followed by a user or developer message, or by nothing, is dropped.

Encrypted reasoning is bound to the provider that minted it. When a request routes to a different
provider than the one that produced an `encrypted_content` item, Bound strips the incompatible
encrypted payload automatically.

Message `content` is either a string or a parts array. The endpoint handles these part types:

| Part type | Handling |
|-----------|----------|
| `input_text` / `output_text` / `text` | Used as text content |
| `input_image` with inline `data:` URL | Used as image content |
| `input_file` with inline `data:` URL | Used as document content |
| `input_image` / `input_file` with `file_id` / `file_url` / HTTP `image_url` | Replaced with a text placeholder; the endpoint has no file store and leaves external references unfetched. |

### Tool lifecycle

The endpoint sends tool definitions and tool choice to the model, but it does not execute a
returned function call. The caller owns the lifecycle:

1. Send the conversation and `tools`.
2. Read returned `function_call` items and execute the named functions outside Bound's agent
   loop.
3. Send the complete conversation again, including each returned `reasoning` item, each
   `function_call`, and its matching `function_call_output` identified by `call_id`.

The endpoint does not retain earlier calls, outputs, or reasoning between requests.

### Ignored and rejected fields

Unrecognized fields are ignored for compatibility with clients that send a richer Responses
schema.

Two recognized stateful fields are explicitly rejected rather than ignored:
`previous_response_id` and `conversation`. A request containing either field returns `400`.
Bound does not store Responses API conversations, so send the complete conversation in
`input` on every request.

## Response

### Non-streaming response

Omit `stream` or set it to `false`. The endpoint collects the model stream internally and
returns one OpenAI-compatible `Response` object. The response includes model output and
usage information, and its output entries can contain reasoning, text, or function calls in
model order. Reasoning entries carry the model's summary text and, for models that produce
it, `encrypted_content` for replay in a later request.

The response echoes `tool_choice` and `parallel_tool_calls` for strict SDK parsers.

### Streaming response

Set `stream` to `true` to receive an SSE stream. Each event uses this envelope:

```text
event: <type>
data: <JSON containing a monotonic sequence_number>
```

The following sequence illustrates the event boundaries. Delta events can repeat, and a
response can contain multiple reasoning, text, or function-call output items.

```text
response.created -> response.in_progress
  -> (reasoning) output_item.added(reasoning)
               -> response.reasoning_summary_text.delta (repeats as needed)
               -> response.reasoning_summary_text.done
               -> output_item.done
  -> (text)     output_item.added -> content_part.added
               -> response.output_text.delta (repeats as needed)
               -> response.output_text.done
               -> content_part.done -> output_item.done
  -> (tool call) output_item.added(function_call)
               -> response.function_call_arguments.delta (repeats as needed)
               -> response.function_call_arguments.done
               -> output_item.done
  -> response.completed   (or response.failed on error)
```

The endpoint sends a heartbeat every 5 seconds until the first model output, including while it
waits to retry.

## Errors

| Condition | Result |
| --- | --- |
| Request contains `previous_response_id` or `conversation` | `400` |
| Requested model is unknown | `404` |
| Requested model is unavailable | `503`, with `Retry-After` when Bound knows when it will try the model again |
| A field or file that Bound can't send to the model, such as a negative `max_output_tokens` or a file type the provider doesn't accept | `400` |
| Prompt is longer than the model's context window | `400` |
| Request is too large for the provider | `413` |
| Provider's rate, usage, or credit limit is reached | `429`, with `Retry-After` when the provider states a wait |
| Any other provider error | `502` |
| Streaming fails after the SSE response starts | Terminal `response.failed` event |

The provider statuses in this table apply to non-streaming requests. A streaming request has
already returned `200`, so it reports every provider error as `response.failed`. Its `code` is
`rate_limit_exceeded`, `invalid_request_error`, or `server_error`.

Error messages include the provider's own text only when it explains what is wrong with the
request. For other failures, read the provider's text in the logs of the host that received the
request.

Bound retries a rate limit or server error up to twice, as long as the model has not produced any
output. After text, reasoning, or a tool call, it returns the error instead. It doesn't retry a
model route that is cooling down after earlier failures. It never waits more than
30 seconds for a provider's stated reset. A rate limit with a longer wait is returned at once.

If the provider rejects a sign-in that Bound can renew, Bound renews it and sends the request once
more, as long as the model has not produced any output. The host that runs the request does this, so
it also works for a model on another host. If the provider rejects the renewed sign-in too, Bound
pauses the route.

Renewing a sign-in can take up to 30 seconds. For a model on another host, the renewal and the second
attempt must produce the first output within 60 seconds of the request being sent to that host.
Otherwise Bound tries the next host that serves the model, or returns an error if there is none.

A request that still fails because of a limit, a rejected credential, a server error, or a
connection problem makes Bound pause that model route, for agent turns as well as API requests.
Until the pause ends, Bound uses another route for the model if there is one. Otherwise it returns
`503`, except that it still tries a route on another host unless the provider stated when the limit
resets. Requests that fail together count as one failure, so they don't make the pause longer.

When several hosts can serve the model and one of them fails before another answers, Bound pauses
only the route on the host that failed.

A canceled or invalid request doesn't pause the route, on this host or on the host that runs it.
Neither does an error that doesn't clearly come from the route, such as an unspecified error that
the provider reports after it starts to respond. A route that is set up incorrectly and answers every
request with `400` or `404` isn't paused either, because those errors look the same as an invalid
request. A `403` does pause the route, even if the provider returned it because of the request's
content.

## Model resolution

The endpoint uses the same model-resolution path as the agent loop. It checks local backends
first. If another host serves the requested model, inference streams over the relay
transport. Local and relayed inference have the same response shape, so the client cannot
tell from the response which host served the request.

For `model`, `"default"` and omission both select `routing.model_roles.default`, falling back to the host's `model_backends` default only when that role is unset. The [Errors](#errors)
table lists failures for unknown or unavailable models.

## From inside `bms_bash`

Commands in a `bms_bash` guest reach this host's Responses API at `http://bound/v1/responses`
(and the model list at `http://bound/v1/models`), even when the guest's network is jailed or
limited to an `allowed_hosts` list. Only those two paths answer on `bound`, and only on port 80;
the web API and every other service on this host stay unreachable from the guest, including
through a name that resolves to `127.0.0.1` or to the host's own addresses. BMS-jailed MCP
servers do not get this route.

The internal listener also [rejects cross-origin browser requests](/bound/reference/http-api/).
Guest commands such as `curl` can still call it without an `Origin` header.

```bash
curl http://bound/v1/responses \
  -H "Content-Type: application/json" \
  -d '{ "model": "default", "input": "Summarize /home/user/notes.md" }'
```

## Usage and cost

Bound records every call's token usage and cost separately from agent turns, so API traffic
never counts toward a thread's cost or a task's daily budget. `GET /api/metrics` reports it
under `apiUsage`, split by source: `http` for calls on the web port and `bms` for calls from
inside `bms_bash`. A call no pricing layer can price records an unknown cost, not $0.

Each request has one usage record, including any retries. Bound has no token counts for an attempt
that fails, so the record doesn't include them, even if the provider bills for the attempt. The log
has a line for each retry.

## Client configuration

The default web server listens only on loopback. Bound accepts any bearer token so clients that
require an API-key value can connect, and ignores the value. The network boundary provides access
control. See [Security boundaries](/bound/concepts/security-boundaries/) before exposing the
endpoint beyond its default network boundary.

### OpenAI Python SDK

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="unused",
)

response = client.responses.create(
    model="opus",
    input="Hello!",
)
print(response.output_text)
```

### Polytoken

Configure a custom OpenAI-compatible provider that uses the Responses protocol:

```yaml
providers:
  bound-responses:
    kind:
      type: custom_open_ai_compatible
      name: openai
    url: http://localhost:3001
    auth:
      type: no_auth
    protocol: openai_responses
```

Then point model entries at the `bound-responses` provider.
