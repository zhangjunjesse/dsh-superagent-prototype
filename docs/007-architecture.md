# 007 Architecture

This is the developer guide to the implementation. It maps the concepts in [001 Domain model](001-domain.md) through [006 Deployment](006-deployment.md) to classes, interfaces and files. Start with the runtime and Engine, then use the module and test tables as a code index.

## Core classes and glue

Core classes own domain concepts and external boundaries behind small interfaces. Glue translates tool arguments, HTTP requests, Source payloads and DeepSeek Harness events into calls to those classes, then turns results into cards, views and messages.

```mermaid
flowchart TB
  plugins[Source plugins] -->|SourceContext| engine
  tools[Session tools] --> engine
  http[Management routes] --> engine
  engine[Engine] -->|Repositories| store[Store]
  engine -->|Policy| policy[Policy]
  engine -->|SourceScope| registry[SourceRegistry]
  engine -->|Assessor| assessor[MasterAssessor]
  engine -->|Executor| executor[DshExecutor]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings] -->|policyChanged| engine
  assessor & executor & sessions[Sessions] & outbox -->|enqueue| effects[Effects]
  effects --> store
```

`Runtime` (`src/app/runtime.ts`) constructs the application, supplies dependencies, and owns startup and shutdown. `Engine` constructs its own internal parts. The Executor and Assessor call back into the Engine, so Runtime gives them getters rather than requiring construction in a circular order.

### Runtime

`Runtime` is the composition root; it contains no domain rules. Its constructor locks the state directory, opens the Store and builds each component. If construction fails, it closes the Store and releases the lock.

Startup registers management routes and runs Setup. After setup resolves, it installs Session and Executor hooks, ensures the main Session exists, starts Policy syncs, resumes interrupted Assignments, and starts passes and effects. `ready` marks completion of startup.

Shutdown cancels turns, waits for passes, effects and agents, restores the process environment, closes the Store and releases the lock. Source plugins inject Runtime as the `orchestrator` service through the narrow `SourceHost` interface.

| Part | Module | Does |
| --- | --- | --- |
| Setup | `src/app/setup.ts` | Resolves the repository and the accounts by probing their CLIs the way worker shells run them, writes and applies the workers' environment and command shims, and keeps the setup problems; Settings checks a changed account through it, and restarts through it, which runs setup again |
| Passes | `src/app/passes.ts` | One pass at a time, every two seconds and whenever a command asks: the due effects, then `Engine.evaluateDue`; a Source's Trigger reaches the Engine through it |
| Outbox | `src/app/outbox.ts` | The Engine's `Outbox` port, and the only writer of the receipts: `send` keeps a message's receipt and queues its `reply` effect in one transaction, and the effect's handler sends it through `SourceRegistry.send`; a message waits while its Source is off, and is dropped when the conversation is gone or not listened to |
| Notices | `src/app/notices.ts` | Converts domain events and worker activity into main-Session messages. `eventNotice` handles domain notices; `reportRelay` forwards questions immediately, keeps ordinary progress on its Ticket, and relays other reports; `followupRelay` names the Tickets that own a human follow-up. Relays arriving during a turn are delivered together at its next step through the DeepSeek Harness inbox |

### Engine

`Engine` (`src/core/engine.ts`) is the only writer of Triggers, Threads, Decisions, Tickets and Assignments. It receives these ports from `src/core/ports.ts`: `Repositories`, a current-Policy getter, `SourceScope`, `Assessor`, `Executor` and `Outbox`. Optional dependencies are `prepareTicket`, `now`, `emit` and authenticated machine `delegation` admission. The latter verifies a durable source proof and revalidates delegated mandates; it never changes `human:false` to a human request. Without this optional port, machine commands cannot gain explicit authority.

All Engine methods are synchronous. Each command changes its aggregates in one transaction. `evaluateDue` uses a separate transaction for each Eval or Ticket it changes. Ports enqueue external work inside the transaction; adapters perform it after commit. Invalid requests throw `UserError`.

The Engine exposes one entry point and delegates to five internal parts. It owns each command's transaction. Commands spanning parts, such as `attach`, `evaluateDue` and `policyChanged`, call the parts in sequence.

Each part extends `EnginePart` (`src/core/part.ts`), which provides options and shared reads. Dependencies between the parts flow in one direction:

| Part | Responsibility | Depends on |
| --- | --- | --- |
| `Intake` | A Source's Trigger: stored once with its disposition, recorded on its Threads and their correlations, fanned out to the subscribed Tickets and, unless it is a person's message that reached one, queued for Eval on its primary Thread | Tickets |
| `Evals` | The Evals of Threads: batching, the gate's strength, actor and basis with the Trigger that gave them (`primary`), the deadline from the candidate's delivery and its shift by a pause, the requeue of an expired Eval, candidates, replays and hand-backs, the requeue on a Policy change, and the Decision each ends with: accept, stop, ignore or unavailable | Tickets |
| `Tickets` | The Ticket lifecycle: creation from an accept with its Mandate, Subscriptions and first Assignment, the Threads it follows and their closes (`followsDone`), attached Threads and Threads followed for context, Inputs and notes, resume and the messages a resume refuses, retry, restart, stop and end, the Subscriptions it drops, and the notice of a Policy change to the Tickets it bears on | Replies |
| `Assignments` | What the Executor and its workers report: an Assignment started, Inputs reached it or failed to, a restart interrupted it, and a worker's Report with its question for a person | Tickets, Replies |
| `Replies` | Channel writes through the `Outbox`: the acknowledgement, the answer, the result and the attention message, each by the rule that allows it | Nothing |

Commands use imperative names such as `stopTicket`; facts reported by adapters use past-tense names such as `assignmentStarted`. The query `candidate` uses a noun.

Callers receive only their role's `Pick` of the Engine: `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` or `EngineForExecutor`.

| Role | Method | Effect |
| --- | --- | --- |
| Sources | `receive(trigger)` | Stores a Trigger once and answers `stored`, `duplicate`, or `filtered` when no Source receives it; fans it out to the Tickets subscribed to its Threads, where a person's message resumes an ended Ticket at once unless processing is paused, and queues it for Eval on its primary Thread, unless it is a person's message that reached a Ticket, which stays that Ticket's |
| Sources | `bindThread(ticketId, thread, own)` | Makes an open Ticket follow one of the Source's Threads, such as a pull request's, `own` when the Ticket opened it; a closed Thread bound again is open again. The Threads' closes, not a `ready` Report, end the Ticket |
| Sources | `threadClosed(thread, outcome, at)` | A Thread closed: each open Ticket that follows it records the close, and ends once it is done with the Threads it follows (`followsDone`): no Thread it opened is open, or, when it opened none, every Thread it follows closed. It ends `merged` or `closed` as the latest of those closes did, unless work resumed after the close has not reported `ready`, or its Executor took up, by acknowledging or answering it, a person's follow-up it decides after its latest Report other than `progress`, or the end of its last turn; a `dropped` Report then ends it as the close did |
| Main Session | `candidate(triggerId)` | The Eval that holds a Trigger, as its assessor sees it |
| Main Session | `candidateDelivered(evalId)` | The Eval's candidate reached the main Session: its deadline counts from now |
| Main Session | `decide(triggerId, outcome)` | Records an Eval Decision, or a direct Decision for an explicit request. Accept creates the Ticket, Mandate, Assignment, Subscriptions and acknowledgement atomically. An inferred candidate ignored from its card records `ignoredFromCard` before the supplied reason. While `followupOwners` still owns a human follow-up, only stop is allowed |
| Main Session | `attach(ticketId, triggerId, note?)` | Routes a Trigger to a Ticket it points at, whose Executor then decides it as a follow-up, and ends the Eval that holds it, whose other Triggers wait for a fresh Eval; an ended Ticket resumes under its Mandate at once unless processing is paused. A follow-up an Executor still decides is refused, as is one routed back to the Ticket that handed it back |
| Main Session | `requestStatus(ticketId)` | Asks a waiting Executor Session for its status, and answers whether it asked |
| Main Session | `note(ticketId, text)` | Gives a Ticket's Executor a fact from other work as a text Input, which grants nothing |
| Main Session, Executor | `reply(request)` | Queues a message for the Channel its purpose names: `acknowledgement`, `answer`, `result` or `attention` |
| People | `stopTicket(ticketId, reason?)` | A person's stop, which withdraws the Mandate |
| People | `retryTicket(ticketId)` | Ends the stalled Assignment of a Ticket that waits for a person after a `failed` or `blocked` Report, or whose Input delivery failed (`canRetry`), and starts a new one |
| People | `reevaluate(triggerId)` | Queues a stored Trigger for a fresh Eval |
| People | `unsubscribe(thread)` | Drops every Subscription on a Thread, and the Tickets that followed it follow it no more; each keeps deciding the follow-ups it received there |
| People | `dismiss(decisionId)` | Dismisses the problem an `unavailable` Decision shows, which the Decision records |
| Executor | `assignmentStarted(ticketId, assignmentId)` | An Assignment runs; its waiting Inputs go out |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | Inputs reached the Assignment's Executor Session, where each waits for a step to take it |
| Executor | `inputsRead(ticketId, inputIds)` | The Executor Session took the messages that carry these Inputs into its history (a `user/message` Session event), from which its model has them; a step that claimed them and was cancelled or failed before does not count. Each counts as read once a Report or the end of a turn follows, also after a restart, and its Ticket's end does not let go of it; an Input delivered before reads were recorded counts as read once a Report or the end of a turn followed its delivery |
| Executor | `turnEnded(ticketId, assignmentId)` | A turn of the Executor Session ended, also after a Report, once nothing runs for it in the background or as it hands off to a person. What a step took before, it read (`inputsRead`) |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | Delivering Inputs failed; the Ticket shows it until a delivery succeeds, a new Assignment starts or the Ticket ends |
| Executor | `report(ticketId, report)` | Records a Report and its question for a person; `dropped` ends the Ticket, and `ready` completes one that follows no Thread, and ends one done with the Threads it follows as they ended |
| Executor | `markUnrelated(ticketId, thread, reason)` | Drops only that Ticket's Subscription to an attached Thread it found unrelated, and hands back, with the reason, the follow-ups there that the Ticket decides |
| Executor | `followForContext(ticketId, thread)` | Subscribes an open Ticket to a related Thread for context: its messages reach the Ticket but lend it no follow-up strength and do not resume it |
| Executor | `handback(ticketId, triggerId, reason)` | Records that the Ticket hands back a Trigger that reached it, with the reason its candidate carries, and queues it for a fresh Eval once no other Ticket decides it, if this Ticket did; it answers whether it queued it. A Ticket hands back each Trigger once and keeps its Subscription |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | An Assignment was running when the host stopped: one interrupted mid-work, or one that received an Input after its latest Report, starts again with a recovery note and the Inputs delivered to it that its Executor Session did not take, as a retry does; one that had reported since keeps its Session. The DshExecutor reports each at start (`resume`), oldest Ticket first, and queues again a launch that waits |
| Passes | `evaluateDue()` | Unless processing is paused: starts the Evals of the Threads whose queued Triggers wait, one per Thread with the Triggers queued meanwhile as one batch; queues the Triggers of an Eval past its deadline again, twice in a row, and records it `unavailable` the third time; and resumes the ended Tickets a person's message reached during a pause, if their Mandates still hold. An Eval whose candidate has not reached the main Session does not expire. While processing is paused, no Eval expires, and once it resumes each deadline moves later by the pause's length |
| Settings | `policyChanged(from, to, effects)` | Tells each live Ticket the change bears on how (`policyEffects` in `src/policy.ts`: a rule it was accepted under changed or no longer applies, its requester may no longer start work, or proactive work is no longer accepted), and restarts the Evals in progress under the new version |

The Engine keeps batching, authorization, fan-out, resume and attention lifecycle rules private. Several shared predicates make these rules consistent:

- `waitsForPerson` (`src/core/model.ts`): the latest Assignment reported `blocked` or `failed`, and no human message or verified delegated control has arrived since. Other automatic Inputs and failed launches remain held while this is true.
- `followupOwners`: the Tickets still responsible for a human follow-up received on their own Threads. A Ticket can be live or ended without a human stop and waiting to resume. Handing back the message ends that ownership.
- `settled`: a Decision resolved the request; stop, unavailable, routed and refused-stop Decisions do not count.
- `ticketStage` (`src/core/stage.ts`): implements the stage table in [003 Execution](003-execution.md).

When a Ticket ends, unread follow-ups return to Eval unless another Ticket still owns them or another disposition settled them. Acknowledged, answered and handed-back messages are excluded. For older records without acknowledgement dispositions, the outbox receipt supplies that fact. A final Report also covers messages waiting when the Assignment began, including the message that resumed it. The message that stopped a Ticket is not automatically re-evaluated.

After a change, the Engine emits an event from `DomainEvents` in `src/core/ports.ts`:

`trigger.received`, `eval.started`, `decision.recorded`, `ticket.created`, `ticket.resumed`, `ticket.ended`, `assignment.started`, `assignment.ended`, `thread.subscribed`, `thread.unsubscribed`, `trigger.requeued`, or `policy.changed`.

Runtime turns `ticket.ended`, `trigger.requeued` and `thread.unsubscribed` into notices. A human `trigger.received` delivered to Tickets becomes a follow-up relay. `pullEndNotices` sends one chat notice, using a stable id, when a Ticket ends merged or closed. Other events currently have no consumer.

### Model

`src/core/model.ts` holds the domain types, and `src/core/stage.ts` the Ticket stages. A Decision records why as `reason`, a list of `Reason`s (`src/core/reasons.ts`): each a `code` with its `values` and, for one Trigger of a batch, its `triggerId`.

The core's codes, such as `timeout`, `policyChanged`, `routed` and `startedTicket`, are `REASONS`, with the English that agents read through `reasonText`; a gate or a Source scope gives its own, such as `not_a_member`; and `said` carries words an assessor or a person wrote. The panel words each code by `reason.<code>`, and a Trigger a Source filtered records the Source's code the same way.

A Ticket keeps each fact once. It is open while it has no `ended`, which records when, by whom, why and with what outcome it ended; what it last said is its latest Assignment Report (`latestReport`); and its Executor Session is named after it (`workerSessionId` in `src/executor/dsh.ts`).

Its fields are typed: `origin`, the admissible Trigger that gave its Eval's batch its strength and the batch itself (`triggerId`, `triggerIds`); `execution`, what the Executor chose (`name`, `directory` and `assignment`); `delivery`, the last failed Input delivery (`error`, `at`), until a delivery succeeds, a new Assignment starts or the Ticket ends; and `follows`, the Threads a Source made it follow, each `{thread, own, closed?}`: `own` when the Ticket opened it, and `closed` with `at` and `outcome` once it closed. Tickets alone writes `follows`; the GitHub Source reads its pull requests with `pullsOf` and `pullOf` (`src/sources/github-pull.ts`).

An Input that carries a Trigger records whether a person wrote it or the optional machine-admission port verified it, which `waitsForPerson` reads. A verified delegated Input remains non-human. A Thread also lists in `context` the subscribed Tickets that follow it only for context, and counts in `expired` the Evals of its queued Triggers that expired in a row; an Evaluation records its `primary` Trigger and when its candidate was `delivered`.

A Trigger's disposition records the Tickets it reached, by fan-out or attachment, a person's requeue, each Ticket that handed it back, with the reason, and each Ticket whose Executor acknowledged or answered it.

A Mandate's `basis` (`MandateBasis`) records how the gate admitted its Trigger. Revalidation reads the receiving `source`, `scope` and `row`, the listed `sender`, matched `rules`, and `via`:

| `via` | Admission basis |
| --- | --- |
| `addressed` | An allowed sender addressed the agent |
| `followup` | A message arrived on a Thread with Tickets |
| `admission` | An admission-table cell; `observation` marks an inferred candidate |
| `bot` | A listed bot produced an inferred candidate |
| `delegation` | The optional `DelegationAdmission` port verified a machine command and its fixed parent task, assignment and read-only tools; the same port revalidates this authority |

Trigger and Thread `meta` belong to the Source. The core does not interpret them.

### Policy

`src/policy.ts` defines settings schemas, authorization and assessment rules. `settingsPolicy(settings, scope)` returns a fresh, stateless `Policy` on each use:

- `version`, `paused` and `evalTimeoutMs` describe its current state.
- `gate(trigger, thread, tickets)` returns admission strength and basis.
- `revalidate(mandate)` checks whether an existing Mandate still holds.
- `admitsInferred(rules)` permits proactive acceptance only in auto mode with enabled matching rules.

`assessmentOutcome(assessment, settings, strength)` converts the model's assessment to an Engine outcome. It requires a judgement for every enabled rule, settled direction, a matching rule and evidence of intent. Outside auto mode, an inferred accept becomes a “would accept” record.

`policyEffects(tickets, old, now, scope)` identifies which open Tickets a change affects and how. `Engine.policyChanged` notifies only those Tickets. `policyVersion` hashes rules, accept mode and the Sources' Policy parts, including bot lists.

### Store

`Store` (`src/app/store.ts`) owns one SQLite database. Runtime acquires the directory lock before opening it, preventing a second process from migrating or writing the same state.

Its interfaces are grouped by purpose:

- **Domain repositories:** `atomic`, plus `triggers`, `threads`, `tickets` and `decisions`, each with `get`, `save` and list queries. Indexed working sets are `threads.active()`, `tickets.open()`, `tickets.active()` and `read.subscribedThreads`.
- **Read queries:** `read` serves views, tools and Source polls through methods such as `threadTriggers`, `triggerStats`, `search` and `droppedReplies`. These methods never write.
- **Source metadata:** `threads.describe` and `threads.patchMeta` update Source-owned Thread metadata.
- **Settings:** `settings`, `saveSettings`, `blockRevision` and `settingsHistory`. Settings and prompts use numbered `Versions` (`src/app/versions.ts`).
- **Outbox receipts:** `replyStatus` and `receipts`, written only by Outbox. Receipt operations are `get`, `waiting`, `behind`, `add`, `settle` and `withdraw`. `behind` checks whether an earlier message for the same Ticket and conversation is waiting with fewer than three failures. A withdrawn message settles with `channelGone` or `channelIgnored`. Read queries expose failed and dropped replies through `failingReplies`, `droppedReplies` and `droppedSince`.
- **Typed key-value records:** `get`, `set`, `delete` and `keys`, using entries from `KV`.

`afterCommit` runs an action only after the transaction commits, never after rollback. Runtime reads records in their stored shape; the schema 11 migration converts older supported records at startup.

### Effects

`Effects` (`src/app/effects.ts`) is the durable side-effect queue. A command calls `enqueue(kind, key, payload)` inside its transaction; execution begins only after commit.

Each kind/key pair has one row. Enqueuing the same waiting key replaces its payload and makes it due immediately without changing queue order. `handle(kind, run, options)` registers one handler per kind. It processes due rows oldest first, up to the concurrency limit.

Failures retry with exponential backoff. Throwing `Later` defers work without counting a failure, for example when no worker slot is available. `start` begins processing after setup, `drain` stops it during shutdown while preserving pending rows, and `pending`/`idle` expose queue state.

| Kind | Handler | Does | At once | Retry |
| --- | --- | --- | --- | --- |
| `assessment` | MasterAssessor | Steers an Eval's candidate card into the main Session's turn, then tells the Engine it was delivered, which starts the Eval's deadline | 4, none while paused | 2 s doubling to 60 s |
| `launch` | DshExecutor | Launches a pending Assignment: prepare command, Executor Session, assignment message | The free worker slots, none while paused | A passing failure of the model provider or the network runs again after 5 s doubling to 300 s, three times; any other failure, and a failed prepare command, fails its Ticket. One held by a pause or by full worker slots tries again after 5 s |
| `delivery` | DshExecutor | Hands a Ticket's waiting Inputs to its running Assignment, in order | 4, none while paused | 2 s doubling to 60 s; one that waits for a worker slot tries again after 2 s |
| `relay` | Sessions | Steers a worker's report or question, or a person's follow-up, into the main Session's turn | 1, in queue order | 2 s doubling to 60 s |
| `notice` | Sessions | Injects a notice into the main Session without waking it | 1, in queue order | 2 s doubling to 60 s |
| `reply` | Outbox | Sends a message for a Channel through its Source, after the earlier messages of its Ticket to its conversation that have not failed three times; withdrawing the message cancels it | 1, none while paused | 5 s doubling to 300 s; one whose Source is off, or behind an earlier message, tries again after 5 s |

Each kind has a health entry under its name. It reports an error once one of its effects failed three times in a row, except `delivery`, whose failures show on their Ticket instead. Relays keep their order, and so do notices; a failed one holds back the later ones of its kind.

### Sources

Sources extend the host through `SourceKind`, defined in `src/sources/kind.ts`. A kind declares its identity, title, description, configuration `schema` and `fields`, derived `facts`, and `health` entries. Optional behavior includes `scope`, a `channel` (`allowed`, `send`, `link`), `threadContext`, `find`, `policy`, `environment` and `refreshLabels`.

`SourceRegistry` (`registry.ts`) owns registered kinds and stored instances, and implements the Engine's `SourceScope`. Registration claims health entries on `HealthBoard`; duplicate claims and reserved `sync:` names are refused. A SourceContext writes only through its registration's claimed entries, so reports after unregistration do nothing.

Registry configuration methods include `kind`, `instances`, `instance`, `validate`, `validatePolicy`, `policyPart`, `channelAllowed`, `declarations`, `environments`, `find` and `scope`. `find` asks each kind that supports search.

Generic code accesses Source behavior through the registry. `send(message, commands)` calls the kind's Channel and returns `sent`, `gone` or `waiting` if the kind is not installed. `link` resolves its Channel link. `threadContext` pairs a kind's reader with its configuration, or returns nothing when the kind has no reader. Invalid stored configuration disables the instance.

Plugins receive `SourceHost`: the registry and `context(kind)`. The kind itself uses a narrower `SourceContext`, built by `sourceContextOf` in `src/app/source-context.ts`.

That context supplies deployment and commands, setup readiness (`ready`, `configured`, `problem`), configuration, `receive`, `atomic`, and typed `state`. It also exposes Thread reads and metadata writes, Ticket reads and binding/closure commands, Trigger reads, `notify` through Outbox, and `report` for declared health entries.

### DshExecutor

`DshExecutor` (`src/executor/dsh.ts`) provides one Session and directory per Ticket. `start` and `deliver` enqueue `launch` and `delivery` effects. `stop` cancels the turn through `Store.afterCommit`, so a rolled-back end does not stop the worker.

`prepare(ticket, outcome)` supplies the Engine's `prepareTicket` hook: short name, directory and `ticketExecution` assignment text. `workerSessionId(ticket.id)` derives the Session id.

`WorkerSlots` reserves capacity before a launch or a delivery that wakes an idle worker. A human message can use one slot beyond `maxWorkers`, and wakes have priority over launches. `activeCount` supplies panel load.

#### Managed repositories (v2 Batch 1)

The Ticket keeps its Session directory for its entire lifetime. When an Assignment needs project code, `DshExecutor.prepareWorkspace` calls the host's `prepareTicketWorkspace` hook before checking whether that directory already exists. The process manager verifies the original order, current Assignment and project scope. `WorkspaceAllocator` requests the repositories in a stable order, waits in the project's bounded FIFO queue when necessary and mounts the default checkout at `repo`. Multi-repository work also gets `repos/<alias>`. The pool checks out the selected commit and records preparation by lease, commit and command digest.

For a registered repository, the host issues a short-lived lease for the local Git and GitHub CLI endpoints. Before a write, the broker checks the original user grant, the grant at Ticket creation, the parent chain, the organization's role, branch protections and the current operation permit. It records the operation before sending it. If the result is uncertain, the host must compare remote state with the recorded expectations before retrying.

The Batch 1 design assigns credential lookup to `jarvis/workspace-hub/credential-resolver.mjs`. The host resolves the selected account's credential for its own request. The Worker receives a local lease token, and the repository registry stores only profile metadata.

Code handoffs identify repositories and exact commits. The receiving department must have its own permission to read them. On release the allocator revokes access and detaches the mounts. The pool stops remaining processes, preserves work that needs recovery and cleans reusable checkouts. A saved checkpoint belongs to the Ticket even if a different Assignment later leases the same checkout.

#### Executor recovery

Transient provider and network failures get three retries. Launches use effect backoff; failed turns receive continuation messages after 15, 30 and 60 seconds. `inputMessage` renders each Input from current Ticket state, and `mandateInstructions` adds the matched-rule limits for inferred work.

`install` subscribes to Session events; `dispose` unsubscribes. A turn end normally reports waiting, except after readiness or while human action is required. Errors report failed. At startup, `resume` reports interrupted Assignments through `assignmentInterrupted` and requeues pending launches that do not wait for a person, oldest Ticket first.

### MasterAssessor

`MasterAssessor` (`src/app/assessment.ts`) lets the main Session assess proactive candidates. `request` queues an assessment effect; `release` drops cached state when its Eval ends.

Its `context`, `read` and `decide` methods serve `orchestrator_eval`, `orchestrator_eval_read` and `orchestrator_eval_decide`. They provide bounded Thread context through `SourceRegistry.threadContext`, repository context, and decision submission. A kind without a context reader supplies only the Trigger and batch.

`assessmentOutcome` converts the model's answer for `Engine.decide`. Evals checks inferred acceptance against the current Policy again.

### Settings

`Settings` (`src/app/settings.ts`) reads and writes revisioned settings blocks. `current` and `view` read them; `save(block, value, revision, origin)` validates a save; `pause(paused, origin)` changes the separate `paused` setting.

Every save declares its origin: `panel`, `tool` or `sync`. Only `panel` can change the execution environment or fields listed in `SETUP_FIELDS` (`src/deployment.ts`).

A Policy-version change calculates `policyEffects`, records which Tickets were notified, and calls `Engine.policyChanged`. `syncable` and `sync(id)` refresh a Source's Policy part. `refreshLabels(id)` refreshes display names.

### Prompts

`Prompts` (`src/app/prompts.ts`) stores configurations as `Versions`. `current`, `version` and `history` read them; `validate`, `preview` and `save(value, baseRevision, source)` check and save them. `compose` and `skills` build Session text.

`builtInParts` lists override keys, roles, default text and required template placeholders. Each override stores team `text` and a `base`: the `builtInBase` key of its original default. Saves preserve that default under `KV.prompts.builtIn`. `defaultChanged` then reports changed defaults, their old text when available, and removed parts.

Validation inherits an omitted base from the saved override, drops removed parts already present in saved data, and rejects blank text or other unknown keys. This allows the save tool to round-trip a configuration it read. `environmentSection` and `policySection` substitute template values once, using own keys only. Configurations without overrides use defaults.

### Role skills and project runbooks

`loadVersionedSkills` in `src/app/skill-files.ts` reads two directories tracked in Git. Each skill has a `SKILL.md` card and links to files under its own `references/` directory. The loader checks the links and rejects duplicate names. `Prompts.skills` selects cards for the current Assignment. A saved card takes precedence over the packaged text of the same name, and the Session can read the packaged references on demand.

- `skills/sj-roles/` contains five shared delivery roles. `sj-coordinator` assigns work and checks acceptance criteria. `sj-developer` implements and tests changes. `sj-qa-verifier` runs the tests and exercises the user journey. `sj-quality-reviewer` audits the diff and can request a targeted check from QA. `sj-release-ops` checks authorization, verifies the release and handles rollback. The same directory also provides `sj-requirements` for clarifying requirements and writing testable acceptance criteria.
- `skills/project-runbooks/` holds project-specific procedures. `ttjf-prod-deploy` covers production deployment and recovery. `superjarvis-self-update` covers staging and confirming an update. The current `ProjectProfile` names the runbook. Before exposing it to a Worker, `jarvis/process-runtime/native-host.mjs` requires exactly one repository scope with matching project and repository IDs and the `release-merge` role. Selecting a skill grants no tool permissions.

### Sessions

`Sessions` (`src/app/sessions.ts`) manages DeepSeek Harness Sessions for both roles. `ensure` creates a Session with its role's model. `install` follows agent events and registers prompts, skills and tools for managed Sessions.

For high-risk work, `ScopedRouter` binds the planning assignment to its actual author. The plan's saved report supplies `planEvidenceId`. A continuation sends that plan to one independent department for `design_review`. Only that department's completed assignment can supply an approval for the same evidence. The next continuation records the reviewer and plan on the execution decision. Release permissions still apply separately.

The scoped command records the Engine decision ID in `DecisionLedger` after the execution target and assignment are known. The assessor records a fallback only when it owns the decision. The Engine state and the corresponding ledger entry commit together.

`prompt` delivers once per request id. `relay` and `notify` enqueue main-Session messages handled by the `relay` and `notice` effects. `src/app/notices.ts` defines their content; `delivery` checks whether a message arrived.

Each model request binds the Session to the current prompt revision. The revisions it used are stored durably: `promptVersion` identifies the active one and `mayRead` restricts which versions a worker can inspect. Registrations are tracked in one map per agent.

`status` and `promptVersion` serve prompt pages. Saves go through `Prompts.save` and notify the main Session. `modelRetry` exposes model-budget retry state.

### Glue

| Glue | Translates |
| --- | --- |
| `src/app/runtime.ts` | The composition root: builds the parts with the interfaces they use, registers the routes and the Source host, and starts and stops dsh-superagent |
| `src/app/notices.ts` | Domain events and worker reports into notices and relays for the main Session |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | Tool arguments of the main Session and the Executor Sessions into calls of the core classes, and their results into cards |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | HTTP requests into calls, and Store reads into the panel's views; `api.ts` types every route for the panel |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | Resource names into reads, source messages into links, records into compact cards for models |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | GitHub and Feishu payloads into Triggers and Thread facts, and messages into CLI calls |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | Setup probes and problems, CLI transport, the agent's process environment |

## Dependency rules

- **Explicit, narrow dependencies.** Each class receives an interface that names what it uses, mostly as `Pick` types of other classes: `ExecutorHost`, `AssessorHost`, `SessionsHost`, `SettingsHost`, `SetupHost`, `PassesHost` and `OutboxHost` for the core classes, and `HttpHost`, `MainToolsHost`, `ExecutorToolsHost`, `ResourceHost`, `LinkHost` and `SourceContextDeps` for the glue, with the Engine as the `Pick` of the role that calls it. The Runtime passes itself only behind such an interface. A Source plugin injects the `orchestrator` service, which its type names as a `SourceHost`: the registry and `context(kind)`; its kind's code sees only its `SourceContext`.
- **What may import what.** `src/core` imports nothing outside itself apart from Node's hashing, and does no I/O. `src/sources` imports nothing from `src/app`. The panel imports only types from the host side, and the plain values of `src/admission.ts`, `src/limits.ts`, `src/setup.ts`, `src/navigation.ts`, `src/sources/host.ts`, `src/core/errors.ts`, `src/core/reasons.ts` and the filter lists of `src/app/api.ts`.
- **One writer per state.** Each kind of state has one writer, and the others read it or ask that writer.

  | State | Writer |
  | --- | --- |
  | Triggers, Threads, Decisions, Tickets, Assignments | Engine |
  | A Source's read positions, and the meta it keeps on its Threads (`label`, `url`, `facts` and its own keys) | That Source, through `SourceContext` |
  | Settings and their history | Settings |
  | Prompt versions | Prompts |
  | Effect rows | Effects |
  | Outbox receipts | The Outbox: the Engine's messages and Sources' `notify` go through its `send`, and its `reply` effects mark them |
  | A health entry | The part that claimed it on the `HealthBoard` (`src/infra/health.ts`), which refuses a second claim: `runtime` the Runtime, which Passes report through, `evals` the Runtime after each pass, `models` Sessions, each effect kind Effects, `worker` the DshExecutor, a Source kind's entries the SourceRegistry for that kind's Source, `sync:<id>` Settings |

  A Source changes a Ticket only through `SourceContext.tickets.bindThread` and `threadClosed`, which call the Engine.
- **Requests and facts.** A method that asks for something is named by an imperative verb and its object, such as `stopTicket` or `bindThread`, and may be refused; a method that records what an adapter did is named in the past tense, such as `assignmentStarted` or `deliveryFailed`. Each host receives the Engine as the role type it needs.
- **Typed fields, and Source data under the Source.** The code reads typed fields of Tickets and Mandates. A Source keeps nothing on a Ticket: which of its Threads a Ticket follows is the Ticket's `follows`, and what it keeps about a Trigger or a Thread is in their `meta`.
- **Fixed refusals.** A refusal a person or an agent can cause is a `UserError(code, values)` from `USER_ERRORS` in `src/core/errors.ts`. The management API answers a `missing` code with 404 and the others with 400, and the panel words each code in its language. Setup problems are `SetupError` codes (`src/setup.ts`) and fixed health texts `HealthCode`s (`src/sources/host.ts`), worded the same way.
### Source-specific dependencies

Some generic modules still refer directly to GitHub or Feishu:

- Outbox applies the Feishu chat word limit.
- `src/app/links.ts` resolves Feishu message links and `repliedTo`. It and Runtime read settings with `feishuSettings`.
- `src/app/resources.ts` reads the `feishu/` and `github/` originals; `src/app/cards.ts` uses `pullOf` for Ticket cards.
- Runtime sends `pullEndNotices` for merged or closed Tickets.
- Executor tools bind reported pull requests with `readPull` and `claimPull`, using the GitHub context exposed by Runtime.
- MasterAssessor reads repository files with `readRepositoryPath`.
- GitHub and Feishu have built-in Source skills under `skills/dsh-superagent-*/`. Migration converts their schema-10 records.
- Setup probes only GitHub and Feishu account fields (`SETUP_FIELDS`). Only those Sources receive account setup problems through `SourceContext.problem`.


### Delegation, files and acceptance in v2

`ScopedRouter.commit` checks the current work and request sequence on both sides of a synchronous routing decision. The Store transaction covers the Engine change, the participant budget and the `DecisionLedger` entry. When risk calls for an independent plan review, the reviewer must identify the same plan and cannot be one of its authors. A rejected decision rolls the transaction back.

The parent passes the original requirement and the structured `AcceptanceSpec` to the child. `DeterministicAdmission` can admit an authenticated internal request with complete inline context. Rework with previous results and assignments that need indexed pages go through preparation. The child reads the original history through `delegation_context_read`. QA and quality review can then compare evidence with the same criteria and candidate revision.

`MaterialGrantStore` keeps a finalized version in `artifact_versions` independently of the producing Ticket. `TaskFiles.resolveArtifactVersion` checks the consumer's current grant and matches the digest, `originWorkRef`, `producerTicketId` and `producerAssignmentId`. Stopping a producer leaves the version available to authorized consumers. A reader can use the verified immutable path directly. A writer gets a separate copy, published after its digest matches. A child that needs another file can ask its parent for a scoped `SupplyAction`.

The host checks `HostAttestedConstraints` at dispatch, before tool execution, when registering output and during verification. Required reuse binds the original source and its digest to the authorized work. Missing proof blocks progress and calls for user attention. Where a draft is optional, the decision records the reason for proceeding without it. After asynchronous file staging the reporting tool rechecks incoming input, execution state and report contents before publishing. Outgoing delivery receipts can settle during staging.

## Modules

| Path | Responsibility |
| --- | --- |
| `src/index.ts` | The main plugin entry: reads the machine settings, starts the Runtime, and gives it the restart that a save of a Source's account uses |
| `src/deployment.ts` | The plugin `Config` and `Machine`; `resolveDeployment` and `resolveFeishuBot` read the repository and the accounts from the Source settings, each CLI run as Executor shells run it; `SETUP_FIELDS` lists the Source fields setup reads. The code names no person, account or organization |
| `src/setup.ts` | Setup problems: `SetupError`, with a code, the place that fixes it and the English text the log, the main Session and the panel share |
| `src/policy.ts` | The Policy: the settings schemas by block, the Policy version, the gate and Mandate revalidation |
| `src/admission.ts` | The admission table's values, each cell's options and defaults, shared with the panel |
| `src/limits.ts` | The limits of the values a person sets, which the settings schemas check and the panel's fields offer |
| `src/kv.ts` | `KV`: every family of `kv` records with its key, its value's type and its owner, and the `Key` and `Family` types the Store and `SourceContext.state` take |
| `src/github-draft-refs.ts` | Validates repository and short branch names at the user-order and delivery boundaries |
| `src/navigation.ts` | Opens a DeepSeek Harness Session from the panel once the host's catalog lists it |
| `src/core/worker-help.ts` | Tracks scoped requests, per-revision answers and durable wait and resume state in the original ticket |
| `src/core/acceptance-spec.ts` | Freezes the criteria and digest of an `AcceptanceSpec`, checks evidence coverage and revalidates the candidate binding |
| `src/core/join-barrier.ts` | `JoinBarrier` combines independent QA and quality verdicts, handles requests for dynamic verification and checks release approval |
| `src/core/completion-policy.ts` | Records stage evidence and checks pending work, saved deliverables and the handoff pull request head before completion |
| `src/core/pull-registry.ts` | `PullRegistry` relates one pull request to several role-specific Tickets and tracks their separate lifetimes |
| `src/core/model.ts` | The domain types, among them the typed Ticket and `MandateBasis`, with `threadKey`, `ticketOutcome`, `reached`, `followupOwners`, `settled`, `waitsForPerson`, `liveTicket`, `runningAssignment`, `latestAssignment` and `latestReport` |
| `src/core/ports.ts` | The ports: `Repositories`, `Policy`, `SourceScope`, `Assessor`, `Executor`, `Outbox`, and the domain events |
| `src/core/engine.ts` | The Engine, the core's entry point, and the role interfaces `EngineForSources`, `EngineForMainSession`, `EngineForPeople`, `EngineForSettings` and `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`, the base of the Engine's parts, and `EngineOptions` |
| `src/core/delegated-work.ts` | Binds each delegated stage to its owner and assignment, checks design approvals, and verifies document handoffs |
| `src/core/dispatch.ts` | Persistent command identity, exclusive Thread ownership, target and authorization checks, current-question validation, and atomic consumption receipts across intake, routing and replay |
| `src/core/intake.ts` | `Intake`: Triggers from Sources, to their Tickets and, unless a person's message reached one, to Eval |
| `src/core/evals.ts` | `Evals`: the Evals of Threads and their Decisions |
| `src/core/tickets.ts` | `Tickets`: the Ticket lifecycle, the Threads a Ticket follows, Subscriptions and Inputs |
| `src/core/assignments.ts` | `Assignments`: the Executor's facts and its workers' Reports |
| `src/core/result-reviews.ts` | `ResultReviews`: durable evidence, original-goal acceptance and remaining work under the same Mandate, with input/authority CAS and idempotent decisions |
| `src/core/router-recovery.ts` | Matches failed Router requests to active evaluations or reviews and rechecks authority, evidence, deadlines and retry limits |
| `src/core/replies.ts` | `Replies`: the Engine's Channel writes |
| `src/core/stage.ts` | `ticketStage` and `canRetry`: the Ticket stages of [003 Execution](003-execution.md) |
| `src/core/errors.ts` | `UserError` and `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`, `REASONS` and `reasonText`: why the core recorded a Decision or set a Trigger aside, by code |
| `src/core/ids.ts` | `key`: ids derived from their inputs, equal for equal inputs |
| `src/core/memory.ts` | `MemoryRepositories`: the Store's repositories in memory, in the Store's order and with its nested rollback, for domain tests |
| `src/core/index.ts` | The core's exports |
| `src/app/runtime.ts` | The Runtime, the composition root, with its start and stop |
| `src/app/runtime-ports.ts` | Native Session, executor, model and deployment contracts for the original Runtime in a shared DSH host |
| `src/app/machine-settings.ts` | Organization-owned machine limits, verified defaults, validation and independent revision history |
| `src/app/setup.ts` | Setup, and `setupChanged`, whether a save changes a field setup reads |
| `src/app/passes.ts` | Passes, the pass scheduler |
| `src/app/outbox.ts` | The Outbox: the Engine's `Outbox` port, the receipts and the `reply` effects that send them |
| `src/app/notices.ts` | The main Session's notices and relays: `eventNotice`, `reportRelay`, `resultRelay` and `followupRelay` |
| `src/app/store.ts` | The Store, and `Receipt`, a message of the outbox |
| `src/app/store-read.ts` | `storeReads`: the Store's read queries for the views, the tools and the Sources' polls, which never write |
| `src/app/migration.ts` | Schema version bounds (current 12) and the legacy schema 10-to-11 record conversion; the Store adds the schema 12 command index without repeating that conversion |
| `src/app/effects.ts` | Effects |
| `src/app/versions.ts` | `Versions`: a record kept as numbered snapshots with a pointer to the current one, for the settings and the prompts |
| `src/app/cache.ts` | `TextCache`: texts kept in memory within a size, the least recently used dropped first |
| `src/app/settings.ts` | Settings |
| `src/app/settings-history.ts` | `policyHistory`: each saved settings revision with what it changed from the one before |
| `src/app/github-connection.ts` | Normalizes repository URLs, finds the CLI and checks account, repository and notification access. An explicit internal read-only connection requires pull access. Write access remains the default. Persists recoverable attempts and saves through Settings with a revision check |
| `src/app/prompts.ts` | Prompts, `builtInParts`, the built-in parts a team may override, and `promptParts`, the order of a role's prompt sections |
| `src/app/context.ts` | The built-in prompt text, read from `prompts/`, and the transcript entries Sessions read |
| `src/app/skill-files.ts` | `promptFile` joins a file's one-sentence lines into paragraphs. The module also loads Source skills, role skills and project runbooks and checks reference paths |
| `src/app/help.ts` | Validates Router decisions for a direct Worker request |
| `src/app/sessions.ts` | Sessions |
| `src/app/delivery.ts` | `AgentDelivery`: delivers a message to a DeepSeek Harness agent once per request id, also across a restored Session |
| `src/app/retry-health.ts` | `RetryHealth`: which Sessions wait on a model budget retry, for the `models` health entry |
| `src/app/router-turn.ts` | Tracks terminal master turns, consumed relay IDs and the actual and pending model selections |
| `src/app/role-models.ts` | Resolves the Eval and Executor models, and seeds a new Session with its role's model |
| `src/app/assessment.ts` | The MasterAssessor, the assessment schema and the window `orchestrator_eval` answers |
| `src/app/execution-environment.ts` | The execution environment: its variables, a Ticket's values, the directory root and the lines of the prompt section, which `src/app/prompts.ts` fills into its template |
| `src/app/source-context.ts` | `sourceContextOf`: each Source kind's `SourceContext` |
| `src/app/links.ts` | `sourceLink`, the page of a Trigger's message, and `candidateCard` |
| `src/app/cards.ts` | Compact cards of Triggers, Tickets, Threads and Decisions for models, the closed set of ticket card states `TICKET_STATES`, and `textPage` |
| `src/app/department-requirement.ts` | Required department responsibility, tools and remaining instructions used by the original routing and review tools |
| `src/app/resources.ts` | `RESOURCES` and `readResource`: what `orchestrator_read` reads, for each role |
| `src/app/tools/tool.ts` | The `Tool` type, `readTool`, the `orchestrator_read` of both roles, and `AcknowledgementSchema` |
| `src/app/project-profile.ts` | Reads the project profile, builds and verifies the manifest of assets from the selected comparison and renders it for the Session |
| `src/app/scoped-router.ts` | `ScopedRouter` ties routing requests to a work reference and applies risk, participant and plan rules. `DecisionLedger` retains the corresponding decisions |
| `src/app/tools/main.ts` | The main Session's tools, including the routing commit that applies the Engine decision under the current Router request |
| `src/app/worker-decisions.ts` | Validates decision content and binds the producer, assignment and timestamp in the report transaction |
| `src/app/tools/executor.ts` | Executor Session tools check report ownership before and after staging deliverables. `WorkspacePublicationRequired` identifies an Assignment missing publication proof |
| `src/app/http.ts` | Enforces same-origin checks, request limits and failure statuses for `/orchestrator/api`. Validates and forwards the optional GitHub connection `accessMode` |
| `src/app/api.ts` | `Api`, every route with its parameters, query, body and response, and the filters of the lists; it imports only types, so the panel bundles it |
| `src/app/views/text.ts` | The two forms of a view's text: `preview`, plain text on one line, and `markdown` without HTML; `plain` and `readable` |
| `src/app/views/records.ts` | The rows the views share: Triggers, Tickets, Threads, Decisions and Channel links, and `ownersOf`, the owners of follow-ups as one request reads them |
| `src/app/views/tickets.ts` | The Ticket lists by stage, a Ticket's page, the Mandate basis facts and the Executor's load |
| `src/app/views/threads.ts` | The Thread lists, a Thread's timeline, the search and the Decision list |
| `src/app/views/sources.ts` | The Source status: each Source instance's state, its last day's counts, and what it filtered and dropped in that day |
| `src/app/views/settings.ts` | The settings page's view: each block with its revision, each Source's settings with its kind's form, and the execution environment |
| `src/app/views/overview.ts` | The overview: Tickets that need a person, problems, the last day's flow and the Executor's load |
| `src/executor/dsh.ts` | The DshExecutor, `WorkerSlots`, `ticketExecution`, `inputMessage` and `mandateInstructions` |
| `src/executor/native.ts` | Same-process implementation of native executor operations using the original DSH background and Session mechanisms |
| `src/executor/background.ts` | A worker's background work in DeepSeek Harness, the shell jobs its Session owns (`ctx.jobs`) and its subagents (`ctx.subagents`): `runningJobs`, `untilQuiet`, `killJobs`, `collectJobs`, `stopSubagents`, `stopBackground`, `until`, and `cancelled`, the workers whose turn a stop of their subagents cancelled |
| `src/infra/commands.ts` | `Commands`, the CLI transport: `run`; `api` and `pages`, limited to the configured repository and validated; `lark` as the bot; `git`. `CliError` carries the code a command's output reports, such as a GitHub HTTP status, and a command that prints nothing fails with how it ended, never with its arguments; `validItems` skips and counts the malformed items of a list |
| `src/infra/command-line.ts` | Platform command resolution, literal PowerShell arguments and prepare commands, explicit exit propagation, and refusal of Windows batch CLIs |
| `src/infra/environment.ts` | The agent's process environment: command shims, the git configuration and credential helper, `runAsWorker`, and the checks of the environment and of a Ticket's directory |
| `src/infra/github-credentials.ts` | Immutable profile-scoped GitHub CLI wrappers and Windows CurrentUser DPAPI credential storage, with candidate cleanup and account isolation |
| `src/infra/github-portable.ts` | Verifies signed portable GitHub CLI binaries discovered on Windows and copies them into the owning profile |
| `src/infra/github-process.ts` | Bounded GitHub version/API subprocesses, safe errors, and Windows wrapper/native-child process-tree cancellation |
| `src/infra/host-paths.ts` | Host absolute-path validation, including fully qualified Windows drives and UNC shares |
| `src/infra/paths.ts` | The package's root, where packaged files are |
| `src/infra/text.ts` | Word counts and the chat message limit, `fill` and `sameName` |
| `src/infra/health.ts` | The `HealthBoard`, every part's health entry, each claimed by its one writer |
| `src/sources/kind.ts` | The `SourceKind` protocol |
| `src/sources/delegation-context.ts` | Typed complete parent task material, accepted mandate and source identities exposed through ownership-checked delegated resources |
| `src/process-runtime/business-verification.ts` | Checks the registered output and required reuse evidence, compares business checks with authenticated job observations and binds both gateway deliveries to the reviewed report |
| `src/process-runtime/model-verification.ts` | Resolve the assigned browser check from the original plan and expose the scoped Worker verification operation. |
| `src/process-runtime/material-checks.ts` | Recheck the original assignment, tool and required evidence at the point of use. |
| `src/process-runtime/task-materials.ts` | Host-issued repository, CI, artifact and environment material contracts, target-bound facts, freshness checks and deterministic admission |
| `src/sources/registry.ts` | `SourceRegistry` |
| `src/sources/host.ts` | `SourceHost`, `SourceContext`, `Health`, `health` and the fixed health texts |
| `src/sources/poll.ts` | What GitHub and Feishu polling share: `POLL_HORIZON_MS`, `polled`, `cursorAt`, and `pollThreads`, which keeps a failure on its Thread as `pollError` |
| `src/sources/github.ts` | The GitHub kind and plugin entry, exported as `./github-watch`: a poll round of notifications, the pull requests of open Tickets with their CI, and subscribed Threads |
| `src/sources/github-trigger.ts` | GitHub comments, reviews, Issue bodies and CI changes as Triggers, and GitHub addresses |
| `src/sources/github-pull.ts` | `claimPull` and `observePull` manage the pull requests a Ticket follows. `UnownedPull` excludes unrelated matches across repositories. The Source reports closure to the Engine and `pullEndNotices` prepares the chat notice |
| `src/sources/github-channel.ts` | The GitHub Channel: comments and review thread replies, `sent` or `gone` |
| `src/sources/github-read.ts` | CI snapshots, repository reads, the `github/` resources, and `githubThreadContext`: an Issue's or pull request's conversation by page |
| `src/sources/feishu.ts` | The Feishu kind and plugin entry, exported as `./feishu-watch` |
| `src/sources/feishu-trigger.ts` | Feishu messages as Triggers, by one rule for live events, history pages and topic pages |
| `src/sources/feishu-loops.ts` | The Feishu loops: the event consumer, history recovery, chat names and polling of subscribed topics |
| `src/sources/feishu-channel.ts` | The Feishu Channel: topic replies, `sent` or `gone` |
| `src/sources/feishu-read.ts` | The `feishu/` reads of a Trigger's message, its root, parent and topic, and `feishuThreadContext`, which gives them to assessments with their images |
| `src/sources/admission-context.ts` | The bounded window an assessment starts from: the first pages of a Trigger's Thread, read through its kind, and the messages around the Trigger |
| `src/sources/feishu-image.ts` | Reads a Feishu message's image as an attachment for the assessing Session |
| `src/jarvis-gateway/index.ts` | Optional same-process Gateway plugin, configuration, Source registration, service exposure and bounded reconciliation lifecycle |
| `src/process-runtime/runtime.ts` | Independent organization entry, durable user conversations, delegated results and scoped cancellation through each business owner |
| `src/process-runtime/role-guidance.ts` | Shares fixed instructions between prompt assembly and credential detection, keeping dynamic text and custom prompts in scope |
| `src/process-runtime/pull-policy.ts` | Pins the material protocol at ticket creation across restarts and upgrades |
| `src/process-runtime/material-fetch.ts` | Checks the current Assignment and receiver grant, activates each requested batch and provides verified direct reads or resumable copies |
| `src/process-runtime/parent-help.ts` | Handles revisioned child requests, authorized read-only supply turns and supplemental delegations alongside parallel work |
| `src/process-runtime/pr-preflight.ts` | Checks pull request readiness and identifies regression tests before review |
| `src/process-runtime/original-runtime.ts` | `OrganizationRuntime` binds GitHub reads to the authorized repository. The module composes the original Runtime, adapts native ports and manages Source registration, lifecycle and verified root adoption |
| `src/process-runtime/parent-repository.ts` | Binds the selected parent repository to a task and grants Worker access to its pinned files |
| `src/process-runtime/execution-summary.ts` | Reads the current validated Router and Worker settings from one consistent Store snapshot without starting an organization. |
| `src/process-runtime/github-source-inspection.ts` | Verifies same-revision GitHub Source configuration without opening a connection or releasing account details |
| `src/process-runtime/parent-repository-objects.ts` | Reads verified Git objects and caches content-addressed file pages |
| `src/process-runtime/original-config.ts` | Lossless legacy configuration archive and original Settings/Prompts initialization and migration through their real version mechanisms |
| `src/process-runtime/copy-seed.ts` | Applies copied organization Settings, Prompts and machine limits atomically during instance initialization with durable applied/failed receipts |
| `src/process-runtime/engine-config.ts` | Legacy five-section schema and defaults retained for validation and migration archives |
| `src/process-runtime/task-files.ts` | `TaskFiles` binds deliverables to the execution directory, inspects archive entries and file signatures for repository or dependency payloads, verifies registration constraints and resolves authorized finalized versions |
| `src/process-runtime/worker-capabilities.ts` | Shared supported Worker tool and selected-skill configuration schemas |
| `src/process-runtime/capability-drain.ts` | Durable configuration admission holds, exact active-work projection and confirmed stopping through the original Runtime and Engine |
| `src/process-runtime/delegation-contract.ts` | Machine commands, direct capability catalogs, linked assignments, structured acceptance criteria and the ancestry of verified results |
| `src/process-runtime/research-draft-worker.ts` | Shares one draft search per research assignment, reuses a completed proposal and rechecks the caller's authority before returning it |
| `src/process-runtime/research-verification.ts` | Runs the original metrics tests against reviewed comparison changes, searches for a unique passing draft and records candidate verification results |
| `src/process-runtime/research-receipt.ts` | Verifies a child's test receipt against the authorized inputs, assignment and delivered file, and checks automatic repair evidence against the earlier rejection |
| `src/process-runtime/github-draft-contract.ts` | Identifies a delegated draft by its original order and branch pair, and validates requests, remote observations and receipts |
| `src/process-runtime/github-draft-worker.ts` | Binds the development assignment to its candidate, requests delivery and records the verified receipt |
| `src/process-runtime/github-draft-owner.ts` | Uses the connection owner's identity to verify refs, create or recover the authorized draft, and read back its versions |
| `src/process-runtime/github-draft-attempt.ts` | Persists the draft write intent and fences unresolved remote effects before reuse |
| `src/process-runtime/github-draft-prior.ts` | Rechecks the exact predecessor result through the original owner without issuing a write |
| `src/process-runtime/handoff.ts` | Binds transfers to the current assignment and immutable manifest. Checks required materials and records optional fallback decisions |
| `jarvis/process-runtime/artifact-http.mjs` | Checks the requesting principal and grant before serving a version over HTTP |
| `jarvis/process-runtime/artifact-batch.mjs` | Leases authenticated producer generations for handoffs with independent authorization on each chunk |
| `jarvis/dsh/runtime.mjs` | Opens the shared project store, registry and external operation ledger. `ProjectRepositories` resolves project accounts and branches. `GithubSubscriptions` subscribes eligible organizations using their saved Source configuration |
| `jarvis/workspace-hub/index.mjs` | Exposes the workspace services used by the host |
| `jarvis/workspace-hub/credential-resolver.mjs` | Resolves the selected account through GitHub CLI, macOS Keychain or Windows DPAPI. `GithubApi` handles authenticated calls on the host. `CredentialError` carries failures and command output is stripped of credentials |
| `jarvis/workspace-hub/repo-registry.mjs` | `RepoRegistry` stores account metadata, project aliases and organization policies. `evaluateRepoPermission` checks each operation. `ExternalOperationLedger` tracks writes and reconciliation. `GithubCollectorStore` records polling leases and subscription cursors |
| `jarvis/workspace-hub/github-collector.mjs` | `GithubCollector` shares an upstream poll by account and repository. Each department and stream advances independently after durable acceptance under a current lease |
| `jarvis/workspace-hub/shared-task-store.mjs` | Owns the workspace database, Ticket directory identities, slot leases, waiters, checkpoints and recovery state |
| `jarvis/workspace-hub/material-grant-store.mjs` | `MaterialGrantStore` finalizes immutable versions, checks lineage, project or restricted grants, verifies signed constraints and reuse proofs, and resumes writable copies |
| `jarvis/workspace-hub/host-repo-broker.mjs` | Reads remote pull and release state for reconciliation after an uncertain operation |
| `jarvis/workspace-hub/workspace-reclaimer.mjs` | `WorkspaceReclaimer` verifies eligible legacy workspaces, moves them to recoverable storage and handles restoration and expiry |
| `jarvis/workspace-hub/bare-hub.mjs` | Synchronizes Git objects, pins revisions and checks worktree state |
| `jarvis/workspace-hub/warm-slot-pool.mjs` | `WarmSlotPool` queues requests, prepares a checkout under its lease, saves or restores unfinished work and cleans slots before reuse |
| `jarvis/process-runtime/manager.mjs` | Connects authenticated organization processes to the host's workspace allocator, repository broker and subscriptions. Rechecks organization and capability changes during preparation |
| `jarvis/process-runtime/host-repo-broker.mjs` | `HostRepoBroker` serves Git Smart HTTP on loopback, validates proposed ref updates and mediates permitted GitHub CLI operations with host credentials. `BrokerError` supplies the HTTP status for a refusal |
| `jarvis/process-runtime/slot-workspace-mount.mjs` | `resolveTicketWorkspace` checks the order and repository scope. `WorkspaceAllocator` mounts and releases leased checkouts. `handoffForTicket` checks the producer and recipients before sharing commit identities |
| `jarvis/process-runtime/native-host.mjs`, `worker-execution.mjs` | Bound Git discovery and managed skill roots, check file and shell access against the current Ticket and mounts, and bind tool launches to the host permit and material grants |
| `jarvis/process-runtime/operation-changes.mjs` | `OperationChanges` and `StopFences` coordinate revocation and worker stops. `LaunchLock` serializes changes with the final synchronous launch check |
| `jarvis/process-runtime/operation-permits.mjs` | `OperationPermits` checks the execution epoch, topology, capabilities and repository grant revisions, and validates reuse constraints before starting work |
| `jarvis/process-runtime/control.mjs`, `capability-applications.mjs` | `SystemControl` manages organization lifetimes and reports failed requests with `SystemControlError`. `CapabilityApplications` tracks pending capability changes and applies them after active work drains |
| `jarvis/process-runtime/health-inspector.mjs` | `HealthInspector` checks configuration and availability at save, startup and dispatch |
| `jarvis/process-runtime/team-provisioner.mjs`, `organization-copy.mjs` | `TeamProvisioner`, also exported as `TeamSetup`, coordinates the reviewed organization copy and project setup, recording progress and recovery information |
| `src/process-runtime/github-draft-local.ts` | Prepares a ticket's working checkout, records the commits its worker creates and exports the frozen candidate's objects |
| `src/process-runtime/github-draft-push.ts` | Prepares the repository objects for development and verifies the received commit history and source branch before pushing through the management connection |
| `src/process-runtime/github-draft-history.ts` | Records an in-flight delivery on the original group order and reconciles the management connection's observations with its conversation |
| `src/process-runtime/github-draft-file.ts` | Reads a changed file at the issued draft's fixed commit and verifies its Git blob through the original management connection |
| `src/process-runtime/parent-repository.ts`, `parent-repository-objects.ts` | Reads the selected version of the parent repository for an authorized ticket through bounded Git object access |
| `src/process-runtime/recover-planning-handoff.ts` | Rechecks the original planning delegation, files and wait before the owning Engine schedules another review |
| `src/process-runtime/department-waits.ts` | Original ticket waits, durable readiness notifications and authority checks before a department can take over |
| `src/process-runtime/artifact-contract.ts` | Validates file identity, producer, Assignment, digest and chunk bounds. Caps `codeCoordinates` at eight repositories and checks the 4,096-byte budget on the complete UTF-8 JSON envelope |
| `src/process-runtime/deterministic-admission.ts` | `DeterministicAdmission` verifies the original requirement reference and derives risk from the authenticated internal request |
| `src/process-runtime/delegation-submission.ts` | Verifies the original delegation, trigger, admission receipt and ticket for queries, stops and release checks |
| `src/process-runtime/delegation-ingress.ts` | Authenticates child commands, selects direct admission or isolated preparation, preserves indexed history and records command receipts |
| `src/process-runtime/delegation-preparation.ts` | Preparation request identities, deadline receipts, retry limits and original task material |
| `src/process-runtime/delegation-executor.ts` | Binds a parent Assignment to a child, checks dispatch constraints, forwards acceptance criteria and coordinates help, finalized files, proxy controls and result reconciliation |
| `src/process-runtime/delegation-history.ts` | Verifies scoped history references against the original immutable delegation and reconstructs the original text |
| `src/process-runtime/explicit-retries.ts` | Persists the user's retry request until the original assignment confirms cleanup and Core can start its replacement |
| `src/jarvis-gateway/contracts.ts` | Submit/query schemas, trusted user-turn identity, immutable commands and targets, feedback delivery contracts, reference matching and stable hashes |
| `src/jarvis-gateway/draft-grant.ts`, `draft-order.ts` | Resolves the user's delivery instruction and ties it to the original admitted order and later decisions |
| `src/jarvis-gateway/ledger.ts` | Gateway-owned SQLite command transport, stable work associations, feedback deduplication and recoverable notification batches; does not own Ticket lifecycle |
| `src/jarvis-gateway/source.ts` | Jarvis Source/Channel and the public constrained SourceContext backend; translates commands and ingests typed Outbox feedback |
| `src/jarvis-gateway/pump.ts` | Bounded durable command delivery and receipt reconciliation, with current actionable-state compensation for feedback |
| `src/jarvis-gateway/service.ts` | Trusted submission validation, fixed target/question references, bounded read-only queries, and notification reservation and recovery |
| `src/client/index.tsx` | The client plugin entry: the sidebar entry, the main panel and the page in DeepSeek Harness's Plugin Manager |
| `src/client/app.tsx` | The panel: header, search, glossary, tabs and the page of the current route |
| `src/client/provider.tsx` | What every page reads from its host: copy, calls, navigation, notices, the state poll, and `restart`, which reads the state quickly while dsh-superagent restarts |
| `src/client/api.ts` | Calls and polls of the management API, typed by `src/app/api.ts`, and the Decision filters of the Eval status |
| `src/client/route.ts` | The tabs, the settings groups, the typed routes that `parseRoute` reads, and the route memory with the settings group opened last |
| `src/client/overview.tsx` | The overview |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | One file per stage: its status, and its settings where it has some |
| `src/client/github-connection.tsx` | GitHub connection form, repository access mode, token erasure, attempt polling and cancellation, advanced CLI selection and separately saved receiving preferences |
| `src/client/parent-repository.tsx`, `parent-repository.css` | Organization project card with the selected source, commit, read permission and actions for changing repositories |
| `src/client/guards.ts` | Checks the shape of JSON objects received at browser API boundaries |
| `src/client/thread.tsx`, `ticket.tsx` | The record pages: a Thread with its timeline, and a Ticket with its authorization, Inputs and Assignments |
| `src/client/settings.tsx` | The Settings tab: the group navigation and the group on screen |
| `src/client/organization.tsx` | Embeds the original complete SettingsPage in the selected organization with scoped API, navigation and Session bridge |
| `src/client/configuration-migrations.tsx` | Exact legacy configuration archives, migration status and links to the original editors |
| `src/client/worker-capabilities.tsx` | Organization Worker tool and installed-skill authorization, real catalog and save conflicts |
| `src/client/settings-kit.tsx` | The building blocks of settings blocks: the settings the stage groups share, `useBlockDraft`, the fields, among them a Source kind's, and the history of saves |
| `src/client/prompts.tsx` | The Prompts settings: the page owns the view it read and its editor the draft, and the Edit, Full prompt and History tabs render from them; a built-in part's editor shows a changed default and keeps or drops the override |
| `src/client/prompt-config.ts` | The prompt configuration by section, by the team sections, skill names, built-in parts (`part/<key>`, with `withOverride`) and part headings the prompt views give, and the line diff of the full prompt, as pure functions |
| `src/client/deployment.tsx` | The Deployment settings, also shown in DeepSeek Harness's Plugin Manager |
| `src/client/draft.tsx` | Settings drafts: `draftReducer`, their states and their merge with a newer saved revision, `saveBarText`, the save bar's line, and the save bar |
| `src/client/controls.tsx` | Local copies of DeepSeek Harness's controls, which follow its markup, keyboard behaviour and design tokens, since the bundle does not import `@deepseek-ai/dsh-client-ui-primitives`; they read no context |
| `src/client/widgets.tsx` | The small components the pages share, which read the panel's context: sections, page heads, load states, times, links, confirmed actions, the setup check and Markdown |
| `src/client/rows.tsx` | The rows the pages share: a Ticket, a Thread and a Decision, a Thread's chip, and the folding of runs of automated messages |
| `src/client/markdown.ts` | The Markdown subset of reports and questions, and the bare addresses in messages, as blocks and inline parts |
| `src/client/text.ts` | Copy by key and the wording of domain values, reasons, senders and times |
| `src/client/marks.ts` | The marks of the states the views classify: a Ticket's or a Thread's stage, a Source's state and a Decision's outcome, each as a dot, an icon, a tone and a label |
| `src/client/locales.ts` | All copy in both languages, and the glossary of [001 Domain model](001-domain.md) |
| `src/client/client.css`, `css.d.ts` | The panel's stylesheet, loaded as text |
| `jarvis/projects-matters.mjs`, `store.mjs` | Define project assets, matter lifecycles, work links, autonomy grants and decisions. Jarvis's `Store` persists settings and conversation state |
| `jarvis/dsh/index.mjs`, `gateway.mjs`, `organization-gateway.mjs` | Expose the Jarvis plugin. `JarvisGateway` and `OrganizationGateway` link the conversation to submitted work and project the resulting events |
| `jarvis/dsh/work-matter-ledger.mjs`, `matter-control.mjs` | Maintain the links from work references to matters, restore decisions, find unanswered requests and recover pause and resume operations |
| `jarvis/dsh/org-management-tools.mjs`, `original-management.mjs` | Check management actions against current ownership and expose saved settings and prompts for dormant departments |
| `jarvis/dsh/model-discovery.mjs`, `read-capabilities.mjs` | Discover available models and provide scoped directory, report and immutable file preview reads |
| `jarvis/dsh/dependency-store.mjs` | Shares frozen dependency installations through verified release leases and prunes unused installations |
| `jarvis/dsh/self-update-stage.mjs`, `self-update-worker.mjs`, `self-update.mjs` | Assemble, validate and activate a managed release while keeping the previous release available for rollback |
| `jarvis/dsh/setup-local.mjs`, `launch-local.mjs`, `macos-control.mjs`, `server-log-filter.mjs` | Configure and start the local service, control shutdown on macOS and redact sensitive details from server output |
| `jarvis/operation-logs/index.mjs`, `sources.mjs` | `OperationLogs` collects observations through `Sources`, which reads bounded snapshots and reports gaps in coverage |
| `jarvis/operation-logs/correlation.mjs`, `store.mjs` | `Correlations` connects requests, reviews and deliveries. `LogStore` persists sanitized records and reconstructs timelines and usage totals |
| `jarvis/public/chat.js`, `layout.js`, `project-hub.js`, `projects-matters.js` | Present conversations, project assets, sibling matters and controls for pausing or resuming work |
| `jarvis/public/organization-copy.js` | Shows the team copy selection and provisioning progress |
| `jarvis/public/operation-logs.js`, `operation-logs.css` | Render the operation timeline, usage breakdown and event details |
| `scripts/migrate-v2-architecture.mjs` | Drains writers, checks backup restoration, separates project instructions from prompt defaults and preserves conversation turns during migration |
| `docs/governance/v2-redesign-ledger.json` | Assigns 50 audit findings, 18 failure scenarios and five product decisions to batches. Each entry names the required production evidence and tests, plus any forbidden patterns |
| `docs/governance/v2-test-baseline.json` | Freezes the source commit, per-file SHA-256, declaration counts and skip markers. Keeps the retirement batch, replacement paths, minimum case count and reason separate from that inventory |
| `scripts/verify-v2-redesign-gate.mjs` | Runs the v2 checks through the CLI or `verifyV2RedesignGate`. Step 0 checks the ledger and test baseline. Batches 1–4 also check production wiring, forbidden patterns, test coverage and deferrals cumulatively |

`src/sources/github.ts` and `src/sources/feishu.ts` are also the entries of the two Source plugins, built by `tsdown.config.ts` and exported in `package.json` as `./github-watch` and `./feishu-watch`. The bundle's `cordis.patch.yml` inserts the main and Source plugins, with Feishu disabled. The optional `./jarvis-gateway` and `./jarvis` entries, Jarvis preset and embedded Web panel are also packaged, but disabled until explicitly configured. Jarvis code lives in `jarvis/dsh/` and `jarvis/public/`; it uses the Gateway service rather than the Engine or Store directly. Its Session projection and Gateway transport database are separate from the authoritative superagent task state.

`jarvis/dsh/conversation-model.mjs` captures the saved daily-chat model settings once per root user request. The host-owned DSH bridge persists that non-secret snapshot and applies it to every model step of the request; Router, Worker, child-instance and delegated preparation roles retain their instance model. The host enforces the configured reply deadline, with a larger bounded IPC budget for root user calls only. Disabling streamed display still persists partial text; the HTTP projection hides it while running and retains it on settlement or recovery. This connection does not migrate the legacy conversation, tools, identity or task ownership to the independent root runtime.

## Tests

| Test | Covers |
| --- | --- |
| `jarvis/v2-redesign-gate.test.mjs` | Step 0 against the checkout and isolated failure cases for baseline changes, replacement accounting, missing callers, forbidden patterns and deferred requirements |
| `tests/v2-scoped-router.spec.ts`, `v2-risk-routing.spec.ts` | Work isolation, stale decisions, participant limits, independent plan review and risk derived from the original request |
| `tests/v2-deterministic-admission.spec.ts`, `v2-external-admission.spec.ts` | Preservation of the original internal request and revalidation of external intake after asynchronous lookups |
| `tests/v2-project-profile.spec.ts`, `v2-dynamic-prompts.spec.ts` | Immutable project manifests, current role and parent instructions and detection of changes during a turn |
| `tests/role-template-purity.spec.ts`, `v2-role-skills.spec.ts` | Separation of shared role instructions from project details, read-only review duties and independent QA |
| `tests/v2-material-grant.spec.ts`, `v2-resumable-copy.spec.ts` | Authorized reads after producer cancellation, provenance, registration proof, revocation and digest checks on interrupted copies |
| `tests/v2-supply-action.spec.ts`, `v2-must-reuse.spec.ts` | Parent permissions and retry limits, required source material and recorded fallback decisions for optional drafts |
| `tests/v2-acceptance-spec.spec.ts`, `v2-quality-review.spec.ts` | Frozen criteria and digests, evidence for the same candidate and the user decision after independent reviews |
| `tests/v2-join-barrier.spec.ts`, `v2-completion-policy.spec.ts` | Arrival order, review recovery, pending work, saved artifacts and evidence required for completion |
| `tests/v2-pull-registry.spec.ts` | Multiple roles following the same pull request across persistence and replay |
| `jarvis/v2-host-attested-constraints.test.mjs`, `v2-operation-permits.test.mjs` | Signed source and output checks, live grants and prevention of queued launches after changes to any of the four revisions |
| `jarvis/v2-artifact-preview.test.mjs` | Organization calendar dates and access to the original immutable version |
| `jarvis/v2-health-inspector.test.mjs`, `v2-idle-management.test.mjs` | Validation of actual role and model choices and management reads without waking a stopped department |
| `jarvis/v2-team-provision.test.mjs`, `v2-workspace-reclaim.test.mjs` | Copy and project setup recovery, verified isolation of old workspaces and restoration without overwriting newer files |
| `jarvis/v2-matter-control.test.mjs`, `v2-safe-pause.test.mjs` | Current ownership at commit, launch prevention during pause, outstanding external operations and recovery |
| `jarvis/v2-ghost-ticket.test.mjs`, `v2-l1-rebuild.test.mjs` | Discovery of unanswered requests and reconstruction of linked Worker decisions without duplicate events |
| `jarvis/v2-autonomy-grant.test.mjs`, `v2-sibling-matters.test.mjs` | Explicit user authorization, bounded continuation and independent milestones under one project |
| `jarvis/v2-projects-matters-ui.test.mjs` | Direct pause, confirmation, resume and reopen controls in the project view |
| `jarvis/v2-operation-logs.test.mjs`, `v2-operation-logs-replay.test.mjs` | Attribution of elapsed time during parallel work, missing observations and replay of shared requests without double counting |
| `jarvis/v2-migration.test.mjs`, `v2-dependency-store.test.mjs`, `v2-self-update.test.mjs` | Prompt migration, shared installs and lease retention for active and rollback releases |
| `jarvis/v2-server-log.test.mjs` | Classification of routine server output, failures and redaction of sensitive details |
| `jarvis/dsh/gateway.test.mjs`, `organization-gateway.test.mjs`, `jarvis/autonomous-delegation-closure.test.mjs` | Conversation and organization delivery, deduplication and recovery of delegated work |
| `jarvis/workspace-hub/repo-registry.test.mjs` | Project aliases, metadata isolation, inherited permissions, uncertain writes, competing collectors and independent subscription recovery |
| `jarvis/workspace-hub/slot-mount-and-isolation.test.mjs` | Git and skill boundaries, queue order, cancellation, preparation, cleanup, checkpoint recovery and a Worker starting in its Ticket directory |
| `jarvis/process-runtime/host-repo-broker.test.mjs` | Git traffic over loopback, credential isolation, ref and role restrictions, live permit checks and recovery of interrupted writes |
| `jarvis/process-runtime/code-coordinates.test.mjs` | Exact multi-repository handoffs, lease-scoped remotes, revocation and rejection of repository payloads while preserving ordinary deliverables |
| `tests/core-engine.spec.ts` | Domain rules on in-memory repositories: receiving, Eval, fan-out, resume and stop, interrupted Assignments, the pause, Policy changes, reports and outcomes, attaching, replies, failed deliveries and dismissed problems |
| `tests/gateway-routing.spec.ts` | Constrained command identity, exclusive Threads, fixed targets, current-question answers, replay, authorization, atomic consumption and rollback |
| `tests/gateway-store.spec.ts` | Command identity indexing, schema 12 upgrade/rollback, receipt feedback context and the constrained public Source path |
| `tests/gateway.spec.ts` | Gateway durable transport, original user messages, target/reference validation, JSON queries, feedback deduplication/batching, terminal receipts and conversation generations |
| `tests/gateway-persistence.spec.ts` | Real SQLite transactions and abrupt subprocess exits across command registration, intake, routing and Outbox/Gateway delivery |
| `tests/gateway-pump-idle.spec.ts` | Conditional `work_cursor` persistence, version-gated idle ticket reconciliation, incremental verification updates and reopened question delivery |
| `tests/process-runtime-core.spec.ts` | Independent runtime assembly with real SQLite/Core/Gateway: scoped calls, duplicate user requests, identity ownership, worker capacity, result retention and interrupted work without replay |
| `tests/process-capability-drain.spec.ts` | Original Runtime admission holds, durable queued inputs, continuation, exact stop scope, restart recovery and delegated stopping |
| `tests/process-original-runtime.spec.ts` | Complete original Runtime through native ports, local work, original prompts and management, recovery and adopted historical identity |
| `tests/process-original-config.spec.ts` | Exact legacy defaults/custom text, original versions, conflict archives, idempotence and transactional migration failure |
| `tests/copy-seed.spec.ts` | Atomic organization copy seeding, prompt/settings validation, rollback and durable applied/failed seed receipts |
| `tests/delegated-design-router.spec.ts` | Checks ownership, assignment lineage, independent decisions and approval integrity |
| `tests/delegated-stage-pipeline.spec.ts` | Exercises three departments in sequence and parallel verification across three delivery milestones |
| `tests/delegated-work.spec.ts` | Rejects forged document handoffs and empty pull request handoffs |
| `tests/native-activity.spec.ts` | Checks that live progress belongs to the active router and that listeners stop with the request |
| `tests/recover-planning-handoff.spec.ts` | Checks restart recovery, repeated requests and rejection when the original evidence changes |
| `tests/delegation-suspension.spec.ts` | Suspension, receipt recovery, cancellation identity and bounded preparation retries |
| `tests/parallel-delegation-state.spec.ts` | Sibling questions, answer routing across restarts and refused child admissions |
| `tests/parallel-lineage.spec.ts` | Current and historical authority paths for parallel branches |
| `tests/worker-reports-transaction.spec.ts` | Atomic draft publication and committed Worker decisions across three owners |
| `tests/autonomous-execution-closure.spec.ts` | Idempotent worker reports, unsettled vs rejected delegation handling, terminal selectedWorkRef continuation, feedback coalescing, blocked draft artifacts and parallel multi-department continuation |
| `tests/process-engine-settings.spec.ts` | Original saved prompts in native role policies, legacy archives, task files and completed local work continuation after restart |
| `tests/process-delegation-artifacts.spec.ts` | Fixed child provenance and verified local artifacts across the original parent/child execution chain |
| `tests/research-source.spec.ts` | Checks authorized source delivery, interrupted preparation and publication of the exact candidate, including refusal of links and substituted files |
| `tests/research-draft-worker.spec.ts` | Checks that draft searches return a proposal to the original Worker and handle concurrent callers, cancellation, retries and lost authority |
| `tests/research-verification.spec.ts` | Exercises comparison search and verification against the original tests, including failed cases, ambiguous repairs, changed inputs, authorization and cancellation |
| `tests/research-receipt.spec.ts` | Checks parent acceptance against the child's candidate and execution receipt, including the grant and matching rejection required for automatic repair |
| `tests/research-repair-crash.spec.ts` | Exercises file recovery and cleanup after interrupted repairs, including repeated crashes, concurrent edits and lost or replaced links |
| `tests/research-restart.spec.ts` | Checks that restart resumes the original ready report, detects candidate replacement and preserves evidence when an interrupted ticket cannot recover |
| `tests/original-task-files.spec.ts` | Historical Core directory authority and deliverable bindings without moving files or trusting an index as authorization |
| `tests/process-legacy-continuation.spec.ts` | Reopens a pre-versioning local result in its original task directory while requiring verified versions for transfer |
| `tests/task-files-recovery.spec.ts` | Covers snapshot publication under disk errors, interruption and concurrent writers, plus bounded reads and invalidation during transfer |
| `tests/delegation-stop-fence.spec.ts` | Confirms stops after a rejected or unknown first submit and prevents a delayed submit from starting the cancelled work |
| `tests/delegation-user-input.spec.ts` | Checks that admitted user decisions survive delegation, with paged access to the original message |
| `tests/delegation-preparation.spec.ts` | Checks that saved summaries admit a child once, empty attempts retry within bounds, and cancelled or unauthorized work stops |
| `tests/original-management.spec.ts` | Full original management dispatcher through an organization owner, real settings/prompts and management-only lifecycle |
| `tests/local-organization-setup.spec.ts` | Original Setup and deployment for local work without mandatory GitHub, preserving configured source checks |
| `tests/startup-stages.spec.ts`, `tests/deployment-concurrency.spec.ts` | Startup phase reporting and concurrent GitHub account and repository validation |
| `tests/native-model-picker.spec.tsx` | Native model selection in the settings interface |
| `tests/process-capability-chat.spec.ts`, `tests/process-capability-configure.spec.ts` | Daily replies and live Worker capability changes while delegated work is running |
| `tests/machine-settings.spec.ts` | Actual machine defaults, validation, revision conflicts and next-use application |
| `tests/executor-native.spec.ts` | Native executor cancellation ownership across independent organizations |
| `jarvis/process-runtime/native-plugin-scope.test.mjs` | Installed Cordis consumer scope declares actual native subprocess, permission and workspace dependencies |
| `tests/panel-organization.spec.tsx` | Original settings under scoped organization APIs, complete fields, Worker authorization, draft protection and history layout |
| `tests/process-conversation.spec.ts` | Bound user reply progress, precise cancellation, persisted partial recovery and paginated Gateway feedback without changing the existing chat binding |
| `tests/core-delegation.spec.ts` | Verified machine admission, immutable parent authority, fixed targets, actionable inputs, question CAS, revocation and nonhuman stop |
| `tests/process-delegation.spec.ts` | Parent and child runtime flow, isolated child brain, tool intersection, fixed bindings, followups, questions, stops, local capacity and restart without replay |
| `tests/on-demand-operations.spec.ts` | First-turn admission and scoped authorization immediately before each operation. |
| `tests/operation-scope.spec.ts` | Checks that a delegated Worker can reuse only the tool scope authorized by the original active assignment. |
| `tests/model-verification.spec.ts` | Verify the Worker selection, original scope, capability limits and failure handling for project model tests. |
| `tests/task-materials.spec.ts` | Exact material versions, attested facts, freshness, target isolation and duplicate contract rejection |
| `tests/task-files.spec.ts` | Git bundle signatures, legitimate resource bundles, repository and dependency paths, the multi-repository byte budget, tar checksums, PAX sizes and ZIP64 entries |
| `tests/delegation-history.spec.ts` | Exercises exact reconstruction, paging, escaped text, mismatched or missing indexes and scope boundaries |
| `tests/process-delegation-races.spec.ts` | Late input and rejected-control completion fences, stop during missing-query, transport failure visibility and recovery |
| `tests/process-result-review.spec.ts` | Original native main Session judges a partial repair, continues local or child validation, checks the actual file revision, retains evidence and accepts before the original Channel receives a result |
| `tests/process-multilevel-delegation.spec.ts` | Two-hop admission with ancestor authority, leaf execution, management review and restart without duplicate delivery |
| `tests/process-github-draft.spec.ts` | Draft delivery through three organizations with a connection at the management department and a verified receipt on the original group order |
| `tests/delegated-draft-worker.spec.ts` | Worker assignment binding, remote version inspection, retries and receipt propagation through review |
| `tests/github-draft-grant.spec.ts` | Original user instructions, supplementary decisions, revocation and durable delivery scope |
| `tests/github-draft-owner.spec.ts` | Connection owner identity, remote branch observations, draft creation and recovery after an uncertain write |
| `tests/github-draft-local.spec.ts`, `github-draft-push.spec.ts` | Commit ownership, dirty checkout preservation, exact Git object transfer, conditional source pushes and recovery |
| `tests/github-draft-history.spec.ts`, `github-draft-history-tracker.spec.ts` | Read-only observations after a lost response, durable group registration, original conversation updates and retry scheduling |
| `tests/github-draft-file.spec.ts` | Reads changed files through the original draft connection, including text, binary objects, size bounds and connection identity |
| `tests/process-local-draft-recovery.spec.ts` | Three-department recovery after a source branch is pushed and the draft has yet to be opened |
| `tests/parent-repository-worker.spec.ts` | Selecting a fixed parent repository version in the panel and using it through the ticket's read tools |
| `tests/execution-summary.spec.ts` | Checks committed settings, active and checkpointed Stores, ownership, and safe fallback when no reliable snapshot is available. |
| `tests/department-notice-scan.spec.ts` | Indexed delegation lookup and notification scans across idle rounds, writes, rollback, restart, and delivery retries. |
| `tests/process-department-waits.spec.ts` | Waiting before execution or after partial delivery, matching a newly ready direct department and resuming the same ticket |
| `tests/matter-batch.spec.ts` | Independent review of 2–8 matters sharing one order, partial evidence, retries, restored state and rejected submissions |
| `tests/business-verification.spec.ts` | Work-bound job records, failed checks and original gateway delivery. |
| `tests/worker-business-review.spec.ts` | Verify the business producer, final cleanup and report identity after a three-level delegation restarts. |
| `tests/worker-local-review.spec.ts` | Refuse stale proof on local failure, blockage and abandonment and allow a verified continuation. |
| `tests/worker-first-flow.spec.ts` | Parallel Worker launch, selective fetch, directed help, receipt replay and original result review |
| `tests/worker-help.spec.ts` | Incoming answer delivery, duplicate protection and recovery in original Worker sessions |
| `tests/parent-help.spec.ts` | Router receipt tracking, parallel coordination and supplemental assignments |
| `tests/on-demand-materials.spec.ts` | Version-bound isolated material transfers, restart and denial of revoked or corrupted content |
| `tests/process-handoff.spec.ts` | Verified producer cleanup, retries and handoff of immutable files to a different authorized Worker |
| `tests/process-topology.spec.ts` | Idle and busy organization moves, frozen admission and restart with the committed parent |
| `tests/result-review-recovery.spec.ts` | Real SQLite/Effects resume one pending review and one immutable continuation; followed-thread close cannot bypass parent acceptance |
| `tests/handoff-recovery.spec.ts` | Reopens the original handoff after a crash or lost reply and cancels only its bound execution |
| `tests/handoff-session-recovery.spec.ts` | Restores the original review Session and resumes the handoff, including work waiting for a department |
| `tests/explicit-retry-safety.spec.ts` | Verifies that a retry survives restart and late replies without running two producers or stopping the new Worker |
| `tests/followup-after-admission.spec.ts` | Checks that a human follow-up can resume a failed child admission on the same ticket, preserve the full request, and respect cancellation and changed permissions |
| `tests/process-live-routing.spec.ts` | Live child discovery, readiness at selection and admission, and continuity of existing assignments |
| `tests/stage.spec.ts` | The Ticket stages, row by row |
| `tests/policy.spec.ts` | Source scope, the gate, the admission table, Mandate revalidation, the Policy version, settings migrations and assessment outcomes |
| `tests/registry.spec.ts` | `SourceRegistry`: instances, validation, Policy parts, Channels and Thread context |
| `tests/sources.spec.ts` | The Feishu and GitHub Sources on a `SourceContext`: translation, polls and read positions, the pull request rules, health |
| `tests/commands.spec.ts` | CLI calls as the deployment's accounts, the Channels' answers, and repository-scoped GitHub calls |
| `tests/github-connection.spec.ts` | Read-only and write connection requests, account replacement, optimistic saves, cancellation, persisted attempts, restart recovery and CLI discovery |
| `tests/github-portable.spec.ts` | Trust checks and profile isolation for automatically discovered GitHub CLI executables |
| `tests/github-credentials.spec.ts` | Windows DPAPI and wrapper isolation through Commands, worker shims and Git credential helpers; argument/stdin/exit propagation and process-tree cancellation |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | Feishu and GitHub reads |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | The Thread window of assessments, and Feishu image reads |
| `tests/assessment.spec.ts` | What the MasterAssessor keeps per Eval, and when it lets go |
| `tests/background.spec.ts` | Waiting for a worker's shell jobs and subagents: an end that woke it, and a host that stops |
| `tests/bundle-patch.spec.ts` | The bundle's patch, read as DeepSeek Harness reads it, and the agent preset of Executor Sessions it defines |
| `tests/effects.spec.ts` | The effect queue: coalescing, limits, retries with backoff, health and shutdown |
| `tests/passes.spec.ts` | Passes: one at a time, the ones asked for during a pass run as one after it, and the runtime health a failed pass reports |
| `tests/outbox.spec.ts` | The Outbox on a running Runtime: messages wait while processing is paused or their Source is not installed |
| `tests/cache.spec.ts` | `TextCache` |
| `tests/queue.spec.ts` | The Runtime's work through the effect queue, and what earlier versions stored |
| `tests/followups.spec.ts` | A person's follow-up on a Ticket's Thread: its notice to the main Session, the tools that act on it, what a burst costs; a worker's hand-back and context follow, and the main Session's note |
| `tests/health.spec.ts` | One health entry per part, each cleared by its own next success |
| `tests/delivery.spec.ts` | `AgentDelivery` |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | Model budget retries, and the models of the two roles |
| `tests/router-turn.spec.ts` | Router error attribution, pending model switches, restoration and transaction replay |
| `tests/runtime.spec.ts` | The whole application on a simulated DeepSeek Harness host, through tools and HTTP |
| `tests/tools.spec.ts` | The Sessions' tools: what `orchestrator_read` reads for each role, and the shapes and checks of the other main Session tools |
| `tests/runtime-concurrency.spec.ts` | Work that overlaps: Triggers during a pass, Tickets that change during deliveries and launches |
| `tests/http.spec.ts` | The same-origin and loopback checks, the status of each kind of failure, the body limit, path parameters and queries |
| `tests/settings.spec.ts` | Settings saves that race a model or account check, a Policy sync that a save outran, and the refusals of the pause, a sync and a block |
| `tests/views.spec.ts` | What the management views derive from the Store, such as the Thread a dropped message belongs to |
| `tests/timeline.spec.ts` | A Thread's pages and a Trigger's neighbours by time and then id, with every received Trigger's time in one form |
| `tests/migration.spec.ts` | The schema 11 migration: every stored record in its current shape, and the refusal of older schemas |
| `tests/store.spec.ts` | Repositories and their working sets, in SQLite as in memory, the kv area, with every key of `KV` spelled only in `src/kv.ts` and the migration, settings history and queries |
| `tests/prompts.spec.ts` | Prompt validation, assembly and versions |
| `tests/cards.spec.ts` | The rules the built-in text must state, file by file |
| `tests/model-surface.spec.ts` | Everything models read: tools, prompts, skills and inputs, checked against the tool schemas, the execution environment and the glossary, within a size budget per role |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | The plugin configuration and setup, the agent's process environment, the plugin entry |
| `tests/windows-deployment.spec.ts` | Host path validation, Windows CLI discovery, cleaned child environments and unchanged account/push checks |
| `tests/windows-environment.spec.ts` | Real Windows PowerShell/native argv, worker shims, Git credential input, command blocking, environment restoration and prepare success/failure |
| `tests/service-script.spec.ts` | `scripts/dsh-superagent` against fake `ps`, `tmux` and `dsh` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | The client plugin's registration and polling, Session navigation and route memory, the local controls, and the panel's imports, which have no cycle |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | Each page of the panel, against a fake management API answered by route |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | The settings groups, drafts and history, the prompts, the Deployment page, and the panel's search, glossary and route memory |
| `tests/panel-github-connection.spec.tsx` | GitHub URL/Token and existing-CLI forms, credential erasure, polling, cancellation, saved-connection status and independent receiving drafts |
| `tests/panel-department-github-account.spec.tsx` | Optional organization GitHub account, guarded edits, verification and independent receiving settings |
| `tests/panel-parent-repository.spec.tsx` | Organization project sources, selection conflicts, unavailable parents, read permissions and navigation |
| `tests/parent-repository-worker.spec.ts` | Per-task project bindings and authorized reads from the fixed Git version |
| `tests/wave1-efficiency.spec.ts` | Single-file material fast-path, indexed delegation lookup, expanded repository tools and deterministic delegation preparation |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | Draft states, merges and the save bar's line; the prompt configuration by section and the line diff; the Markdown subset and its links; the mark of every state the views classify |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | The copy in both languages, the stylesheet |
| `tests/class-docs.spec.ts` | Every class in `src` has a JSDoc block before it |
| `tests/docs.spec.ts` | Numbered documents link only to earlier ones, every local link resolves, no document has merge conflict markers, and this document's tables list every module and every test |

`tests/fixtures/` holds what several tests share: `host.ts`, a simulated DeepSeek Harness host; `panel-server.ts` and `panel.tsx`, the fake management API and the panel around a page; `deployment.ts`, a resolved deployment; `git.ts`, the environment of every git the tests start, which names no repository; `command.ts`, platform command decoding for host fixtures; `gateway-persistence.ts`, the abrupt-exit SQLite child fixture; and `async.ts`.

Run `pnpm run test:v2-gate` for Step 0. The frozen inventory covers `tests/**/*.spec.ts`, `tests/**/*.spec.tsx` and the `.test.mjs`, `.e2e.mjs` and `.native.mjs` suites under `jarvis/` and `scripts/`. It counts declaration sites, so a parameterized test contributes one site regardless of how many cases it runs. A replacement contributes only its net new cases, and its batch must have been reached. Run `node scripts/verify-v2-redesign-gate.mjs --batch 1` to include the first batch or `--batch all` to check all four batches. These static checks leave runtime behavior and recovery to the corresponding test suites.

## Persistence

The Store owns writes to the superagent domain database at `<stateDir>/orchestrator.sqlite`. The host can open a read-only connection to verify a Ticket or a saved Source subscription. Optional Jarvis and Gateway modules own separate databases for conversation views and message transport.

The workspace hub uses its own `hub.sqlite`. It records credential metadata, project repositories, organization policies, external write attempts, collector leases, subscription cursors and workspace leases. The host binds these records to verified orders and Assignments. The Engine retains authority over Ticket state.

### Domain tables in `orchestrator.sqlite`

| Table | Holds | Written by |
| --- | --- | --- |
| `trigger` | Each Trigger, its time `at` in the one form `Date#toISOString` gives, set when the Engine receives it, so times compare as text | Engine |
| `disposition` | Where each Trigger went: `filtered` with the Source's reason code, its Eval and Decision, the Tickets it reached, by fan-out or attachment, whether it was requeued, the Tickets that handed it back with their reasons, and those whose Executor acknowledged or answered it | Engine |
| `trigger_thread` | Which Threads each Trigger is on, with its time and whether a person wrote it, so a Thread's Triggers are read without scanning every Trigger, in order of time and then id: a page of a Thread's timeline continues from a `<at>|<id>` cursor, and Triggers that share a time are not skipped | Store, with each Trigger |
| `thread` | Threads: Subscriptions, the Tickets that follow it for context, queued Triggers, the Eval in progress, the count of its expiries and `meta`; the generated columns `active`, set while Triggers are queued or an Eval runs, and `subscribed`, its Source while a Ticket subscribes to it | Engine; Sources write `meta` |
| `ticket` | Tickets with their Mandate, origin, execution, Assignments, Channels, Inputs and the Threads they follow; the generated columns `open`, set while it has not ended, and `active`, set while Inputs are undelivered or the latest Assignment is pending or running | Engine |
| `decision` | Decisions, by Thread | Engine |
| `effect` | The effect queue: per kind and key, the payload, its order, failed attempts with the last error, and when it is due | Effects; the schema 11 migration queues what earlier versions kept for the main Session |
| `outbox` | The receipt of each message for a Channel, by id, with the Ticket it is for and its `status`, `pending`, `sent` or `dropped`, kept so an id is never queued twice; for a dropped message, when and why, as the generated column `dropped`, its time, and a reason code. A message that waits has a `reply` effect, which holds its attempts | The Outbox |
| `kv` | Every other record, by key | The part that names it |

A generated column is computed from its row's JSON and is empty outside its set, and each has an index over its set, so a pass reads only active work. A database that predates a column gets it when the Store opens it.

`KV` (`src/kv.ts`) defines each key-value record's owner, key and type. All readers and writers use these entries; only migration code names older keys.

| Records | Keys or contents |
| --- | --- |
| Schema | Current schema version |
| Settings versions | `settings-revision`, `settings-version:<n>`, `settings-block-revision:<block>`; snapshots include origin, Policy version and affected Tickets |
| Prompt versions | `prompt-revision`, `prompt-version:<n>` |
| Main Session | `master-id` |
| Session prompt history | `session-prompts:<session id>` |
| Source state | Read positions such as `github-cursor:<number>`, PR CI fingerprints and seen Feishu-topic messages; keys begin with the kind or `thread-` plus a Thread key |
| Display names | `source-labels:<source id>` |

Dismissal is stored on its Decision. Input text is rendered from the Ticket when read, so neither needs a separate key-value record.

Read caches use bounded in-memory `TextCache` instances and are lost on restart. A Session paging through an original Source record or prompt preview must reread offset 0 after a restart. Feishu links resolved after intake are cached the same way; link-based search finds them only after that link has been read during the current process lifetime.

Nothing deletes old records yet, so these grow without bound: the `trigger`, `disposition` and `decision` rows; ended Tickets and their Threads; the outbox's receipts; and in `kv`, every saved settings revision and prompt version, the prompt revisions each Session worked under, and the Sources' records per Thread and per Issue or pull request.

`SCHEMA_VERSION` only increases and is currently 12. A database of a newer version refuses to start; `src/app/migration.ts` converts pre-release schema 10 records once, and the Store additively upgrades schema 11 with the constrained command identity index. Older binaries must not process the schema 12 constraints. Databases older than schema 10 are refused.

## Model-facing interfaces

### Main Session tools

The main Session has 15 application tools:

| Purpose | Tools |
| --- | --- |
| Read and route | `orchestrator_read`, `orchestrator_route` |
| Manage Tickets | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| Review executor evidence | `orchestrator_result_review` |
| Re-evaluate | `orchestrator_trigger_requeue` |
| Assess proactive work | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| Communicate and unsubscribe | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| Configure | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` accepts 1–20 decisions in order. Each accept, attach, stop or ignore runs as a separate Engine command. It also permits ignoring an inferred candidate directly from its card. `orchestrator_ticket_note` sends a fact as context, not authority.

An organization holds a completed child result for its original main Session, using the configured Router model, full versioned prompts, skills and native tool limits. `Sessions.relay` persists the review and wakes that Session through the original `Effects` queue. The review links the original Trigger, scope, full inputs, previous assignments, actual producer and verified artifact references. The program validates provenance and authority; the model judges whether the evidence meets the original goal and belongs to the delivered version.

`orchestrator_result_review` binds `ticket_id`, `assignment_id` and `review_id` to the saved result. `accept` records the judgement and uses the normal ready/followed-thread rule; `continue` records the remaining instructions and starts a new Assignment on the same Ticket and Mandate. A continuation's `executionTarget` explicitly selects `local` or an authorized current child; older assignments retain their trigger route. Original instructions, earlier evidence and decisions remain readable. Local continuation results, dropped work, blockers and failures also return for review; ordinary local tasks retain their existing ready semantics. Input changes, newer evidence, stops, policy revocation, narrowed capabilities and frozen maintenance refuse stale decisions. Duplicate decisions replay without creating another assignment, and a followed-thread close cannot bypass a pending review.

Settings saves select `policy`, `eval`, `executor`, `pause`, or `source`; the last also names its Source id. A prompt save with `preview: true` composes text without saving.

The main Session also has DeepSeek Harness's `skill`, `bash`, `read`, `read_image`, `job_output`, `job_list` and `job_kill`. Avoiding code reads is a prompt rule, not a tool restriction.

### Presets and wait limits

New main Sessions use `dsh-superagent-router` (`ROUTER_PRESET`). Shell commands and job waits return after 5 seconds. If the Web UI selects another preset before the first turn, `Sessions` restores this preset, or `WORKER_PRESET` for a worker.

The `noWait` guard in `src/app/sessions.ts` refuses main-Session shell commands that invoke `sleep` at a command position, shell `timeoutMs` above 30 seconds, and `job_output` waits above 5 seconds. Reports and job results arrive automatically, so waiting only delays incoming candidates.

Existing main Sessions on `standard` also need explicit timeouts for foreground commands and job waits; otherwise that preset's defaults hold the step for 60 and 30 seconds respectively. The host determines the current preset through `presetForSession`, falls back to the Session projection or header, and assumes `standard` if it cannot read the value.

### Executor tools

Each Executor has six application tools:

| Tool | Purpose |
| --- | --- |
| `orchestrator_read` | Read resources available to its own Ticket |
| `orchestrator_ack` | Acknowledge a request |
| `orchestrator_report` | Report progress or an outcome, binding a pull request under the pull-request rules |
| `orchestrator_thread_unrelated` | Drop an unrelated attached Thread, hand back its owned follow-ups and tell the main Session why |
| `orchestrator_thread_follow` | Subscribe to a related Thread for context and tell the main Session |
| `orchestrator_trigger_handback` | Hand back a message once, with a reason carried by its candidate |

A hand-back returns `queued: false` if another Ticket still owns the message, or this Ticket never owned it. For example, a bot message went to Eval independently.

The worker preset is defined in `cordis.patch.yml` and selected through `WORKER_PRESET`. `WORK_TOOLS` in `src/app/sessions.ts` retains available file, search, shell, job, web, skill, todo and subagent tools. Workers do not receive tools for asking or presenting to a person, changing the profile, scheduling work outside worker slots, starting or messaging other Sessions, or editing external documents. Tool calls are refused after the Ticket ends.

### Result shapes and assessment context

Routing results use `{decision?, reason, ticket?}`. `orchestrator_route` returns `{results}`, preserving item order and adding each item's `trigger_id` and `kind`. Invalid or refused items return `refused` and a reason without stopping the batch.

Settings and prompt saves return the saved configuration. Policy sync returns the Source, allowed-list size, and `added` and `removed` names.

`orchestrator_eval` returns context rather than instructions. Assessment instructions live in `runtime/admission` (`prompts/admission.md`), and rules in `runtime/policy`. Its context includes:

- The Trigger text, up to 4,000 characters, with image ids and other Triggers in the batch.
- Up to eight `related_tickets`, open ones first, and `tickets_total`.
- The Eval's `policy_version`.
- A Thread window: the first five messages and five on either side of the Trigger. Messages use `{id, from, at, text}`, normally limited to 400 characters, or 1,200 for the two on either side. Truncated messages include `chars`; image references use `images`.
- Other loaded messages as `{id, from, preview}` stubs of 50 characters. `orchestrator_eval_read` expands them by id.

Ticket cards use the closed `TICKET_STATES` set from `src/app/cards.ts`: an open stage such as `person/review` or `working/queued`, or an ended outcome. Acknowledgements are limited to 100 words whether submitted through accept, assessment or `orchestrator_ack`.

### Read resources

`RESOURCES` in `src/app/resources.ts` defines the resources and generates the tool's `resource` description.

| Resources | Content |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | Paged lists as `{items, next_offset}`; activity lists put newest first |
| `decision/<id>` | One Decision |
| `thread/<key>` | Label, Tickets, recent Decisions and a page of Triggers |
| `trigger/<id>` | Message text, replied-to Trigger and neighboring messages, excluding CI runs |
| `ticket/<id>` | Related ids, source-batch Triggers, Threads, and first pages of Assignments and Inputs |
| Ticket subresources | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/review/<review id>`, `/continuation/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | Revisions and summaries, or a complete block ready to save |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | Prompt configurations and composed text |
| `models`, `models/<provider>` | Available models |
| `feishu/<trigger id>/…`, `github/…` | Original Source records, described in the Source skills |

Ticket Threads are marked `context` for context-only follows and `bound` for Source bindings. Assignment pages are newest first and include report previews. Continue lists with `next_offset`. `/input/<id>` accepts an Input's name or id. `settings` includes small blocks in full and summarizes Policy and Source blocks.

Source resources include message neighborhoods, `github/pulls/<n>/thread/<comment id>` and `github/commits/<sha>/checks`.

An original's messages read in one compact shape, `{id, from, at, text, reply_to?, path?, line?, url?}`, not as GitHub or Feishu records them.

An Executor Session reads only its own Ticket, its Threads, the Triggers that reached it or that its request held, the prompt versions it worked under and the originals, and its pages leave out the ids of what it cannot read, Decisions and other Tickets.

Every id a page shows reads through one of these, so a Session walks from one object to the next; hashes nothing reads by, such as an Eval's id or a Policy version, stay off the pages.

A text page has 4,000 UTF-16 code units by default and 8,000 at most, a list 20 items by default and 50 at most.

The names `event/`, `task/` and `observation/` of earlier versions still resolve.

### Messages delivered to Sessions

These messages are steered into the main Session's turn:

| Message | Content |
| --- | --- |
| Candidate | Batch Trigger cards, Thread, `related_tickets`, `tickets_total`, `delivered_to`, referenced Tickets from Issue/PR links, `handed_back` reasons and the next action |
| `follow_up` | One message as its Executor sees it, `replies_to`, receiving Tickets, and the reminder that Executors decide it while the main Session may only stop work |
| `worker_report` | Ticket card, originating Trigger, state and summary up to 600 characters; `chars` and a read pointer when truncated |
| `worker_attention` | Ticket card carrying the question |

Other notices are injected without waking the main Session: `ticket_ended`, `settings_saved`, prompt saves, Trigger requeues, dropped Subscriptions and context follows. A settings notice names the block, changed paths and `read: settings/<block>`. The main Session receives no redundant notice for a save, requeue, unsubscribe or attach it performed itself.

Workers receive assignments and Inputs inline. The first message includes the title, up to 1,500 characters of assignment text and the source Trigger card. Inputs carry a Trigger card with up to 600 characters and `replies_to`, or plain Input text. Read pointers appear only for truncated content.

### Panel-only actions

There is no tool for dismissing an unavailable Decision, rerunning setup, refreshing Source display names, or sending an Executor-owned human follow-up to Eval. The last action is deliberately refused by `orchestrator_trigger_requeue`. Other panel actions have equivalent tools.

Most built-in instructions live in `prompts/*.md`, with one sentence per line joined by `promptFile`. Source skills live in `skills/dsh-superagent-*/SKILL.md`. Tool descriptions and fixed notices such as restart recovery notes remain in code. Assessment instructions live only in `prompts/admission.md`.

`tests/model-surface.spec.ts` checks these surfaces for drift. [004 Prompts](004-prompts.md) explains the team's editable parts.

## Configuration reload

Every plugin configuration key except `stateDir` is volatile. The panel's Deployment settings and DeepSeek Harness's Plugin Manager edit them through DeepSeek Harness's configuration form; the host writes `cordis.patch.yml` and updates the values in place, and dsh-superagent reads each limit when it uses it, so a change applies without a restart.

A settings save that changes a Source field setup reads, such as an account's CLI, and any save while setup waits, restarts dsh-superagent. DeepSeek Harness's settings service does not serve the entry during that restart, so after its own restart dsh-superagent asks it to read the entry again, and an open form becomes editable again.

## Reviewing a change against real data

Point `DSH_HOME` at a temporary directory and create a new profile there. Copy the database from a backup, disable every Source, pause processing and remove the main Session id. Give the GitHub and Feishu CLIs read-only stand-ins.

## Open questions

- Trust: which Trigger fields are trusted, such as the Source's actor and Thread membership, and which are not, such as the body and quotes.
- Deployment isolation: the agent's profile on its own pinned DeepSeek Harness installation, so upgrading DeepSeek Harness elsewhere does not break it.
