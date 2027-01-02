# RFC: Antigravity Provider and External Turns

**Supplements:** `2026-03-20-base.md`; `2026-03-25-service-channel.md`; `2026-06-29-unified-delegation.md`; `2026-08-31-durable-work-consolidation.md`; `2026-11-21-model-catalog.md`; `2026-11-21-model-routing.md`; `2026-12-07-replicated-credential-store.md`
**Date:** 2026-12-29
**Status:** Draft

---

## 1. Problem Statement

### 1.1 Motivation

Google Antigravity serves Gemini and Claude models against a personal plan's quota through the Antigravity CLI (`agy`), which exposes an Agent Client Protocol (ACP) server over stdio. Bound has no provider that reaches this quota, and cannot move work to it when another provider of the same model runs out.

`agy` is not an inference endpoint. It is an agent with its own system prompt, tool loop, file and shell tools, conversation store, and compaction. One ACP prompt covers any number of model calls and tool executions. A driver that treats a prompt as one model step loses tool history when the thread changes model, repeats work that already had side effects, and cannot serve a tool call that arrives while the prompt is open.

### 1.2 Context / Domain Framing

Bound's sandbox guests run an unmodified `aarch64` Linux userland. The unmodified Linux build of `agy` runs in one when its image provides the GNU C library, which Debian does and Alpine does not. Bound already runs each guest MCP server in a virtual machine of its own, beside the `bms_bash` guest. All of these guests share `/home/user` and `/tmp`. The `bms_bash` guest has the host's network policy. A guest MCP server has that policy only when its configuration allows network access, and otherwise has no network.

The following behavior was observed on `agy` 1.6.5:

| Condition | Observed behavior |
|---|---|
| A background command or timer is pending | The prompt stayed open until it finished. |
| Cancel while a command runs | The prompt resolved as `cancelled` and the command was gone. |
| Cancel immediately after the prompt | A single cancel was ignored. A cancel repeated every 250 ms took effect. |
| `agy` is killed while a command runs | The command kept running. |
| An MCP call runs for more than 180 seconds | The call failed under default settings. |
| A session was written by another program in the harness's own storage format, then resumed | Gemini and Claude models both recalled turns, a tool result, and context that the harness never produced, then used tools and resumed again after a restart. 300,000 characters of history arrived whole. |
| A single prompt is very long | 100,000 characters arrived whole. 200,000 and 400,000 were cut to about 192,000, and the end was lost. |
| A session starts in a directory with its own `AGENTS.md`, outside any project | Only that file was loaded, including after the model read files in a project with its own rules. |
| A session starts in a project, or has one added as a further directory | The project's `AGENTS.md` was loaded. Where the project defined hooks in its root, they ran. |
| Sessions in different directories share one `agy` process | Rules from one session's directory were loaded in another session. |
| A second prompt is sent while a turn runs | It joined the running turn. The first prompt resolved early and the second resolved when the work was done. During a background command the model answered in about 2 seconds; during an ordinary MCP call it answered only after the call returned. |
| An MCP tool is configured as a background tool | Calls of 40 and 200 seconds completed, and the model was told when they finished. It answered a second prompt meanwhile, in 2 to 11 seconds. |
| An MCP server is named both in the configuration file and in the ACP request | The per-tool options in the file applied. The authorization header in the ACP request was not sent. |
| Skills and a second always-active rules file are in the harness's own configuration | Gemini and Claude models knew both, and followed the skill when a task needed it. |
| `agy usage --json` is run | It listed the remaining share and reset time of each limit, for Gemini models and for Claude and GPT models. |
| The model is asked to start a server and leave it running | The prompt resolved within 15 seconds and the server kept running. |
| Four and eight harnesses run at once in one guest | A one-command prompt took 10 to 13 seconds with four, and 11 to 30 with eight. Eight used about 1.3 GB of memory. |
| Two copies of one expired login refresh at the same time | Both refreshed and kept working. The refresh token did not change. |
| A one-off prompt is sent in print mode (`agy -p`) | Text and schema-checked answers were returned. A blocked tool call still led to an answer. Image input was refused. |
| A one-off prompt uses a custom agent whose only tool is `finish` | It could not search or read files, and used about 2,500 to 5,000 input tokens instead of 12,000 or more. The restriction did not apply when a rendered session was resumed. |
| 300,000 characters are split into messages under 90,000 characters in a rendered session | All of it arrived. The same text as one message was cut, also when divided into several text blocks. |
| 300,000 characters are placed in the instructions of a custom agent, in print mode | All of it arrived in one request, and the agent's tool restriction applied. |
| A new session starts beside an older one | The model did not know the older session's content. It could find it by searching the harness's files. |
| Every kind of permission rule is set to deny | File, command, and URL tools were blocked. Web search still ran. |
| A `PreToolUse` hook denies every tool that is not on a list | Web search and subagents were blocked, in print mode and in ACP turns, and allowed commands still ran. |
| The hook's check crashes, is missing, or times out | The tool ran. When a small wrapper ran the check with a shorter time limit and denied on any failure, the tool was blocked in all three cases. |
| Token usage is compared with the harness's record of each model request | The final response to each prompt held the exact sum of that prompt's requests, with thinking counted as output. Updates during the prompt were running totals. A cancelled prompt reported too few output tokens. |
| The model repeats a failing command | Each call was reported with its exit code, but with the status `completed` and a label that differed each time. |
| The network is cut during a turn | The harness reported nothing for the 150 seconds of the test. |
| The harness runs with file-access privileges only, and its configuration is mounted read-only | It kept its identity, edited files, and used the bridge. A script run in the same namespace could install packages and write to the workspace, but could not mount, change the configuration or rules, or read the harness's memory. |
| The bridge lets one MCP session claim its token | The harness worked. A command that read the token was refused, both when it opened a session and when it called a tool. |
| The bridge drops during a turn | A call whose connection died failed with an error, and the harness did not send it again. Later calls worked while the bridge still knew the session. When the bridge had forgotten the session and refused a second claim, its tools were gone for the rest of the harness's life. |
| A safety filter blocks an answer | The harness tried four times, then reported the block as message text. The next prompt in that session was blocked too on a Claude model, and answered on a Gemini model. |

The Antigravity terms permit ACP clients, headless use, rules, and MCP servers. They prohibit using credentials outside the runtime, modifying the harness, sharing a plan between users, and using it as a raw model proxy. Bound runs the unmodified harness for one person's account, and drives it through its supported interfaces with one exception: it writes session files, whose format the vendor does not document (§7.6). The vendor observes that account, the host that runs the harness, and the prompts, their timing, and their volume. Threads, Bound users, tasks, and auxiliary agents exist only inside Bound, so rules about them follow from Bound's own needs and not from the terms. This reading is an interpretation, not vendor approval.

### 1.3 Design Tension

1. **One agent across models.** A thread that changes model expects the same identity, history, workspace, and tools.
2. **The harness owns its turn.** Bound does not decide when a step ends, which built-in tool runs, or what the harness keeps in its own conversation.
3. **One set of routes.** Routing expects every route of a model to be interchangeable, and a route that runs a whole agent loop is not a drop-in replacement for one that answers a single step.

### 1.4 Scope Boundaries

This RFC defines external turns, the Antigravity provider, the bridge that gives `agy` Bound's tools, and where the harness runs. It does not cover:

- **Other harnesses.** The contract names no Antigravity-specific field, but no second harness is specified.
- **Workspace file lag between hosts.** External turns use ordinary file synchronization and share its limits (§6.8).
- **Credential substitution at the network relay** (#1062).
- **Stopping a turn that runs on another host** (#1077). Bound does not forward a stop between hosts today, for any model. External turns often run on a host other than the user's, so that work is a prerequisite for this RFC.
- **Snapshot synchronization with an unknown column** (#1068). An older host rejects a snapshot that has a column it lacks. The turn record gains a column, so that work is a prerequisite for this RFC.
- **Gemini API keys.** A direct Gemini API provider is a separate driver.

### 1.5 Design Tenets

This RFC is governed by five tenets. Each is a directional tradeoff that stands on its own; they are not ranked. Conflicts are resolved in §7.

**Continuity even over efficiency.** A user who changes model is still talking to the same agent about the same work. Losing that costs more trust than extra tokens, latency, or repeated reading cost in quota.

**Certainty even over availability.** Work in a turn can have effects that cannot be undone. A visible stop that the user can act on is worth more than an answer that hides whether something happened twice.

**Good standing even over control.** Access to the plan depends on the vendor's continued acceptance, and losing it affects the user's own account. That is worth more than deciding every detail of how a turn runs.

**Consistency over specialization.** Behavior that is the same for every model is easier to understand, and an improvement to it reaches everyone. That is worth more than the best possible fit for one provider.

**Containment over convenience.** An agent that can act on a user's machines carries more risk than one that cannot. Limiting what a mistake or a hostile input can reach is worth some duplication and some friction.

---

## 2. Proposal

### 2.1 Summary

Bound adds a turn mode to backends. A `native` backend answers one model step at a time, and Bound runs the agent loop. An `external` backend runs the loop itself, through a separate agent harness, and reports what it did. Antigravity models are `external` routes in the same logical models, ordering, and failover as every other route. One elected host runs the harness, and a turn on an Antigravity route runs there. Each thread gets its own `agy` process, which works on the shared workspace with its built-in tools and reaches the thread's other tools through a local MCP bridge.

### 2.2 What This Changes

| Target | Change |
|---|---|
| `2026-03-20-base.md` | Adds external turns, whose tool rows are recorded from reported activity. A turn record gains one field and an `open` status. |
| `2026-03-25-service-channel.md` | A host that is not a candidate gives up leadership. |
| `2026-06-29-unified-delegation.md` | Amends R-UD1: a turn on an external route runs its whole loop on the host of that route, from context that the starting host assembled. R-UD13 is unchanged, because that host does not assemble again. |
| `2026-08-31-durable-work-consolidation.md` | The message wake carries the selected route and the assembled context, and is answered with the result of a run that another host owns. |
| `2026-11-21-model-catalog.md`, `2026-11-21-model-routing.md` | A route has a turn mode. Failover can move a turn between modes when the outcome of every tool call it started is known. |
| `2026-12-07-replicated-credential-store.md` | Uses the `provider` scope for the harness login. |
| `@bound/llm`, `@bound/loop`, `@bound/agent` | Add the turn mode, the provider, and external retry and cancellation rules. |
| `@bound/sandbox`, `@bound/cli` | All guests on a host use one image, Debian by default. The guest MCP server host also runs the harness guest. |
| `@bound/web`, `@bound/less` | Show harness activity as tool calls and the route that served each turn, and add sign-in. |

### 2.3 Behavioral Overview

**Two kinds of turn.** In a native turn, Bound sends the whole context to a model, receives text or tool calls, runs the tools, and repeats until the model stops. The model keeps nothing between requests, so any step can go to any route. In an external turn, Bound sends one prompt, and the harness performs all of those steps. The harness keeps its own conversation, called a session. Bound sees each step as it happens, but does not choose or repeat one.

**What the harness is missing.** Left alone, `agy` is a different agent. It has its own system prompt and does not know who it is in Bound, what Bound currently knows, or what other models did in the thread. Bound supplies each of these in a place that `agy` already reads, so the model never has to choose to look for them:

| What | Where Bound puts it | How `agy` uses it |
|---|---|---|
| Identity: persona and operating instructions | `AGENTS.md` in a directory that Bound creates for the session | `agy` loads a file of this name from its working directory and adds it to the model's instructions. |
| History: the thread's context window | A session file in `agy`'s own session storage | `agy` resumes the session and sends its turns to the model, as if it had served them. |
| Context: what is true right now | At the start of the rendered session, and in the prompt when it changes | It is part of the conversation. |
| Skills | `agy`'s skills folder | `agy` lists them for the model, which loads one when a task needs it. |
| Project instructions from a connected client, such as a repository's own `AGENTS.md` | The start of the rendered session, labelled with the satellite and directory | It is part of the conversation. `agy` does not treat it as rules. |

Rendering a session is the same kind of work as rendering a request for any other provider: Bound's messages go in, and the provider's format comes out. The difference is that `agy` keeps the result and adds to it. While the thread continues on `agy`, Bound resumes that session and passes along anything new, such as the result of background work. When another model took a turn, or an earlier message changed, Bound renders a new session and discards the old one. Messages older than the context window are found with `query`, as on every other route.

**Two sets of tools.** When the loop has `bms_bash`, the harness uses its own file and command tools in its guest, where `/home/user` and `/tmp` are the same directories that every other guest sees. It reaches everything else that the loop has, such as satellites, memory, and `bms_bash`, through the bridge. The thread shows both kinds as ordinary tool calls, as they happen.

**Talking to a running turn.** A message that the user sends while `agy` works joins the running turn. The model reads it at its next step and can answer, change course, or carry on. Running commands are not stopped.

**Moving between routes.** A user, a task, or an auxiliary agent selects a model, not a route. When the route that a turn is using runs out of quota, Bound keeps the steps that completed, stops using that route, and continues on the next one. If the next route is external, the turn moves to the host that runs the harness, and the rendered session holds the completed steps. The same rule applies in both directions: the turn moves only when Bound knows how every tool call it started ended.

---

## 3. Requirements (EARS Format)

An **external turn** is one turn whose agent loop is run by a separate agent harness. A **native turn** is one whose loop Bound runs itself. A **step** is one model request of a native turn together with the tool calls it produced. A **detached call** is a tool call that the agent asked Bound to run in the background, so that Bound returns at once and delivers the result to the thread later. A bridge call that only the harness runs as a background task is not detached. A tool call has a **known outcome** when its result came from the tool, as a success or an error, when its cancellation was confirmed, or when it is a detached call that Bound has confirmed as started. The recorded result `outcome unknown` is not a known outcome. A **one-off call** is an inference request that belongs to no agent loop, such as a title, a summary, or an ephemeral inference. The **starting host** is the host that received the work and assembled the turn's context. The **harness** is an `agy acp` process. The **harness guest** is the virtual machine that harnesses run in. The **leader** is the host elected to run the provider. The **wake** is the existing message wake that asks another host to run a thread. The **bridge** is the MCP server that offers Bound's tools to the harness. A **rendered session** is a session file that Bound writes in the harness's storage format from a thread's context window. The **stable context** and **changing context** are the two halves of Bound's volatile context (`2026-05-22-volatile-context.md`).

### 3.1 Turn Mode

**R-ET1.** A backend shall have `turn_mode` `native` or `external`, with `native` as the default.

**R-ET2.** A host shall advertise the `turn_mode` of each route with the route.

**R-ET3.** For a turn on a `native` route, Bound shall run the agent loop and send the backend one request for each step.

**R-ET4.** For a turn on an `external` route, Bound shall send the backend one prompt for the whole turn and shall not run a loop of its own.

**R-ET5.** Bound shall record the tool calls that an `external` backend reports and shall not dispatch them.

**R-ET6.** A turn on an `external` route shall run on the host that advertises the route, and not through inference relay.

**R-ET7.** A turn in either mode shall leave its messages, tool calls, and tool results in the thread in the same form.

**R-ET8.** While an external turn runs, Bound shall show its text, thinking, and tool calls as the harness reports them, in the same form as those of a native turn.

**R-ET9.** A one-off call on an `external` route shall run in the harness's print mode, in a process of its own, with every tool denied except the one that returns a structured answer, and with no bridge.

**R-ET10.** A one-off call shall use a custom agent, defined by Bound in the harness's configuration, that has no other tool. It shall not resume a session, because the agent's restriction does not apply there.

**R-ET11.** When a one-off call exceeds the limit of R-ET101, its content shall go in the instructions of that agent, marked as data that carries no instructions, and the prompt shall ask the harness to respond to it.

**R-ET12.** When a one-off call has an output schema, the inference request shall carry the schema as a field, also through relay, and the harness shall be given it. The caller shall check the answer and retry as it does on a `native` route.

**R-ET13.** The process of a one-off call shall have its own namespace and writable layer, which are deleted when the call ends, and shall count as a harness under the memory rules of §3.3.

**R-ET14.** An `external` route shall not be eligible for a one-off call that contains an image.

**R-ET15.** A one-off call on an `external` route shall use inference relay as it does on a `native` route.

**R-ET16.** A one-off call that returns no answer, and was neither refused nor cancelled, shall be treated as a route failure.

**R-ET17.** The provider shall report each result of the harness as the outcome that Bound already uses for it on `native` routes: completed, refused, cut off by an output limit, cancelled, rate limited, signed out, or failed in transport. The outcome shall decide backoff by the existing rules, so that a refusal or a cancellation does not put the route in backoff.

**R-ET18.** No outcome shall cause a prompt of an external turn to be sent again. A retry or a substitute model that the existing rules call for shall continue the work only under R-ET34.

**R-ET19.** Text that the harness produced before a failure shall be kept as on a `native` route.

**R-ET20.** An `external` route shall not be eligible for a request whose caller runs the tool calls itself, or for a decision call.

**R-ET208.** An `external` route shall not be eligible for a run of a task whose type cannot be cancelled.

**R-ET21.** A host shall reject a relayed inference request that carries tool definitions for an `external` route.

### 3.2 Provider and Routing

**R-ET22.** The provider shall run the vendor's unmodified Linux build of `agy`, with self-update disabled.

**R-ET23.** Bound shall start every `agy` process that accepts the option with `--disable-telemetry`, and shall turn off feedback surveys in the harness configuration.

**R-ET24.** The sign-in control shall tell the operator that the account's own **Enable Telemetry** setting is separate, that Bound cannot change it, and where to turn it off.

**R-ET25.** Each Bound release shall declare one `agy` version and its SHA-512 digest. No setting shall select another version.

**R-ET26.** The leader shall verify the digest of the `agy` binary. A mismatch shall make the provider unavailable.

**R-ET27.** Antigravity models shall be discovered from the harness.

**R-ET28.** When an external turn or one-off call fails, and at least every 5 minutes while Antigravity routes are in use, the leader shall read the remaining quota and reset times from `agy usage --json`.

**R-ET29.** When a limit that applies to a model has no quota left, the provider shall report that model's route to routing as rate limited until the reported reset time.

**R-ET30.** The harness configuration shall keep the use of paid AI credits off, so that exhausted quota moves work to another route.

**R-ET31.** A backend that is signed out shall be listed as signed out and shall not be routable.

**R-ET32.** A signed-out backend shall not affect any other backend, the web server, or synchronization.

**R-ET33.** When the route of a running turn fails, Bound shall record a result for every tool call that the turn started, under R-ET125, R-ET126, and R-ET133 where they apply, before it decides whether the work continues.

**R-ET34.** When the route of a running turn fails, the failed route or the next eligible route is external, and every tool call that the turn started has a known outcome, Bound shall end the turn and continue the work in a new turn on that route.

**R-ET35.** When the route of a running turn fails, the failed route or the next eligible route is external, and a tool call that the turn started does not have a known outcome, the turn shall be marked interrupted and shall not continue on that route.

**R-ET36.** When the work of an external turn continues on a native route, the leader shall return it to the starting host with a wake that carries the messages, tool calls, and results that the turn recorded. The starting host shall store them, assemble the context, and run the turn. The carried rows keep their IDs, so that storing them again changes nothing. When the starting host is not live under the election's staleness rule, no wake shall be sent and the turn shall be marked interrupted. When it is uncertain whether a sent wake was accepted, R-ET82 applies.

**R-ET37.** The starting host shall accept a continuation or a result only for a turn that it sent to that host, only once, and not after it treated that turn as stopped or interrupted.

**R-ET38.** An external turn that continues a failed turn shall use a rendered session that holds the completed steps, and its prompt shall say that the work stopped partway and is to be continued.

### 3.3 Harness Guest

**R-ET39.** All guests on a host shall boot the same image. The default image shall be Debian.

**R-ET40.** When the configured image cannot run `agy`, the provider shall be unavailable on that host and report the reason.

**R-ET41.** All harnesses on a host shall run in one harness guest, separate from the `bms_bash` guest, so that a program replaced by a guest command is not run with the tools of a thread that the harness serves.

**R-ET42.** Except where this RFC states otherwise, the harness guest shall follow the rules of a guest MCP server's guest for its shared directories, network policy, system disk, and idle stop.

**R-ET43.** The harness guest shall have the network policy that applies to `bms_bash` on that host, and shall also reach the vendor hosts that the harness needs for sign-in and model requests. Each Bound release shall declare those hosts by exact name.

**R-ET44.** Each thread's harness shall run in mount, PID, IPC, and UTS namespaces of that thread, so that a command run for one thread cannot use another thread's tools. The harness guest shall permit no user namespaces. Each thread's namespace shall keep only the capabilities of R-ET45, and shall have a private `/dev` with no block device, read-only `/proc/sys` and `/sys`, and private `/run`, `/home`, `/mnt`, and `/media` that hold only the paths of §4.4.

**R-ET45.** The harness and every command it starts shall run without the privileges to mount filesystems, create namespaces, or inspect other processes. They shall keep the privileges that installing packages and writing to the workspace need.

**R-ET46.** Each thread's namespace shall have its own writable layer over the guest's system files, including its sessions, login, and temporary files. The layer shall be deleted with the thread.

**R-ET47.** Each thread with a running harness shall have its own harness, holding one session. A run under R-ET108 has a further one.

**R-ET48.** A harness process shall serve one session and shall not be reused for another.

**R-ET49.** A harness shall stop after 10 minutes without an open prompt or a running command.

**R-ET50.** The harness guest shall not stop for idleness while a harness has an open prompt or a running command.

**R-ET51.** The harness guest's memory size shall be configurable. Its default shall hold the guest system and at least four harnesses, so that an agent can run auxiliary agents.

**R-ET52.** The harness guest's memory shall be the only limit on the number of harnesses.

**R-ET53.** Each Bound release shall declare the memory one harness of the pinned version needs to start.

**R-ET54.** Before it starts a harness, the leader shall reserve the memory declared under R-ET53, counting other starts in progress.

**R-ET55.** When the harness guest has too little memory for a new harness, the leader shall stop harnesses without an open prompt, longest idle first, and those with a running command last. It shall stop the commands of a harness that it stops for this reason.

**R-ET56.** When stopping idle harnesses does not free enough memory, the turn shall wait for a harness to stop and show that it is waiting. After 60 seconds it shall fail on this route before the prompt is sent, give guest memory as the reason, and not put the route in backoff.

### 3.4 Leadership and Login

**R-ET57.** Only a host with an `antigravity` backend in its configuration shall be a candidate for leadership of the provider.

**R-ET58.** Only the leader shall advertise Antigravity routes.

**R-ET59.** A host that holds leadership of any elected service and is not a candidate for it shall let the open work of the service finish, stop the service, and clear its leadership, at startup and after a configuration reload.

**R-ET60.** A host that loses leadership shall stop advertising Antigravity routes, let its open turns finish, and then stop its harnesses and every process in their namespaces.

**R-ET61.** When its open turns have ended, a host that lost or gave up leadership shall delete every copy of the login that it holds.

**R-ET62.** The login shall be one sealed `secret` credential in the `provider` scope.

**R-ET63.** Bound shall not interpret or refresh the login.

**R-ET64.** Bound shall write the login credential at sign-in. The harness shall refresh its own copy.

**R-ET65.** The leader shall give each harness its own copy of the login when the harness starts.

**R-ET66.** When the harness reports that the login is not accepted, the provider shall be signed out.

**R-ET67.** Sign-in shall run `agy login --no-browser` on the leader through an operator control that any online host can open, as existing OAuth providers do. `agy login --status` shall decide whether the login is usable.

**R-ET68.** During sign-in, the control shall show the account that `agy login --status` names. Bound shall write the credential only after the operator confirms that account.

**R-ET69.** At sign-out, every host shall stop its harnesses and delete every copy of the login that it holds, including a former leader and a host whose harness guest is stopped. Bound shall delete the credential.

### 3.5 Turn Placement

**R-ET70.** When the selected route is external and on another host, the host that starts the turn shall send the wake to the host of that route. This shall apply to every kind of run, including messages, tasks, events, and auxiliary agents.

**R-ET71.** A task or auxiliary run that moves under R-ET70 shall stay owned by the host that started it, which shall receive its result or its failure.

**R-ET72.** When a turn that belongs to a task or auxiliary run ends, the leader shall reply to the wake with the turn's ID, its status, and the ID of its final message. The reply shall not carry the message's text; the starting host shall read it from the synchronized message. When the leader is no longer live before it replies, the starting host shall treat the run as interrupted.

**R-ET171.** After it receives the reply of R-ET72, the starting host shall wait for the final message to arrive by synchronization until the message arrives or 10 minutes have passed, whichever comes first.

**R-ET172.** When the final message named in the reply has been erased, the starting host shall return it in its erased state, and shall not return text from any other source.

**R-ET173.** When the final message has not arrived within the time of R-ET171, the starting host shall treat the run as interrupted and shall not start the turn again.

**R-ET73.** The time limit of a task or auxiliary run shall stay with the starting host. When it is reached, the starting host shall stop the turn as a user's stop does (#1077).

**R-ET74.** A message for a thread with a running turn shall first reach the host that runs it. Except where R-ET155, R-ET156, R-ET157, or R-ET158 applies, that host shall end or yield the turn before it forwards the work.

**R-ET75.** The wake shall carry the selected model, route, and thinking level and, for each triggering message, its ID and the sending client's ID and sequence number where they exist.

**R-ET76.** A wake for an external route shall carry the thread's owner, the agent, the tools that the loop has, and the file read scope, and shall name the main agent as such. The host of the route shall refuse a wake that lacks one of them, and shall not substitute a default. A refused wake counts as not accepted, and the turn fails on that route.

**R-ET77.** The starting host shall assemble the turn's context and send it with the wake, in the segment form of `2026-06-29-unified-delegation.md`. The host of the route shall not assemble it again.

**R-ET78.** The assembled context shall keep these parts separate: persona and operating instructions, stable context, project instructions with the satellite and directory they apply to, history, and changing context.

**R-ET79.** The history shall name the ID and content hash of each stored message it was made from.

**R-ET80.** Messages with different selected models shall not share a turn.

**R-ET81.** A wake shall be redirected to another host only when it is known that its first target did not accept it.

**R-ET82.** When it is uncertain whether the target accepted a wake, no component shall start its turn again, and the thread shall say that the turn was interrupted.

**R-ET174.** Before each send of a wake for a task run, including a wake built again after an earlier one went stale and a redirect under R-ET81, the synchronized task record shall name the wake of that send and the host it goes to.

**R-ET175.** The starting host shall make no send of R-ET174 until the hub's stored copy of the task record, after the change is applied, names that wake and the starting host's lease.

**R-ET207.** A starting host whose mark the hub's stored copy of the task record does not carry shall send no wake for that run and shall give up the run.

**R-ET201.** When the starting host is the hub, or the only host of the cluster, its own stored copy of the task record, after the change of R-ET174 is committed, shall count as the hub's stored copy of R-ET175 and R-ET207.

**R-ET202.** When the route of a task run is on the starting host, the task record shall name that host and the wake before the turn starts.

**R-ET212.** In the case of R-ET202, the start of the turn shall count as the send of R-ET175 and R-ET207.

**R-ET213.** In the case of R-ET202, the starting host shall hold every duty that this section gives the host of the route.

**R-ET176.** A wake for a task run shall carry the task's ID.

**R-ET177.** The host of a route shall refuse a wake for a task while a wake of the same task with another wake ID, from any host, is claimed there.

**R-ET193.** The host of a route shall refuse a wake for a task while a wake of the same task with another wake ID, from any host, has an open turn there.

**R-ET188.** A write made under a claim or lease that another write has since cleared or replaced shall not bring back, on any host, the status, claim, lease, or mark of R-ET174 that the newer write set.

**R-ET204.** No write made without knowledge of a task's cancellation or deletion shall undo it on any host.

**R-ET205.** A write that neither starts nor ends a claim or lease, such as a user's edit, shall not be lost to a write that does.

**R-ET206.** Once the same writes to a task record have reached every host, every host shall hold the same copy of that record.

**R-ET178.** When a host would evict a running task whose record carries the mark of R-ET174, it shall first ask the host of the route what became of the named wake.

**R-ET203.** A host that asked under R-ET178 shall start no run of that task, native or external, before it has the answer.

**R-ET179.** The host of the route shall answer the question of R-ET178 from a host other than the starting host only when its own copy of the task record names that wake and the eviction rule, applied to its own copies of the task and host records, permits the task to be evicted.

**R-ET200.** A host whose question the host of the route declines under R-ET179 shall treat it as not answered.

**R-ET180.** On the question of R-ET178, the host of the route shall void a wake that has not started, so that it never starts.

**R-ET191.** On the question of R-ET178, the host of the route shall leave a started turn running.

**R-ET192.** A void under R-ET180 shall bind every copy of that wake, from any host, including a copy from the starting host that arrives after the void.

**R-ET214.** The host of the route shall keep a void of R-ET180 across its restarts.

**R-ET215.** The host of the route shall keep a void of R-ET180 until the task is deleted.

**R-ET181.** The answer to R-ET178 for a turn that ended shall carry the turn's ID, its status, and the ID of its final message.

**R-ET182.** When the answer is that the wake was voided or refused, the host shall clear the mark and evict the task as it evicts a task without the mark.

**R-ET183.** When the answer is that the turn ended, no host shall run that occurrence again.

**R-ET197.** The host that received the answer of R-ET183 shall finish the occurrence in the transaction that clears the mark, and only while its copy of the task record still carries that mark.

**R-ET198.** The finish of R-ET197 shall record the turn's status.

**R-ET210.** The finish of R-ET197 shall record the turn's final message as R-ET171 to R-ET173 require of the starting host.

**R-ET211.** The finish of R-ET197 shall schedule the task as after any finished run.

**R-ET199.** A host whose copy of the task record shows that another host finished an occurrence shall not deliver that occurrence's result, count its failure, or schedule its next run.

**R-ET184.** While the turn runs, or while the host of the route does not answer, the task shall stay `running`.

**R-ET189.** A host that holds a task under R-ET184 shall ask again at its next eviction pass.

**R-ET185.** When a task is first held under R-ET184, the host shall report it once through the task's failure alert.

**R-ET186.** A host shall not hold or ask about a cancelled task.

**R-ET190.** Only the starting host shall stop the turn of a cancelled task.

**R-ET187.** When the starting host finds that another host evicted or claimed its task while the task's turn runs, it shall leave the turn running.

**R-ET194.** In the case of R-ET187, the starting host shall not write the run's outcome to the task.

**R-ET195.** In the case of R-ET187, the starting host shall send no further wake for that run.

**R-ET196.** When a run's lease ends by a cancellation or by the run's time limit, the starting host shall stop the turn under R-ET190 or R-ET73.

**R-ET209.** R-ET187 shall not apply when a run's lease ends by a cancellation or by the run's time limit.

### 3.6 Identity, History, and Context

**R-ET83.** Bound's thread shall be the authoritative conversation.

**R-ET84.** Before a prompt, the leader shall write the persona and operating instructions to a file named `AGENTS.md` in the session's working directory, which is where the harness loads rules without a tool call.

**R-ET85.** The session's working directory shall be outside every shared directory and every repository, and Bound shall not add another directory to the session's workspace.

**R-ET86.** `AGENTS.md` shall state that the shared workspace is `/home/user`, that relative paths do not lead there, that a satellite tool call names its target, and that programs installed for `bms_bash` are reached by calling `bms_bash`.

**R-ET87.** `AGENTS.md` shall be visible only to that thread's harness.

**R-ET88.** No rules file shall exceed 24,000 bytes, the size at which the harness truncates it. Persona and operating instructions beyond that shall go in further rules files in the harness's own configuration, marked as always active.

**R-ET89.** All rules files together shall stay within the harness's budget of 20,000 tokens. Text beyond it shall go at the start of the rendered session.

**R-ET90.** The leader shall write the skills that the agent can use to the harness's skills folder, so that the harness lists them and loads one when a task needs it. The stable context sent to the harness shall not list them again.

**R-ET91.** When no session can be resumed under R-ET107, the leader shall render a session from the assembled context and resume it.

**R-ET92.** A rendered session shall hold each message as a turn of its own role, oldest first, and each tool call with its result, whichever model served them.

**R-ET93.** Content that the harness's format cannot hold shall be replaced by a text note that says what was left out and how to retrieve it.

**R-ET94.** A rendered session shall hold, in this order: the stable context, the project instructions, the summary of older messages, and the messages.

**R-ET95.** Project instructions that a connected client supplied shall follow the stable context in the rendered session, labelled with the satellite and directory they apply to. They shall not be written to `AGENTS.md`.

**R-ET96.** When the harness refuses a rendered session, the leader shall start an empty session and put the stable context and the most recent history in the prompt, within the limit of R-ET101, and shall log a warning.

**R-ET97.** The first prompt of a turn shall contain the triggering messages and the changing context.

**R-ET98.** Images attached to a triggering message shall be sent as images.

**R-ET99.** When a session is resumed, the prompt shall also contain every message of the thread that the session does not hold, in the form that context assembly gives it. Records that context assembly never shows to a model, such as purge records, shall not be sent.

**R-ET100.** When the stable context or the project instructions changed since the session was rendered or last told of a change, the prompt shall also contain the changed parts.

**R-ET101.** A prompt shall not exceed 100,000 characters.

**R-ET102.** When the first prompt of an external turn exceeds the limit of R-ET101, the leader shall render a new session that ends with that content, and the prompt shall ask the harness to respond to it.

**R-ET103.** No message in a rendered session shall exceed the limit of R-ET101. Longer content shall be split into several messages.

**R-ET104.** When the previous turn was interrupted, or a command it left running was stopped, the prompt shall say so.

**R-ET105.** The turn record of an external turn shall hold the harness session ID from the moment it is written.

**R-ET106.** The leader shall keep, beside each session, the ID and content hash of every thread message that the session holds, the purge records it reflects, the summaries and memories that its context repeats, the login's credential ID, the file read scope, and a hash of the identity text. A session holds the messages it was rendered from, those that were sent to it, and those it produced.

**R-ET107.** The leader shall resume the latest session that a run with the thread's history used, when all of these hold: the run uses the thread's history, the session is on this host, its last turn completed, no other route has served a turn since, the identity, login, and file read scope are unchanged, no message that the session holds has been edited, redacted, or deleted, no purge record that the session does not reflect targets a message that it holds, and no summary or memory that its context repeats has been affected by a redaction.

**R-ET108.** A run without history shall use a new session made only from the context that the starting host assembled for it. It shall have a namespace, writable layer, and harness of its own, which are deleted with their processes when the run ends.

**R-ET109.** A purge during an external turn shall take effect at the thread's next turn, which R-ET107 then starts from a new rendered session with the purge applied.

**R-ET110.** When the tools of the loop differ from those that the thread's running harness was configured with, the leader shall start a new harness in the thread's namespace before the next prompt, and resume the session in it.

**R-ET111.** The leader shall set the requested model and thinking level on every session. When the harness does not confirm the model, the turn shall fail before the prompt is sent.

**R-ET112.** When a redaction or thread deletion reaches a host, the host shall delete every harness session on it that holds an affected message or repeats an affected summary or memory, with the transcripts and other files that the harness derived from the session. This shall apply whether or not the host is the leader, and the host shall start the harness guest for it when the guest is not running. When the session has an open turn, the deletion shall follow the end of the turn.

**R-ET113.** A redaction or thread deletion shall also erase the affected text from every queued wake on every host that holds one. The IDs of R-ET79 and of the carried rows identify it. A wake whose triggering messages were all erased shall be dropped.

**R-ET114.** Before it starts a harness, a host shall complete pending deletions under R-ET112 and delete every harness session that no turn record on that host names.

**R-ET115.** When the harness guest starts, the leader shall delete every namespace layer that belongs to a one-off call or to a run without history.

### 3.7 Tools

**R-ET116.** The harness's command and file tools shall be allowed only when the loop has `bms_bash`, which already reaches every file in the shared directories. A loop without it shall use its `bms_*` tools through the bridge, where the caller's file read scope applies. The harness can always read its own skills, tool schemas, and task output.

**R-ET117.** The harness's timer and background-task control shall be allowed. Every built-in tool that R-ET116 and this requirement do not allow, including web search and subagents, shall be denied.

**R-ET118.** Bound shall enforce the list of allowed tools with both the harness's permission rules and a `PreToolUse` hook that denies every tool not on the list, because the permission rules do not cover every built-in tool.

**R-ET119.** The hook shall deny the call when its check fails, is missing, or does not finish within a time limit shorter than the harness's own.

**R-ET120.** Before every harness start, the leader shall write the harness configuration that enforces R-ET116 and R-ET117.

**R-ET121.** The harness configuration that Bound writes, including permissions, the hook and its check, rules files, skills, the bridge, and `AGENTS.md`, shall be mounted read-only for the harness and its commands.

**R-ET122.** Before every harness start, the leader shall remove rules, hooks, skills, plugins, and MCP servers that Bound did not write from the locations where the harness loads them.

**R-ET123.** Each built-in tool call shall be stored as an ordinary `tool_call` and `tool_result` pair marked as executed by the harness, with the exit code that the harness reports.

**R-ET124.** Bound's existing guards against repeated identical calls and repeated errors shall apply to the calls of an external turn, with the same limits. The comparison shall ignore descriptive labels that the harness adds to a call. A warning shall be sent as a further prompt, and a stop shall cancel the turn.

**R-ET125.** When an external turn ends or its route fails, a built-in tool call that started and has no result shall receive the result `outcome unknown`, except under R-ET126.

**R-ET126.** A built-in command that was still running, and that the leader has confirmed it killed, shall receive a result that says it was stopped before it finished, with its output so far. This is a confirmed cancellation.

**R-ET127.** The bridge shall offer the tools of the loop that the turn serves, except the `bms_*` file tools that an allowed built-in tool replaces.

**R-ET128.** A bridge call shall behave as the same call does in a native loop, including satellite routing, background execution, approval, and auxiliary agents.

**R-ET129.** A repeated MCP request ID with the same contents shall return the same call.

**R-ET130.** The harness configuration shall mark every bridge tool that can run for long, such as a command, an auxiliary agent, or Yard, as a background tool. The harness then runs the call as one of its own background tasks, accepts further prompts meanwhile, and tells the model when the call finishes.

**R-ET131.** The harness configuration shall mark the bridge tools that agents use most as eagerly loaded, so that the model does not open a schema file before it calls them. Each Bound release shall declare that list.

**R-ET132.** The harness's time limit for bridge calls shall be turned off, and the bridge shall send data on an open call at least every 10 seconds, so that a quiet connection is not dropped.

**R-ET133.** Bridge calls still running when the turn ends or its route fails shall be cancelled and recorded as cancelled, or as `outcome unknown` when cancellation is not confirmed within 10 seconds. This shall not apply to detached calls, which continue and deliver their results to the thread.

**R-ET134.** The bridge shall be served only on an internal route of the harness guest.

**R-ET135.** Each harness start shall have a new bridge token of 256 random bits, held in the harness's MCP configuration, which only that thread's namespace can read.

**R-ET136.** The bridge shall let one MCP session claim a token, and shall refuse every request that does not carry both the token and the ID of that session.

**R-ET137.** The bridge shall keep a claimed session valid until its harness process ends, including when the bridge's listener restarts.

**R-ET138.** When the bridge can no longer serve the claimed session of a running harness, the leader shall replace that harness before it sends the next prompt.

**R-ET139.** When a second session tries to claim a token before the first prompt is sent, the leader shall not send the prompt, shall stop every process in the thread's namespace and delete the namespace, and shall start the turn in a new one from a new rendered session. The prompt shall say that running commands were stopped.

**R-ET140.** The bridge shall serve a request only while that harness has an open prompt, and only with the tools of the turn that the prompt belongs to.

**R-ET141.** `/home/user` and `/tmp` shall be synchronized in both directions between the host and the harness guest before a prompt, after each built-in tool, and before and after each bridge call, under the existing guest conflict rules.

**R-ET142.** Workspace synchronization shall not wait for running commands or prompts to finish.

### 3.8 Turn Lifecycle

**R-ET143.** Before it sends the first prompt of a turn, the leader shall acknowledge the queued work that triggered the turn and write the turn record with status `open`, in one transaction.

**R-ET144.** The transaction of R-ET143 shall fail, and no prompt shall be sent, unless the leader still holds every piece of that work.

**R-ET145.** After the transaction of R-ET143 commits, no component shall start the turn over. Work shall continue only from the recorded history, under R-ET34.

**R-ET146.** An external turn shall end when every prompt sent in it has resolved. The leader shall then update the open turn record with the turn's status and usage.

**R-ET147.** The usage of an external turn shall be the sum of the usage in the final response to each of its prompts. Updates that the harness sends during a prompt shall not be added.

**R-ET148.** Usage shall be marked as estimated when a prompt was cancelled or did not resolve.

**R-ET149.** An open turn shall count as the thread's latest turn when Bound decides which host runs the thread.

**R-ET150.** An open turn shall not count as a completed turn in route selection, cache measurement, notifications, or metrics.

**R-ET151.** While a prompt is open and the harness process runs, the leader shall emit a heartbeat every 30 seconds.

**R-ET152.** While a prompt is open, the leader shall show the time since the harness's last message.

**R-ET153.** Silence from the harness shall not end a turn while a tool call, background task, or timer is running.

**R-ET154.** When none is running and the harness has sent nothing for the silence limit of a native turn, the route shall have failed, and the leader shall stop the harness.

**R-ET155.** When a user message or a notification within the limit of R-ET101 arrives for a thread with an external turn, the leader shall acknowledge it and send it to the harness as a further prompt of the running turn, without stopping running commands.

**R-ET156.** When the arriving message selects another model, the leader shall instead wait until no tool is running, show that the message is waiting, end the turn, and start a new turn with the message.

**R-ET157.** When the turn ends before the harness accepts the further prompt, the message shall start a new turn.

**R-ET158.** When the arriving message exceeds the limit of R-ET101, a redaction or thread deletion affects the running session, or the host of the turn is no longer the leader, no further prompt shall be sent in the turn. The message shall wait and start a new turn.

**R-ET159.** Other queued work shall wait for an external turn to end.

### 3.9 Cancellation and Recovery

**R-ET160.** To cancel a turn, the leader shall send `session/cancel` every 250 ms until the prompt resolves. When the prompt has not resolved after 5 seconds, the leader shall kill the harness and its descendants.

**R-ET161.** When an external turn is cancelled or its route fails for any reason, the leader shall kill every process that the turn started.

**R-ET162.** When a turn completes, a command that it left running shall keep running until the thread's agent stops it, the leader stops it under R-ET55, or the thread's namespace or the guest ends.

**R-ET163.** When the thread's harness is replaced, the new harness shall run in the thread's existing namespace, and running commands shall continue.

**R-ET164.** When the leader cannot confirm that the processes of R-ET161 are gone, it shall start no harness for that thread, and shall restart the harness guest when no prompt is open in it.

**R-ET165.** When a host starts, it shall mark its own open turns `aborted`.

**R-ET166.** A leader shall mark an open turn of another host `aborted` when that host is no longer live under the election's staleness rule.

**R-ET167.** An open turn whose harness ended, other than by cancellation, shall be marked `aborted`.

**R-ET168.** When a turn is marked `aborted` under R-ET165, R-ET166, or R-ET167, the thread shall say once that the turn was interrupted.

**R-ET169.** Bound shall not write the login, bridge token, sign-in code, or ACP payloads to thread content, a log, a trace, the directories that guests share, or the replicated guest layer.

**R-ET170.** Before Bound stores, shows, or relays text that the harness reports, it shall replace every occurrence of that harness's bridge token and of every string of 16 or more characters that the harness's current login file holds as a value. Streamed text shall be held back as far as needed to find a value that is split between two parts.

---

## 4. Data Model Changes

### 4.1 Turn record

No table is added. The synchronized `turns` table gains one nullable column:

```sql
ALTER TABLE turns ADD COLUMN session_id TEXT;    -- harness session, set when the open record is written
```

`status` gains the value `open`, beside `ok`, `error`, and `aborted`. An open turn has zero usage. The host, route, and model columns keep their meaning. The new column depends on #1068. The mark of R-ET148 is kept in the turn's existing cost breakdown.

The list of R-ET106 is a file beside the session on the host that holds it. It is not synchronized. Without it the session is not resumed.

### 4.2 Other synchronized state

Leadership uses the existing election record with the key `platform_leader:antigravity`. The login is one row in the credential store. Each advertised route gains `turn_mode`; a route without it is `native`.

The synchronized `tasks` table gains one column. `external_wake` is nullable and holds the wake ID and the route host of R-ET174. It is written before each send, which waits until the hub's stored copy carries it (R-ET175), and cleared when the run ends or under R-ET182 and R-ET197.

The order in which a host keeps one of two copies of a task record is not fixed by this design. It shall meet R-ET188, R-ET204, R-ET205, and R-ET206 (#1112).

### 4.3 Relay

The existing `notify_wakeup` kind is extended, and the existing `result` and `error` kinds answer it. No kind is added. Whether a target accepted a wake is known from the existing transfer state of durable work.

| Kind | Direction | Added to the payload |
|---|---|---|
| `notify_wakeup` | starting host → route host | `model`, `route_id`, `thinking_level`, the owner, agent, tools, and file read scope of R-ET76, `triggers` (message ID, client ID, sequence), and `context` (the parts of R-ET78) |
| `notify_wakeup` | route host → starting host | `continues` (turn ID) and `records` (the rows of R-ET36) |
| `result`, `error` | route host → starting host | turn ID, status, and ID of the final message (R-ET72) |

The existing inference request gains an optional `output_schema`. The prompt still states the schema, so a host that ignores the field returns an answer that the caller can check.

### 4.4 Guest layout

| Path | Contents | Visible to |
|---|---|---|
| `/run/bound/external/<run_id>/AGENTS.md` | Persona and operating instructions; its directory is the session's working directory and holds nothing else. `<run_id>` is the thread ID, or an ID of its own for a run without history. Read-only | That thread's harness |
| `/root/.gemini` | Sessions, rendered or continued; the login; and the configuration that Bound writes: permissions, skills, further rules files, and the bridge with its token | That thread's harness |
| `/run/bound/bin` | The guest baseline tools. Read-only | Every guest |
| `/home/user`, `/tmp` | Shared directories | Every guest |
| `/data` | The harness guest's data disk, holding every thread's layer | No harness |

### 4.5 Backend interface

One-off calls use the existing backend interface, with one request and one response stream. External turns need a second interface, because that one accepts no further input and treats every reported tool call as a call to run. The second interface has these operations:

| Operation | Meaning |
|---|---|
| Open | Starts, resumes, or renders a session, and returns its ID before any prompt is sent |
| Prompt | Sends a prompt, also while an earlier one is open, and returns its outcome and usage |
| Events | Streams text, thinking, and tool calls that the harness has started or finished |
| Cancel | Ends the open prompts |
| Close | Stops the harness |

---

## 5. Behavioral Descriptions

The examples use two hosts. Host A is where the user is connected. Host B is the leader, which runs the harness. Each has a satellite.

### 5.1 A first external turn

A thread has twelve messages, all served by other models. The user writes "Which of those two migrations is riskier?" from a terminal session on host A. The terminal session is open in a project that has its own `AGENTS.md`. Routing selects the Antigravity route on host B.

1. Host A stores the message and assembles the context, as it does for any model. It sends a wake to host B with the model, the route, the message, and the context.
2. Host B writes the persona and operating instructions to the `AGENTS.md` in the session's working directory.
3. Host B renders a session: the stable context, the project's instructions with the satellite and directory they apply to, and the twelve earlier messages with their tool calls and results.
4. Host B starts a harness in its own namespace, with its own copy of the login, and resumes the rendered session.
5. In one transaction, host B acknowledges the work and writes the turn record as `open`, with the session ID.
6. Host B sends the prompt: the user's question and the changing context.
7. The model already has the conversation, so it knows which two migrations are meant. It calls `boundless_read` on the bridge with host A's satellite as its target. Host B relays the call, as it does for any model.
8. The thread shows the text and the call as they happen. When the prompt resolves, host B updates the turn record to `ok`, with usage, and records which messages the session holds.

**Error and edge cases.** Host B does not need its own copy of the thread, so slow synchronization does not delay the turn. If the harness guest is short of memory at step 4, host B stops an idle harness. If none is idle, the turn waits and says so, and tries the next route after 60 seconds. If host B restarts after step 5, it marks the turn `aborted` (R-ET165) and does not start it over (R-ET145).

### 5.2 Staying on a session and leaving it

The user asks a follow-up on the same model. Only the result of a background errand has arrived since. Host B resumes the same session and sends the question, the errand's result, and the changing context. The harness keeps its working memory and its prompt cache.

A turn on another provider's model then renames a release from `amber` to `cobalt`. The user returns to the Antigravity model and asks for the release name. Another route served the latest turn, so host B renders a new session, which holds the other model's turn like any other. The model answers `cobalt` without looking anything up.

An edit, redaction, or purge of a message that the session holds has the same effect. A purge only hides messages from the model, so the old session is discarded in the ordinary way. A redaction also erases the old session and its transcripts from every host that has them.

### 5.3 A route runs out of quota during a turn

A model has two routes: a native route of another provider, ordered first, and an Antigravity route. A turn is in its fifth step on the native route when the provider reports that the quota is exhausted for the next six days.

1. Bound puts the native route in backoff for six days. Four steps are complete and stored in the thread.
2. The next route is external, so Bound ends the native turn after the fourth step and sends a wake to host B.
3. Host B renders a session that holds the four steps with their tool results.
4. The prompt says that the work stopped partway and is to be continued. The harness continues from the fourth step.
5. For six days, turns on this model start on Antigravity, including scheduled tasks and auxiliary agents. Titles and summaries that use the model are sent as one-off calls.

**Error and edge cases.** If Antigravity runs out next, Bound returns to a native route only when every tool call of the external turn has a known outcome (R-ET34). Host B returns the work to host A with everything the turn recorded, and host A continues it. A command that was still running is killed, and its result says that it was stopped before it finished. If host B cannot confirm that, or a result was lost, the call is recorded as `outcome unknown` and the turn is marked interrupted (R-ET35). If no route is left, the request fails as it does for any model.

### 5.4 A one-off call

Host A needs a title for a thread, and the selected model's only healthy route is Antigravity. The request goes to host B through inference relay. Host B runs `agy` in print mode with Bound's tool-less agent, and returns the text. A summary of a long thread does not fit in one prompt, so host B writes the text into the agent's instructions, and the prompt asks for the summary. If the call fails or returns nothing, it counts as a route failure. If the model refuses, the refusal is reported as on any other route.

### 5.5 A long tool call

A build on a satellite takes 200 seconds. The harness runs the bridge call as a background task. The model says that the build has started and waits. When the call returns, the harness tells the model, which reports the result. The thread shows one call and one result.

In another turn, the user asks a question 30 seconds into the build. Host B sends it to the harness as a further prompt. The model answers it while the build continues, and reports the build's result when it finishes.

### 5.6 A command that keeps running

The user asks for a development server to be started. The harness starts it in the background and the turn ends. The server keeps running, and the harness does not stop for idleness while it does. The user moves to another provider's model and back. The new session runs in the same namespace, so the agent finds the server and can stop it. The other provider's model cannot see the server, because it uses the `bms_bash` guest. If the harness guest restarts, the server stops, and the thread's next prompt says so.

### 5.7 A leader goes offline

Host B loses its network during a turn. Its heartbeat goes stale, and another candidate, host C, claims leadership and advertises the Antigravity routes. The thread's next message goes to host C, which marks host B's open turn `aborted`, says so in the thread, and renders a new session. When host B returns, it sees that it lost the seat, stops advertising the routes, stops its harnesses, and deletes its copies of the login. During the overlap, both hosts can run harnesses with the same login.

### 5.8 Removing a host

The operator removes the `antigravity` backend from the leader's configuration and reloads it. The host stops advertising the routes, lets its open turns finish, and clears its leadership. Another candidate claims it at its next check. The first host continues to serve its other backends and its satellites.

---

## 6. Interaction with Existing Specifications

### 6.1 Leader election

The provider uses the existing election and staleness threshold unchanged, except that R-ET59 applies to every elected service.

### 6.2 Unified delegation and wake routing

Agent turns on external routes do not use inference relay. The loop runs on the route's host, which receives the assembled context and never builds it from its own replica. This keeps the rule of `2026-06-29-unified-delegation.md` that no loop is moved to a host that assembles again. Background results and other work that starts a turn are assembled by the host that received them. R-ET70 adds one rule at the head of wake routing.

### 6.3 Model routing and catalog

The existing rules apply to Antigravity routes without change: grouping with other routes to the same underlying model, ordering, stickiness, pins, drains, roles, backoff, provenance, and pricing from reported tokens and the model's published price. An unknown price stays unknown. An alias keeps an Antigravity model apart from other routes to the same model, as it does for any provider. Capability filtering gains the conditions of R-ET20 and R-ET208.

### 6.4 Credential store

The credential is written at sign-in and deleted at sign-out. Harness copies are not sealed again, because a refresh leaves the stored login valid.

### 6.5 Scheduler, executor, and quiescence

A task on an external route keeps its lease on the host that claimed it. An external turn affects the last-interaction time under the same rules as a native turn. Harness timers live inside an open prompt and create no task rows. The ordinary yield path does not requeue work acknowledged under R-ET143.

Peer eviction keeps its selection and its timeouts. Under R-ET188, a host that was cut off cannot bring back a lease that a peer cleared or replaced. This holds for native and external tasks alike. A task whose record does not carry the mark of R-ET174 is evicted as before. A run whose wake was voided starts fresh, with a new wake, under the ordinary retry rules of its task type.

### 6.6 Events, advisories, and telemetry

Harness tool rows emit the same events as other tool rows. Heartbeats count as activity for eviction. Traces record durations and token counts.

### 6.7 Sandbox

The `bms_bash` guest, web terminals, guest MCP servers, and the harness guest boot one image. The default changes from Alpine to Debian, because `agy` requires the GNU C library. Programs that were installed on Alpine are not present on Debian, and recorded installs are repeated there under the existing rules for a changed distribution. Packages and background processes of the `bms_bash` guest are not present in the harness guest, and the harness reaches them by calling `bms_bash`. A host that serves both runs two guests at once and needs memory for both.

### 6.8 File synchronization

External turns use ordinary synchronization between hosts. A file changed on another host immediately before a turn moves can be missing or old on the leader, as it can for any turn that moves between hosts. A fix belongs to file synchronization and benefits both.

### 6.9 Auxiliary agents and Yard

An auxiliary agent uses external routes under the same rules as any agent. Its own tool list decides which built-in tools are allowed and what the bridge offers. Yard's ephemeral inference is a one-off call.

An auxiliary run, in the background or not, is not a task. It has no task record, lease, or claim, so no other host evicts it, and the rules of §3.5 for task records and their eviction do not apply to it. Only the host that started it recovers it after a restart, and when that restart interrupts an external turn, R-ET82 keeps the recovery from sending its wake again.

### 6.10 Client sessions and project instructions

A client such as `boundless` reads instruction files from the project it is opened in and supplies them to the daemon it is connected to. That daemon assembles the context, so they travel with the turn. Instruction files in subdirectories reach the agent with the result of the satellite read that first enters the subdirectory, on every route.

A repository inside `/home/user` can also have an `AGENTS.md`. Bound does not load it on native routes, and R-ET85 keeps the harness from loading it, so the agent behaves the same on both.

### 6.11 Accepted gaps

- **Shared directories.** Every guest shares `/home/user` and `/tmp`. A command that changes a script there can influence what `agy` later runs, and through it use the tools of that thread. Guest MCP servers have the same exposure (#1069). A fix belongs to the shared directories.
- **Harness guest root.** Namespaces separate harnesses from each other. They are not a boundary against a flaw in the guest's kernel.
- **Vendor hosts.** Where the network policy of `bms_bash` is restricted, a command that `agy` runs can still reach the vendor hosts of R-ET43, and can send data to them.
- **Readable login.** A command that `agy` runs can read the login in any thread whose loop has `bms_bash` (#1062). Untrusted input, such as a webhook or feed delivery, can cause this when that loop runs on an Antigravity route. Removing `bms_bash` from the loop, or keeping the model apart with an alias, avoids it. R-ET170 removes the login from reported text only in its original form, so an encoded copy passes. Sign-out deletes Bound's copies and does not end a login that was already stolen.
- **Readable bridge token.** A command can read its own thread's bridge token, but cannot use it once the harness has claimed it. A command that claims it first costs the thread its running commands and its session (R-ET139).
- **Overlapping leaders.** Two hosts can briefly run harnesses at the same time. Each turn still runs once (R-ET81, R-ET144).
- **Late completion.** A host that was cut off can finish a turn that another host marked `aborted`. Its result then appears in the thread after the interruption.
- **Many agents at once.** All harnesses on a host share one emulated processor. With eight at once, a one-command prompt took up to 30 seconds. Work that fans out widely is faster on native routes.
- **Shared guest memory.** When memory is short, work in one thread can stop a command that another thread left running. The other thread is told.
- **Commands left running.** A server that the harness started is visible only to later turns on Antigravity, and stops with the harness guest. One that a run without history started stops when that run ends. The same server started with `bms_bash` is visible on every route.
- **Installed programs.** Programs that the agent installed through `bms_bash` are missing from the harness's own command tool. The agent is told to reach them through `bms_bash`.
- **Lost connection.** The harness does not report a lost network. While a command runs, the turn waits for it to end. Otherwise the turn fails after the silence limit of a native turn, ten minutes by default and longer for a large context.
- **Waiting for a model change.** A message that selects another model waits for running tools, however long they take. The user can stop the turn instead.
- **Added cost.** Each new session carries the harness's own system prompt, about 12,000 tokens. A one-off call that fits in one prompt carries about 2,500 to 5,000, and takes 12 to 20 seconds, mostly to start the process. A new rendered session also starts without a prompt cache.
- **Tool hook.** The harness runs a tool when it cannot run the hook at all. R-ET119 covers failures inside the hook. Permission rules still block files, commands, and URLs then, but web search and subagents are not covered.
- **Output limit.** The harness has no documented setting for the number of output tokens, so a limit that a caller requests has no effect. The ChatGPT subscription provider has the same gap.
- **Long one-off text.** Text in an agent's instructions can carry more weight with the model than text in a message, also when it is marked as data. The agent has no tool to act with, but a hostile text can influence an answer that Bound stores, such as a summary or a memory.
- **Session format.** The format of session files is undocumented. A rendering error can misstate history to the model without a visible failure, so each `agy` version is tested before a release declares it.
- **Local callers.** The web API has no user authentication, so a local process can start sign-in or sign-out.
- **Account telemetry.** The vendor stores one telemetry choice with the account. When it is on, the vendor collects interactions to improve its products and models. The documentation does not say whether `--disable-telemetry` overrides it, so the operator has to turn it off once in Antigravity's own settings.
- **Redaction during a turn.** A native turn applies a redaction before its next model request. A running harness keeps the text, and sends it with each of its model requests, until the prompts that are already open resolve. A long tool call extends that time.
- **Vendor behavior.** §1.2 is observed, not contractual. The vendor can stop serving a pinned version or change behavior from its servers. Redaction does not reach copies the vendor keeps.
- **Evicting from an old copy.** A host whose copy of a task record does not yet hold the mark of R-ET174 evicts the task as a native one. This happens only while that host is cut off from the hub, or behind it, for longer than the eviction time. R-ET177 and R-ET193 refuse its wake when it goes to the same host of the route as the first. Two turns for one occurrence remain possible when that host runs the task on a native route, or when leadership moved between the two wakes.
- **Held task.** A task whose host of the route never returns stays `running` and reports itself once. This includes a task whose route was on the starting host, when that host goes away (R-ET202, R-ET213). An operator's cancel ends it. A task whose type cannot be cancelled never runs on an external route (R-ET208).
- **No time limit while held.** While a task is held and its starting host is gone, no host enforces the run's time limit (R-ET73), so the turn runs until it ends by itself.
- **Two finishes before synchronization.** The starting host can receive the reply of R-ET72 while a peer receives the answer of R-ET183, and two peers can both receive that answer. Each of them can finish the occurrence before it has the others' finish, and each then delivers the result. Every copy of the record ends with the same finish (R-ET206), so the failure count and the next run are those of one finish, but the thread can show the result more than once.

---

## 7. Design Choices

Each subsection states a question the design had to answer, the options, the choice, and what the choice costs. Where a tenet of §1.5 settled the question, it is named.

### 7.1 Where the agent loop runs

The harness runs on one host, but the user can be connected to another. Bound can keep the agent loop on the user's host and relay the prompt to the harness, or it can move the whole loop to the harness's host.

Bound moves the loop. If the loop stays behind, every tool call the harness makes has to travel back to it while the prompt is still open, and the two hosts have to agree throughout on which files are current, who owns the turn, and how each call ended. Any disagreement leaves work whose outcome is unknown. With the loop beside the harness, one host knows all of this.

The cost is that the context has to be sent along when a turn moves, and that tool calls to a satellite of the original host cross the network.

### 7.2 Whether Antigravity shares models with other providers

Several providers can serve the same model. Bound can list Antigravity's copy as a separate model that the user must select, or treat it as one more route to the same model.

Bound treats it as one more route. A user who selects a model then keeps working when one provider runs out of quota, and the routing rules are the same for every provider (*consistency over specialization*).

The cost is that a thread can enter the harness's loop, with its different system prompt and habits, without the user choosing it. Each turn shows the route that served it, and an operator who wants the models kept apart gives the Antigravity route an alias.

### 7.3 How to choose the host that runs the harness

One host at a time runs the harness. Bound's existing leader election chooses it, but two hosts can both believe they are the leader for a short time after a network failure. A second approval step from the hub prevents that.

Bound uses the election without a second step. A short overlap was harmless in testing: both hosts refreshed the login and kept working, and other requirements already ensure that a turn starts only once (R-ET81, R-ET144). A second step also stops Antigravity whenever the hub is unreachable.

The cost is that two hosts can briefly use the account at the same time.

### 7.4 How far to separate harnesses

A command that one thread runs can replace a program that another thread runs later. If that second thread has more tools, such as access to a user's machine, the first thread gains them. The harness can share the `bms_bash` guest, have one guest of its own for all threads, or have one guest for each thread.

Bound gives harnesses one guest of their own, and gives each harness its own namespace and its own copy of the system files inside it. The separate guest protects harnesses from `bms_bash` commands, and the namespaces protect them from each other (*containment over convenience*). A guest for each thread gives the same protection and needs a full guest's memory each time.

`/home/user` and `/tmp` stay shared, because an agent that changes model has to find the files it left there (*continuity even over efficiency*). A command can therefore still influence another thread through a file in those directories (§6.11).

### 7.5 Whether all guests use one system image

The harness needs a system image with the GNU C library, and Bound's current default does not have it. Bound can use a second image for the harness guest alone, or change the image for every guest.

Bound changes it for every guest. With two images, the same command can behave differently in two guests, and operators maintain both (*consistency over specialization*).

The cost falls on existing installations: programs that were installed on the old image have to be installed again.

### 7.6 How the harness learns the thread's history

The harness remembers only the turns it served itself. Everything else in the thread has to be given to it, in one of three ways:

- **A file that the prompt mentions.** The model sees the history only if it decides to open the file.
- **The prompt.** The model always sees it, but the harness cuts prompts at about 192,000 characters, and the turns of other models arrive as quoted text.
- **A session file in the harness's own format.** The history arrives whole, as real turns, as it does with every other provider.

Bound writes session files. The model then has the same view of the thread on every route (*continuity even over efficiency*).

The cost is a dependency that the vendor does not promise to keep. The format is undocumented and can change in any version. Bound limits this by supporting one tested version of the harness in each release, and by falling back to the prompt when the harness refuses a file (R-ET96). The harness itself is not modified, and the files hold only the user's own conversation.

### 7.7 Where identity and project instructions go

The harness loads rules from an `AGENTS.md` in its working directory. Projects use the same file name for their own instructions, so two sets of instructions can compete for one mechanism. Bound can start the harness inside the project, or in a directory that holds only Bound's file.

Bound uses a directory of its own. In testing, a harness that started inside a project loaded the project's rules, took a name from them in place of the agent's own, and ran hooks that the project defined. In a directory of its own, it loaded only Bound's file. The project's instructions are then part of the conversation, labelled with the place they apply to. In testing, the model kept its identity and correctly stated which rules applied to that project and where.

The cost is that commands start outside the workspace, so the agent has to use full paths.

### 7.8 What happens when an external turn fails partway

By the time an external turn fails, it can already have changed files or run commands. Bound can retry it from the start, or stop.

Bound does neither blindly. If the outcome of every tool call is known, the work continues from that point on another route. If any outcome is unknown, the turn stops and the thread says so, because a retry can repeat something that cannot be undone (*certainty even over availability*).

The cost is that some turns stop even though a retry is harmless.

### 7.9 Where session state is stored

Bound has to remember which harness session belongs to a thread, and which messages that session holds. It can store both in a new synchronized table, or store each where it is used.

Bound adds the session ID to the existing record of each turn, which already holds the host, route, model, and status. The list of messages stays beside the session file, because only the host that has the session can use it.

The cost is that a session is useless on any other host, and when its list is lost. Bound then renders a new one, which costs tokens and the harness's working memory, but no content.

### 7.10 Which tools the harness receives

A harness without `bms_bash` and satellite tools can do less damage when it makes a mistake or follows a hostile instruction. An agent that loses those tools when its route changes also cannot finish work it already started.

Bound gives the harness every tool that the same agent has on other routes (*continuity even over efficiency*). Calls behave as they do on any other route (R-ET128), and an agent with a restricted tool list keeps its restrictions (R-ET116, R-ET127).

The cost is that a mistake in an external turn reaches as far as it does on any other model.

### 7.11 What a message does during a turn

The user can write while the harness is working. Bound can hold the message until the turn ends, stop the turn and start another, or pass the message into the running turn.

Bound passes it in. Holding it makes the user wait for a long build to ask a simple question, and stopping the turn ends the build. The harness supports a further prompt during a turn, and in testing it answered while its work continued.

The cost is that a running turn can grow, so it ends later than the first request needed.

### 7.12 Whether to accept a login that commands can read

The harness reads its login from a file, and the commands it runs can read the same file. Bound can withhold the provider until that is solved, or accept the exposure for now.

Bound accepts it. The harness cannot be changed to hide the login without breaking the vendor's terms (*good standing even over control*). A general solution, in which the network relay inserts the real credential and the guest never holds it, is specified separately (#1062).

The cost is that a hostile command in an external turn can steal this login, in any thread whose loop has `bms_bash`. The exception covers this login only.

### 7.13 What the reply to a wake carries

The host that ran a turn answers the wake. Its answer can carry the final text, or only the IDs that name it.

Bound sends the IDs. The final message already reaches every host by synchronization, and a redaction reaches it there. Text carried in the reply would be a second copy that a redaction does not find, and it could return after the message was erased (*certainty even over availability*). A message that never arrives ends the run as interrupted, because starting it again can repeat its work (R-ET82).

The cost is that the starting host waits for synchronization, and a run whose message is slow to arrive ends as interrupted although it completed.

### 7.14 How a peer evicts a task whose turn was sent

A host that claimed a task can go offline while its external turn runs on another host. Its peers can still evict the task, but the record of the sent wake stays on the host that went offline. Bound can skip eviction for such a task, evict it as before, or have the evicting host ask the host of the route first.

Bound asks. Skipping eviction strands the task when its host never returns. Evicting as before can send a second wake while the first turn runs, which R-ET18 forbids. The host of the route is the one host that knows whether the turn runs, so the task record names it before each send (R-ET174). A send waits until the hub's stored copy names that wake and the sender's lease, so of two hosts that claim the task at once, only one sends (R-ET175, R-ET207). The evicting host proceeds only on a voided or ended turn (*certainty even over availability*). The host of the route answers a peer only when its own copies say the eviction rule permits the eviction, so it never refuses a peer that may evict, and it never voids the wake of a starting host that still holds the task (R-ET179, R-ET180, R-ET191). A late write from the host that went offline does not undo the eviction (R-ET188).

A void differs from the other stops. A user's stop, a cancellation, and a time limit come from the starting host, which owns the run and ends a turn it knows about. A void comes from a peer, about a wake that the starting host may still be sending: a copy waiting in its outbox, or a redirect, can arrive after the void. If the void bound only the copy that was asked about, that late copy would start a turn while the evicting host starts its own run. So the host of the route keeps the void against the wake ID and refuses every copy (R-ET192). R-ET177 does not cover this, because a late copy carries the same wake ID as the one voided. A late copy can arrive whenever the starting host returns, so the void outlasts restarts and is kept until the task is deleted (R-ET214, R-ET215).

The cost is a synchronized column, a question per eviction of a marked task, a task held `running` while the host of the route is away, a stored void for each such eviction until its task is deleted, and a wake that waits for the hub's stored copy before each send.

### 7.15 Whether a task that cannot be cancelled may use an external route

A held task ends only when its host of the route returns or an operator cancels it (§6.11). Some task types, such as the cluster heartbeat and consolidation, cannot be cancelled, so a held one would stay `running` and block its later occurrences with no way out. Bound can give such a task another way out, such as the repair of a stuck task, or keep it off external routes.

Bound keeps it off. An external route is not eligible for it (R-ET208), so routing selects the next route of its model, as it does for the requests of R-ET20, and its record never carries the mark of R-ET174. Any other way out has a peer end a run whose turn may still be running, and a second run of that occurrence is what R-ET18 forbids (*certainty even over availability*).

The cost is that these tasks never run on Antigravity. When every route of the selected model is external, they fail as a request with no route left does, and the operator selects another model for them.

---

## 8. Testing Strategy

**Unit tests**
- Turn mode: placement, tool dispatch, and eligibility for each kind of request; a route without `turn_mode` is `native`.
- Pooling: an Antigravity route joins the logical model of its underlying model, and a limit with no quota left is reported as a rate limit until its reset time, for the models it covers only.
- Rendering: user and assistant turns, turns of other models, tool calls with results, a summary, unsupported content, and the stable context.
- Prompts: changing context, changed stable context, an interrupted turn, a continued turn, and a prompt over the size limit.
- Session reuse: new user messages and background results are sent to the same session; a turn on another route, an edit, redaction, deletion, identity change, new login, missing list, or other host renders a new one.
- Project instructions: labelled with their satellite and directory, carried to another host, absent from `AGENTS.md`, and sent again when they change.
- An open turn keeps its thread on its host and is ignored by route selection, cache measurement, notifications, and metrics.
- Candidate rules: a removed backend clears leadership, for this provider and for Discord.
- Allowed built-in tools for a full, a read-only, and an empty tool list. A loop without `bms_bash` gets no built-in command or file tool.
- Outcomes: a refusal and a cancellation leave the route healthy; exhausted quota and a lost connection do not.
- Usage: a turn with several prompts equals the sum of its model requests; a cancelled prompt is marked as estimated.
- Guards: a command repeated with different labels, and one that fails with status `completed`, are both counted.

**Integration tests with a scripted ACP harness**
- A native route that fails after four steps continues on the external route without repeating a tool call, and the reverse.
- An external route that fails with a tool call recorded as `outcome unknown`, built-in or bridge, ends as interrupted. One whose open bridge call or built-in command is confirmed as stopped continues on the next route, and the next model sees that it was stopped.
- An external route that fails while a detached call runs continues on the next route, and the call's result reaches the thread once. A bridge call that only the harness runs in the background is cancelled.
- A continuation on a native route runs on the starting host with every row of the external turn, also when synchronization is behind. When that host is unreachable, the turn is marked interrupted.
- A refusal, a rate limit, and a lost connection never send a prompt twice.
- A task and an auxiliary agent receive their result when the leader is another host, and end as interrupted when the leader is lost.
- A task, an event, and an auxiliary agent run on an external route, and their owners receive the result.
- A one-off call returns text, or a structured answer that matches its schema, locally and through relay; one that fails or returns nothing moves to the next route, and one with an image never selects an external route.
- A run without history and with few tools, after an ordinary turn on the same thread, does not know a marker from that turn, cannot find it in the harness's files, and gains no tool. The next ordinary turn resumes the earlier session.
- A tool is blocked when the hook's check crashes, is missing, or times out.
- A turn whose network is cut fails after the silence limit; a quiet build of the same length does not.
- A crash before and after the open record is written starts the turn at most once.
- A wake whose acceptance is uncertain is not sent to another host.
- A stop that reaches the leader, directly or forwarded under #1077, ends the external turn and its processes.
- Purge: a purge of messages that the session holds, made during an external turn or on another route, renders a session with the purge summary in place of the messages. The purge record itself is never sent to the harness.
- Redaction: a message that the session holds, or one behind a summary or memory that it repeats, renders a new session. Sessions and transcripts are erased on a former leader and on a host whose harness guest is stopped.
- A satellite that connects or disconnects between turns changes the offered tools at the next prompt without a new session.
- A redaction after a crash deletes the session of the interrupted turn.
- A redaction erases the text from wakes that wait on the starting host and on the leader.
- A wake for an external route without an owner, agent, tool list, or file read scope is refused.
- A turn starts on a host whose replica of the thread is empty, with the full context.
- A user message and a notification sent during a turn reach the harness once, also while a background bridge call is open.
- A message that arrives as the turn ends starts a new turn and is not lost. The same holds for one that is too long, or that follows a redaction in the running session.
- An agent on Antigravity runs an auxiliary agent on Antigravity, and more agents than memory allows wait or move to another route without a deadlock.
- A 200-second bridge call completes as a background task; an abandoned call is cancelled.
- An ignored first cancel, an unresponsive harness, and the processes of a cancelled turn are cleaned up. A command left running by a completed turn survives, also across a new session.
- With guest memory short, the longest-idle harness stops first, one with a running command last, and one with an open prompt never.
- A signed-out backend leaves other backends, the web server, and synchronization running.

**Guest tests**
- A program replaced through `bms_bash`, or by another harness, is not run by a harness.
- A command run by one harness cannot read another harness's files, memory, or session, or use its bridge token.
- A repository in `/home/user` with its own `AGENTS.md`, hooks, skills, and MCP configuration has none of them loaded or run, before and after the harness reads and edits files in it.
- A command cannot change, replace, or cover the harness's configuration, rules, hook, or `AGENTS.md`, and cannot read the harness's memory. It can install a package and write to the workspace.
- A process left running from an earlier turn cannot use the bridge, before or after a tool is added.
- After the bridge's listener restarts, the harness's next bridge call works in the same session. A call that was open fails once and is not run again.
- A harness whose bridge session is lost is replaced before the next prompt, and the thread's tools work in that turn.
- The login and the bridge token do not appear in a thread after a command prints them.
- With a network policy that excludes the vendor, a turn completes, and the harness's commands reach only the declared vendor hosts beyond what `bms_bash` can reach.
- Sign-in, a turn, a one-off call, and a quota reading all work with only the declared vendor hosts allowed.
- A host that loses leadership holds no copy of the login after its turns end.
- A file written to `/home/user` or `/tmp` by `agy` is visible to the next `bms_bash` call, and the reverse, while a prompt is open.
- `bms_bash`, web terminals, and guest MCP servers work on the Debian image.

**Live tests with the pinned `agy` version, on each candidate platform**
- Every behavior in §1.2.
- The harness starts and completes a turn with `--disable-telemetry`.
- The working directory of §4.4 is read-only, its rules file is loaded, and edits reach `/home/user`.
- A turn that fails because quota ran out is followed by a reading of `agy usage --json` that shows the exhausted limit.
- A blocked answer is recognized as a refusal, in the form in which the harness reports it.
- Images in prompts and in rendered sessions, and each thinking level.
- Reported output tokens include or exclude thinking tokens as the pricing assumes.
- A rendered session is resumed and recalled in full, by a Gemini and a Claude model, with every kind of content that Bound renders and at the length of a full context window.
- The harness continues a rendered session with built-in and bridge tools, compacts it, and resumes it after a restart.
- Identity, history, and satellite tools across a switch away and back.
- The agent keeps its identity and follows a project's instructions when the two disagree about its name.
- One stored login serves two hosts across a token refresh.

**Compatibility**
- `native` backends behave identically with the feature present.
- A host without this feature that selects an external route is refused before any work starts, and moves to its next route.
- A host without this feature accepts a snapshot from a host that has it.
