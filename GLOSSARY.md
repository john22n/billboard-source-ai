# Billboard Source AI domain

Billboard Source AI connects sales-call intake, Nutshell opportunities, representative notifications, and retained sales evidence. Detailed sales and call-routing vocabulary lives in [CONTEXT.md](CONTEXT.md); the terms below distinguish the records and observations that cross those boundaries.

## Language

### Lead identity and ownership

**Call-intake Lead**:
A sales opportunity being captured from a caller in Billboard Source AI, including information still awaiting representative review. It is the Lead defined in the sales-call context, not proof that a Nutshell Lead has been created.
_Avoid_: CRM record, Nutshell Lead

**Platform-created Lead**:
A Nutshell Lead whose creation by Billboard Source AI has been recorded locally. An imported opportunity or a matching intake source alone does not establish platform creation.
_Avoid_: Imported lead, web lead, tracked lead

**Nutshell Web Lead**:
A Nutshell sales opportunity originating through Contact Us Page (`35-sources`) or Free Estimtes Form (`115-sources`). For this notification feature, other intake sources are excluded; it is distinct from the call-intake Lead captured in Billboard Source AI.
_Avoid_: Lead (without context)

**Tracked Lead**:
A Platform-created Lead or verified Nutshell Web Lead with a retained observation of its Nutshell stage and sales status. Eligibility for tracking does not imply that an observation has succeeded.
_Avoid_: Every CRM lead, submitted lead

**CRM Assignee**:
The Nutshell user or team assigned to a Nutshell Lead. The assignee is not necessarily the Sales Rep who created the opportunity or the representative receiving a notification.
_Avoid_: Creator, notification recipient

**Notification Recipient**:
The Billboard Source AI Sales Rep to whom a Lead Notification is addressed. An identified CRM Assignee may not yet have a matching local representative.
_Avoid_: CRM Assignee, lead creator

### Outcomes and observations

**Pipeline Stage**:
A Nutshell Lead's position within a particular sales pipeline. Stage and sales status are independent dimensions of the opportunity.
_Avoid_: Sales Status, outcome

**Complete Stage**:
The designated Complete stage within the designated Nutshell pipeline. A lead in this stage is not necessarily Won, and another pipeline's stage with the same name is not equivalent.
_Avoid_: Won, closed sale, Reviewed Lead

**Sales Status**:
The Nutshell Lead's open, pending, won, lost, or cancelled status. Won alone does not establish that the lead is in the Complete Stage.
_Avoid_: Pipeline Stage, notification state

**Outcome Observation**:
A retained view of a Tracked Lead's stage and sales status when they were checked. It describes what was observed, not a guarantee that every intervening change was captured.
_Avoid_: Exact CRM event, exhaustive history

**Baseline Observation**:
The first retained Outcome Observation for a lead, even if it is already Won or Complete. It does not establish a newly observed conversion.
_Avoid_: Win event, stage transition

**Observation Time**:
The time Billboard Source AI detected an outcome or retained source evidence. It is distinct from when the underlying sale, conversation, or message occurred.
_Avoid_: Close time, sent time, event time

### Notifications

**Lead Notification**:
A persistent notice to the assigned Sales Rep about a Nutshell Web Lead. It remains active until that representative explicitly clears it, including across sign-outs.
_Avoid_: Desktop banner

**Notification Acknowledgment**:
The representative's explicit Seen/Clear action on a Lead Notification. It does not establish customer contact or change the Nutshell lead's status.
_Avoid_: Contacted, resolved lead

**Notification Urgency**:
The age category of an active Lead Notification measured from the Nutshell Web Lead's creation, including evenings and weekends: green below one hour, yellow from one through four hours, and red above four hours.
_Avoid_: Contact SLA, response time

### Retained sales evidence

**Lead Evidence Record**:
The local identity under which original notes, emails, and documents for one Nutshell Lead are retained. Its existence does not establish an observed sales outcome or complete capture of the lead's communications.
_Avoid_: Call-intake Lead, Outcome Observation

**Capture Run**:
One attempt to retain a defined selection of a lead's source material, with its results and gaps. A completed run covers that selection, not necessarily every communication on the lead.
_Avoid_: Complete lead history, completed sale

**Source Version**:
A retained observation of a particular note, email, or attachment's content and provenance. A later edit does not replace the earlier retained version.
_Avoid_: Latest truth, new message

**Lead Document**:
The retained original file content belonging to one Lead Evidence Record. Identical content attached to two emails on that lead can be one document with separate attachment occurrences.
_Avoid_: Attachment occurrence, email

**Attachment Occurrence**:
A particular file's association with a source email on a lead, whose observed versions preserve its provenance and capture result. An occurrence can be known even when its original content could not be retained.
_Avoid_: Lead Document, successful download

**Capture Gap**:
Known missing, inaccessible, uncertain, or unsupported source material within a Capture Run. A gap is not evidence that the communication never existed or that the lead was Lost.
_Avoid_: No communication, negative outcome
