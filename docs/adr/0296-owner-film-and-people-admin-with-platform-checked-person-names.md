# ADR 0296: Admin splits into Films and People, and the platform checks Russian Person names so that only doubts reach the owner

**Status:** Accepted  
**Original decision date:** 2026-12-24 (Product Owner). Selected option: accepted with the built-in Workers AI check, a pilot without writes first, «Это не тот фильм» designed separately, and a Person card without key reject, record split and name variant  
**Recorded at:** 2026-12-24  
**Approval source:** [Product Owner decisions, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8046900185), 2026-12-24  
**Related work:** [AIR-1109](https://trello.com/c/Y5F3oQO2)  
**Supersedes:** None. It amends [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 6 for the Admin page only: the confirmation of the name command (decision 6 below) and the actions the Person card offers (decision 7 below).  
**Superseded by:** None

## Context

The `/admin` «Каталог» page mixes Films and People in one set of quality queues and shows reason codes, ids, a programme/catalogue switch and queues without numbers. The owner finds it not usable by a person and accepted a mockup with two menu sections, «Фильмы» and «Люди», in plain Russian. Problem lists cover the published programme; search covers the whole catalogue. The owner edits the Russian title or name and merges duplicate People. Film linking to TMDB and Letterboxd is the platform's job and is never queued for the owner.

One read of the programme population on 2026-12-24 counted 398 Films (2 without a Russian title) and 3,310 People: 71 without a Russian name and 1,900 with a provisional (automatic) one. The owner asked for all names to be checked, with AI doing the checking and only doubts reaching the owner. In the same read some People carry a Cyrillic string as their original name, so the check cannot rely on that field alone.

Existing parts: the film title review route; the canonical Person owner editor with no-write preview, confirmed write, merge and exact undo (ADR 0270); a Workers AI binding already used to transliterate missing names (`src/person-enrichment-ai.js`, ADR 0236 section 7); the Person enrichment executor (ADR 0290); the Person term index (`person_search_term`, ADR 0270).

## Decision

1. **Two sections.** «Фильмы» and «Люди» replace «Каталог». Each has its own search over the whole catalogue and problem lists over the programme only. Films: one list, "no Russian title". People: "doubtful names", "no Russian name", "possible duplicates" and the progress "checked N of M". The draft-localization queues, the prediction queues, the population switch, reason codes and ids leave these screens. The read APIs and their queue codes are unchanged.
2. **The name check runs in the Worker on Workers AI**, as a bounded step of the existing Person enrichment executor. Revised after the pilot of 2026-12-24 (see Evidence):
   - **Input.** A `name` alias of a member record that is not Cyrillic. An alias of type `aka` is used only when it is Latin and no other type gives an input. A Person without such an input is not sent and is a doubt without a proposal. The model never sees the current Russian name, so the answer is independent. Film credits are not added to the prompt.
   - **First voice:** `@cf/deepseek-ai/deepseek-v4.1-flash-1214`. A usable answer equal to the current name is agreed.
   - **Second voice:** otherwise `@cf/google/gemma-4-26b-a4b-it` is asked; an answer equal to the current name is agreed.
   - **No self-confirmation.** A model never confirms a current name that it wrote itself. For a name written by gemma, `@cf/qwen/qwen3.8-27b` takes its place, and only when the first voice gave no usable answer: a usable different answer of the first voice stays a doubt.
   - **Equality** ignores letter case, `ё`/`е`, hyphens and spaces, periods, commas and apostrophes, and reads «младший» as «мл.» and «старший» as «ст.». Spelling variants of a transliteration are not equal.
   - Anything else is a doubt carrying the first voice's proposal, else the second's, or none when there is no usable answer. A Person with an owner name is already checked and is not sent.

   A replacement of a model is measured on the pilot sample before it is used.
3. **A verdict is not a name.** The check never changes the displayed name and never gains owner or reviewed authority. «Принять» and «Своё» write an owner name through the existing owner editor; «Оставить» writes the current name as an owner decision, which also protects it from later automatic changes.
4. **Storage is the minimum that cannot be computed.** One verdict row per checked Person (the checked name, the input name, verdict, proposal, model, prompt version, time, attempts) and one row per pair the owner declared different. Which People still need a check, which doubts are still open and the progress are computed on read: a verdict for a name that is no longer current does not count. Both tables need one numbered D1 migration; this record assigns no number.
5. **Duplicate candidates are computed, not stored.** Two programme People sharing a full normalized name in the term index are a candidate, except a pair whose records carry different values of the same native key (ADR 0242: the merge writer refuses it). A shared name is never identity proof and nothing merges automatically. Merge and undo use the existing commands. "Different people" is a queue preference stored by decision 4; it is not identity evidence and adds no `different` verdict to ADR 0242.
6. **One press saves a name.** The page runs the existing preview and then the confirm with that digest, without a separate confirmation screen, for the name command. Merge keeps the preview and the explicit confirmation.
7. **The Person card offers only the name, duplicate merge and merge undo.** It no longer offers key rejection, record detach or adding a name variant. The server commands of ADR 0270 and owner decisions already stored are unchanged.
8. **«Это не тот фильм» is designed separately.** The button appears only once it does something ([AIR-1121](https://trello.com/c/oZ7UmqGx)).

## Alternatives considered

- **Claude Scheduled Task, as used by the prediction runner.** It needs new write tools outside the Runner-only `/mcp` publication (ADR 0293) or on `/mcp/site`, an owner-authorized Task and its lease and recovery handling, and it progresses only when the Task runs. Not chosen.
- **Claude API called from the Worker.** Likely better judgement on rare names, at the price of a new secret, a new external dependency and a higher cost per name. It stays the fallback if the pilot shows Workers AI is not good enough.
- **Show the model the current name and ask whether it is right.** One call instead of up to two, but the model tends to agree with what it is shown. Not chosen.
- **Give the model the films of the Person.** Measured on the pilot sample: the change in doubts was within a few names of 200 for every model. Not chosen.
- **gemma first, qwen for disagreements** (the rule first accepted here). It confirmed names gemma had written itself and left a wrong name among the confirmed. Replaced by decision 2.
- **Any one of three models may confirm.** Fewer doubts, but a wrong name was confirmed in the pilot. Not chosen.
- **Treat provisional names from external sources as checked.** Cheapest; rejected by the owner, who asked for all names to be checked.
- **Store duplicate candidates in a table.** Not needed while the term index can answer on read.

## Consequences

- The owner works two short lists instead of about 1,900 rows. The size of the doubt list is unknown until a pilot measures it.
- A wrong name that both the source and the model spell the same way is confirmed without the owner.
- The pilot extrapolates to about 950 doubts for the whole programme (roughly 750 to 1,150), which is more than a short list; the screen must be usable as a queue worked over time.
- A full pass is estimated below 1 USD (about 0.15 USD from the neurons of the pilot). Later passes cover only new People and changed names.
- The first voice is a dated model that the pricing table of the enrichment code does not list yet; the implementation adds it.
- A pilot on a sample precedes activation ([AIR-1114](https://trello.com/c/gBddxP0s)). The owner allowed it on about 200 names: paid model calls, no write to the database or the site.

## Not decided

How the platform corrects a wrong trusted TMDB or Letterboxd link of a Film behind the button «Это не тот фильм». No correction path exists today; it needs its own record ([AIR-1121](https://trello.com/c/oZ7UmqGx)), and until then the screens show no such button. Editing the title of a Film outside the programme ([AIR-1122](https://trello.com/c/fWp7CVyr)) may need an amendment if it requires a new writer.

## Recovery and migration boundary

The screens are reversible by reverting code. The migration adds tables only; its apply needs its own owner approval. Activating the check is a separate owner-approved operation; switching it off stops model calls and leaves names unchanged. Owner names and merges stay after a code rollback; a merge is undone with the existing exact undo. This record authorizes no production operation.

## Evidence

- **Original decision:** Accepted 2026-12-24 ([decision record](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8046900185)); the accepted mockup is referenced by [AIR-1109](https://trello.com/c/Y5F3oQO2).
- **Implementation:** not started.
- **Dated verification:** the counts in Context come from one read-only Admin overview read on 2026-12-24; no evidence file.
- **Pilot, 2026-12-24:** 200 programme People, read-only D1 reads and Workers AI calls, aggregates only. First rule: 59 doubts; of 11 current names judged wrong or missing and 7 judged questionable, 5 were confirmed. Decision 2 as revised: 58 doubts (29%), all 18 among them, none confirmed. The judgement was made without reference sources by the agent that ran the pilot, and the rule was chosen among variants on the same sample, so the figures are optimistic for new names.
- **Uncertainty:** errors among confirmed names that the judgement missed, behaviour on names outside the pilot sample, the lifetime of the dated first-voice model, the read cost of the duplicate query.

## Follow-ups

[AIR-1110](https://trello.com/c/x4cadnWG), [AIR-1111](https://trello.com/c/eAX6vL4V), [AIR-1112](https://trello.com/c/KZKCFOwU), [AIR-1113](https://trello.com/c/FGdRwo3Z), [AIR-1115](https://trello.com/c/JDcZ18mO) to [AIR-1120](https://trello.com/c/G38tr07w).
