---
title: Inference and model routing
description: How Bound chooses an eligible model location, relays inference, and shapes provider context.
---

Bound can send a model request to different model services and locations. A **backend** is
a configured connection to a model service. A **host** is a Bound instance in the cluster.
The **loop host** coordinates the agent turn, while the **inference host** owns the backend
that serves a particular model request. These can be the same host or different hosts.

**Routing** chooses an eligible backend and host to serve a request while keeping the agent
loop on the loop host.

## Routing decisions

Each host advertises the models and capabilities available through its configured backends.
Bound combines those advertisements into a cluster inventory and evaluates the request
against it.

The decision has three broad questions:

1. **What did the turn request?** An omitted model and `"default"` use the cluster
   `default` role. An unavailable configured default fails the turn rather than switching
   models. The host's bootstrap default applies only when that role is unset. A hint that
   names a [role or alias](/bound/reference/configuration/#routingmodel_roles) follows that
   mapping to a logical model (an exact backend id always beats an alias of the same name);
   otherwise a named model narrows the eligible inventory directly.
2. **Which backends are eligible?** Eligibility depends on the advertised model, provider
   capabilities, and current backend configuration.
3. **Where can the request run?** Bound gathers every eligible route for the model across
   the loop host and the live remote hosts into one pool and ranks them deterministically:
   local routes before remote routes, with ties broken by a stable route identity. When a
   route fails with a rate limit, server error, or transport fault, the turn fails over to
   the next ranked route for the same model, on any host. A turn is never substituted onto a
   different model by a route failure.

When the selected backend is remote, the loop host relays its assembled context to the
inference host and streams the response back. The inference host serves the request without
reconstructing the turn from replicated state. See [State, consistency, and multi-host
operation](/bound/concepts/sync/) for the distinction between inference relay and state
replication.

A selected backend or relay can be unavailable, reject the request, or lack a required
capability. Bound reports a failure when a route cannot complete; retry and recovery behavior
belongs to the [agent loop and work lifecycle](/bound/concepts/agent-system/).

## Local and hosted backends

A backend can use a model service running locally or a hosted provider API. Providers differ
in authentication, model discovery, request controls, and prompt-cache support. See
[Model providers](/bound/getting-started/model-providers/) for setup and the
[configuration reference](/bound/reference/configuration/#model_backendsjs--model_backendsjson) for
backend fields.

A backend's metadata (context window, output limit, capabilities, and pricing) resolves in
a fixed precedence: explicit values in `model_backends` config win, then the provider's own
discovery API, then the `models.dev` fallback registry. `context_window` and
`max_output_tokens` are optional overrides. Set them to cap a value below what the provider
or `models.dev` reports, or for a model neither source knows. A backend whose context window
resolves from none of the three sources stays unready and unroutable. A reported output limit
that approaches the whole context window is capped to leave room for the prompt, and an
explicit `max_output_tokens` override is always honored.

The same precedence resolves each model's display name across Bound's interfaces: a
provider-published name first, then the `models.dev` name, then the raw provider model ID.

## Provider-specific request handling

### Prompt caching

For providers that support prompt caching, Bound separates context that usually stays the
same from content that changes each turn, reducing how much unchanged prompt content the
provider processes again. Cache warming can refresh an active thread's provider cache before
expiry, trading an additional request for a greater chance of reuse. See the [configuration
reference](/bound/reference/configuration/) for cache support and settings.

Providers differ in cache behavior, so Bound adapts per route:

- **Request.** When a provider supports a cache-lifetime setting, Bound sends the configured
  `cache_ttl` value and omits it if the provider does not accept it.
- **Observe.** Bound records cache-read and cache-write token counts, including a per-lifetime
  write split when the provider reports one.
- **Price.** Bound prices cache writes from a provider-reported charge when one exists, then
  from published per-lifetime prices, falling back to the default lifetime's rate when no
  breakdown is reported.

### Reasoning controls

Some providers expose controls such as an effort level, adaptive reasoning, or a fixed
thinking budget. Bound passes supported controls through the selected backend, but their
meaning and availability remain provider-specific. A fallback route must support the
capabilities the turn requests, and controls can behave differently across providers.

A backend's reasoning request comes from its own config first. When a backend sets no
`thinking`, Bound derives one from the model's published reasoning metadata: a model that
advertises no reasoning gets none, and a model that advertises a toggle, an effort ladder, or
adaptive thinking gets that mode enabled.

A backend's `effort` level is adjusted to the nearest value the model lists, so a level doesn't
error on a model that lacks that exact value. There is no cluster-wide effort default: a backend
with no `effort` and no per-model runtime setting sends none, and the provider's default applies.

### Route failures and model refusals

A request can end in two distinct ways that both stop the turn. Bound separates them
because they call for opposite responses.

A **route failure** means the chosen backend or relay could not complete the request: a
transport fault, a rate limit, a server error, or a malformed request. Bound can retry a
route failure on another eligible route for the same model. When a route failure interrupts
a response that had already started streaming, Bound preserves the partial text as a
separate note so the work is not lost.

A **model refusal** means the request reached the model and its safety or policy classifier
declined to answer. Each backend maps its provider's refusal signal to one normalized
outcome before routing decides what to do.

A refusal is a decision by the model, so retrying the same model on another route cannot
change it:

- A refusal never retries the same model on another route and never marks a route
  unhealthy.
- Bound keeps any partial text the model produced before the refusal out of the
  conversation history.
- When no fallback model serves the turn, an operator alert reports the refusal with the
  provider's category and explanation when the provider supplies them.

### Refusal fallback

When a refusal can be substituted, Bound can answer the turn on a different model instead
of stopping. Each logical model has a **fallback policy**:

- **Automatic** (the default) uses the provider's own server-side fallback when it offers
  one, and otherwise walks the cluster's default fallback list.
- **Custom** walks an operator-declared list of models in order.
- **Never** shows the refusal and substitutes nothing.

A candidate model is skipped when it cannot meet the capabilities the turn needs. Some
refusals are fixable in the prompt, such as a request for reasoning the model won't expose.
Bound surfaces those directly instead of trying another model that would decline for the same
reason. A [hard-pinned](#hard-route-pins) turn never substitutes.

After a substitution succeeds, the thread stays on the substitute model while its
prompt-cache window is warm, then returns to the original model. Auxiliary agents and Yard
`infer()` calls resolve their own fallback chain per request.

Some providers also issue a short-lived **fallback credit** on a refusal, which lets Bound
retry a different model against the same prompt cache without paying to process the prompt
again. Bound uses a credit only when the next candidate is served by the same endpoint, and
otherwise falls back to an ordinary substitution.

A turn that refuses and then substitutes runs more than one model attempt. Bound records
each attempt separately, and the thread's cost view attributes spend to the model that
incurred it.

## Route health and recovery

Each host tracks route health locally without replicating it across the cluster. When a route
fails with a rate limit, quota exhaustion, authentication error, server error, malformed request,
or transport fault, the host moves the turn to the next ranked route for the same model and backs
off the failed route. The wait grows after repeated failures, or honors the provider's
`Retry-After` or usage-limit reset time when reported. Once the backoff expires, the host tries
the route again and returns it to normal rotation if it succeeds. When every route fails, the
surfaced error lists each route and its cause.

Some providers reject a model on one account while the same model works on another. Amazon
Bedrock, for example, rejects a model with "data retention mode '<mode>' is not available for
this model" when that account's data-retention setting does not permit it. Bound treats this
as the route being unavailable for that model: the request moves to the next route for the
same model without an error, and the rejecting route stays out of rotation for several hours
so later requests skip it. A Bedrock Mantle account that lists a model as unavailable never
advertises it. Bound does not change retention settings; enabling the model on that account
remains an operator decision. When every route fails, the surfaced error names the rejecting
route and points at that account's or project's data-retention setting. Keeping retention
disabled and serving the model from another route is also a valid choice.

When a usage or rate limit hits the only route left for a model and the provider reports a reset
time, the turn parks until the reset and then resumes. Sending a message, switching models, or
cancelling the thread drops the pending resume. A host that does not have the thread yet waits for
it to sync, and raises an advisory after a day. If the turn has not resumed by then, send a message
on the thread to continue the work.

If every route for a known model is in backoff, drained, or on an offline host, the turn reports
each route's state. Interactive threads keep retrying until a route recovers, the operator
cancels, or the thread's model changes; scheduled tasks end as failed and wait for their next
scheduled run.

Failures that need operator action, such as unrecoverable authentication errors or repeated
malformed-request errors, raise an operator alert while automatic recovery continues.

Cluster-wide routing preferences replicate to every host, so a thread sees the same routing
decision wherever its next turn runs.

### Route order

An operator can declare a preferred order of routes for a logical model. Listed routes rank
first in their declared order, and any other eligible route follows, ordered by locality and
then route identity. A listed route that is offline, unhealthy, or missing a required
capability is skipped.

### Drains

An operator can **drain** a route by its identity. A drained route is removed from every
candidate list and from recovery trials until the operator un-drains it. Draining is the
manual counterpart to automatic health backoff: health transitions never set or clear a
drain, and a drain never expires on its own. A thread using a drained route moves to the
next ranked route on its next turn.

### Thread stickiness

After a thread runs a turn on a route, it stays on that route while the route remains
eligible and the turn is still within the route's prompt-cache window. Stickiness holds even
when a higher-ranked route recovers in the meantime, and it holds across hosts. This keeps a
warm thread on its warm cache instead of flapping back to a recently recovered route. Once
the cache window goes cold, or the sticky route becomes ineligible, the thread resolves from
the ranked list again. Only a successful prior turn pins a thread.

After a [refusal substitution](#refusal-fallback), stickiness applies to the substitute
model until its cache window goes cold.

### Hard route pins

A thread, scheduled task, or auxiliary invocation can **pin** a single route for debugging.
A pin is expressed in the model hint as `logical_model@RouteId`, or `@RouteId` to pin a route
regardless of its logical model. A pinned call considers only that route: route failover and
model substitution are both disabled, and any route error or model refusal surfaces verbatim.
If the pinned route no longer exists anywhere in the cluster, the call fails with an error.

### Route and model removal

Routes and models come and go as providers are added, removed, or temporarily lose their
lineup. Bound keeps operator preferences through temporary outages.

**Removing one route of several.** When a host drops a route, threads sticky to it move to
the next ranked route for the same model. Any route order, drain, alias, or fallback-list
entry that named the route stays in place as a dormant entry that the operator can delete if
the route is gone permanently. A provider that comes back restores those entries without
reconfiguration. A hard pin on the removed route fails with an error.

**Removing the last route for a model.** A model is decommissioned once no host in the
cluster advertises it. It leaves the picker for new threads and tasks, and existing threads
that target it stay readable and prompt the operator to choose another model. Scheduled tasks
that name the model directly park, and an advisory reports every role, alias, auxiliary
agent, or task that points at it. A task scheduled with `allow_fallback: true` runs on the
first resolvable model in the fallback chain instead. Historical turn records keep the model
and route that originally served each turn.

A host that is still running its first model discovery for a provider after startup does not
count as having removed that provider's models. Until the first discovery attempt finishes, a
thread or task naming a model the host has not listed yet waits for it instead of reporting the
model decommissioned. If that attempt fails, for example because the provider's credentials have
expired, the host keeps retrying in the background but reports missing models normally.

**When the model comes back.** Once any host advertises a ready route again, the model
reappears in the picker and existing threads resume on their next turn. Parked tasks stay
parked until the operator resumes them deliberately.

See the [configuration reference](/bound/reference/configuration/#replicated-control-state)
for the cluster-wide default-model role and fallback-list keys.
