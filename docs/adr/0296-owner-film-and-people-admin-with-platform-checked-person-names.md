# ADR 0296: Admin splits into Films and People, and the platform checks Russian Person names so that only doubts reach the owner

**Status:** Accepted  
**Original decision date:** 2026-12-24 (Product Owner). Selected option: accepted with the built-in Workers AI check, a pilot without writes first, «Это не тот фильм» designed separately, a Person card without key reject, record split and name variant, and name doubts shown only for important People  
**Recorded at:** 2026-12-24  
**Approval source:** [Product Owner decisions, recorded by the Controller](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8046900185) and [the later decision «only important people»](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8047663275), both 2026-12-24  
**Related work:** [AIR-1109](https://trello.com/c/Y5F3oQO2)  
**Supersedes:** None  
**Amends:** [ADR 0270](0270-canonical-person-search-detail-and-owner-editor-in-admin.md) decision 6 for the Admin page only (decisions 6 and 7 below), and [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) choice P1 and its queues for the Films and People screens (decision 1 below)  
**Superseded by:** None; decisions 6 and 7 are amended in part by amendment 2 of 2026-12-25 below, decision 2 by amendment 3 of 2026-12-27, and decision 5 by amendment 4 of 2026-12-30; the name-check decisions are withdrawn by amendment 5 of 2026-12-30; amendment 8 of 2026-12-31 adds editing and removing the owner's own text

## Context

The `/admin` «Каталог» page mixes Films and People in one set of quality queues and shows reason codes, ids, a programme/catalogue switch and queues without numbers. The owner finds it not usable by a person and accepted a mockup with two menu sections, «Фильмы» and «Люди», in plain Russian. Problem lists cover the published programme; search covers the whole catalogue. The owner edits the Russian title or name and merges duplicate People. Film linking to TMDB and Letterboxd is the platform's job and is never queued for the owner.

One read of the programme population on 2026-12-24 counted 398 Films (2 without a Russian title) and 3,310 People: 71 without a Russian name and 1,900 with a provisional (automatic) one. The owner asked for all names to be checked, with AI doing the checking and only doubts reaching the owner. In the same read some People carry a Cyrillic string as their original name, so the check cannot rely on that field alone.

Existing parts: the film title review route; the canonical Person owner editor with no-write preview, confirmed write, merge and exact undo (ADR 0270); a Workers AI binding already used to transliterate missing names (`src/person-enrichment-ai.js`, ADR 0236 section 7); the Person enrichment executor (ADR 0290); the Person term index (`person_search_term`, ADR 0270).

## Who decided what

**Owner decisions** (the two Approval source records): the Admin split shown in the accepted mockup; the check by built-in Workers AI in which doubts reach the owner; a pilot without writes first; «Это не тот фильм» designed separately; the Person card without key reject, record split and name variant; name doubts shown only for directors and lead actors of the programme, with other names left as they are.

**Engineering choices, not owner decisions:** the definition of "lead actor"; who is sent to the models; the model ids and their settings, the input rule, the voice order, the self-confirmation and equality rules, batching, retries and limits (decision 2). Decisions 4 to 6 are design behind the accepted mockup; the owner was not asked about each of them. The first owner record says "the rule is decision 2": it was written before the pilot, and decision 2 has been revised since by engineering ([note](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8047403156)). Its summary "a disagreement goes to the owner" is not literal: see "When a name is confirmed" below.

## Decision

1. **Two sections.** «Фильмы» and «Люди» replace «Каталог». Each has its own search over the whole catalogue and problem lists over the programme only. Films: one list, "no Russian title". People: "doubtful names", "no Russian name", "possible duplicates" and the progress "checked N of M". The draft-localization queues, the prediction queues, the population switch, reason codes and ids leave these screens. The read APIs and their queue codes are unchanged.
   - **Amendment of ADR 0273.** Its choice P1 (programme by default with an explicit "all catalogue" filter, with uncounted all-catalogue queues that open) no longer applies to these two screens: they have no filter and no all-catalogue queue, and they show none of the identity, metadata, external-id or prediction queues. Those queues and the all-catalogue population remain only in the read API; no Admin screen for them is planned here. Data Health is not changed. The owner was not asked about replacing P1 as such; they accepted a mockup without the switch.
   - **Important People** (the owner's limit on name doubts). Every director of a programme Film, and its lead actors. *Engineering:* a lead actor is one of the first three distinct actors billed on at least one programme Film, in the order the programme People cut already uses. "Doubtful names" and "checked N of M" count only these People. "No Russian name" and "possible duplicates" stay over all programme People: the owner's limit was about doubts.
2. **The name check runs in the Worker on Workers AI.** *Everything in this decision is an engineering choice*, revised after the pilot of 2026-12-24 (see Evidence).
   - **Who is checked.** Only important People (decision 1) without an owner name. Others are not sent to a model: their verdict would be shown nowhere and would change nothing. This narrows the earlier request to check all names to the names whose doubts the owner will see.
   - **Where and switches.** A bounded step of the Person lane, run by whichever owner does Person work: the Film drain by default, or the Person enrichment executor when the owner selector row says `executor` (ADR 0290 amendment; off by default). It runs only while Catalog Enrichment is not paused, the `person` scope is activated and enabled, and its own switch, off by default, is on.
   - **Input.** A `name` alias of a member record that is not Cyrillic. An alias of type `aka` is used only when it is Latin and no other type gives an input. A Person without such an input is not sent and is a doubt without a proposal. The model never sees the current Russian name, so the answer is independent. Film credits are not added to the prompt.
   - **First voice:** `@cf/deepseek-ai/deepseek-v4.1-flash-1214` with `reasoning_effort: "none"`, as in the pilot (its default is `high`). **Second voice:** `@cf/google/gemma-4-26b-a4b-it` with `chat_template_kwargs.enable_thinking: false`, asked only when the first did not confirm.
   - **When a name is confirmed.** One blind model whose usable answer equals the current name confirms it. So a first voice that agrees confirms alone, and if the two voices differ but the second equals the current name, the name is confirmed and the owner sees nothing. Only when no asked voice equals the current name is it a doubt, carrying the first voice's proposal, else the second's, else none.
   - **No self-confirmation.** A model never confirms a current name that it wrote itself. For a name written by gemma, `@cf/qwen/qwen3.8-27b` takes its place, and only when the first voice gave no usable answer: a usable different answer of the first voice stays a doubt.
   - **Equality** ignores letter case, `ё`/`е`, hyphens and spaces, periods, commas and apostrophes, and reads «младший» as «мл.» and «старший» as «ст.». Spelling variants of a transliteration are not equal.
   - **Usable answer:** an entry accepted by the existing `validateBatch` rules (the requested id in its position, a Cyrillic name of the accepted shape, confidence `high`). A readable null, low-confidence or invalid entry is that voice's answer, "not usable", and is not asked again.
   - **Failures are not verdicts.** A thrown call (transport, quota, rate limit, a retired or missing model) writes no verdict, counts no attempt and is retried with backoff, so a retired model turns nobody into a doubt. A broken or incomplete response writes no verdict either and is bounded as in the AIR-1003 caps of ADR 0236: 5 readable responses that leave the Person out, or 20 broken responses to a request for that Person alone; after that this voice has no usable answer.
   - **Rate and batches.** At most 20 requests a minute per model (the published default for the first voice under standard Workers AI billing), 20 names a request as in the pilot.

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
- **Treat provisional names from external sources as checked.** Cheapest; rejected by the owner, who asked for all names to be checked. The later decision limits which doubts are shown, not the need to check those names.
- **Check every programme Person although only important ones are shown.** About 3,300 names instead of about 1,260, with verdicts nobody sees. Not chosen.
- **Store duplicate candidates in a table.** Not needed while the term index can answer on read.

## Consequences

- The owner works queues instead of about 1,900 rows.
- A wrong name that both the source and the model spell the same way is confirmed without the owner.
- Important People are 1,263 of about 3,300 (428 directors plus lead actors; production read of 2026-12-24). The doubt queue is estimated at about 330 (roughly 200 to 450): 20 doubts among the 76 important People of the pilot sample. It is still a queue worked over time, not a short list. With the first one or first five billed actors the People counted would be 714 or 1,819.
- A wrong name of an actor outside the first three billed is neither checked nor shown.
- A full pass is estimated at about 0.06 USD (from the neurons of the pilot, scaled to important People). Later passes cover only newly important People and changed names.
- The first voice is a dated model that the pricing table of the enrichment code does not list yet; the implementation adds it.
- A pilot on a sample precedes activation ([AIR-1114](https://trello.com/c/gBddxP0s)). The owner allowed it on about 200 names: paid model calls, no write to the database or the site.

## Not decided

How the platform corrects a wrong trusted TMDB or Letterboxd link of a Film behind the button «Это не тот фильм». No correction path exists today; it needs its own record ([AIR-1121](https://trello.com/c/oZ7UmqGx)), and until then the screens show no such button. Editing the title of a Film outside the programme ([AIR-1122](https://trello.com/c/fWp7CVyr)) may need an amendment if it requires a new writer.

## Recovery and migration boundary

The screens are reversible by reverting code. The migration adds tables only; its apply needs its own owner approval. Activating the check is a separate owner-approved operation; switching it off stops model calls and leaves names unchanged. Owner names and merges stay after a code rollback; a merge is undone with the existing exact undo. This record authorizes no production operation.

## Evidence

- **Original decision:** Accepted 2026-12-24 ([decision record](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8046900185), [later decision](https://github.com/vladimino/iptv-watchlist/pull/2199#issuecomment-8047663275)); the accepted mockup is referenced by [AIR-1109](https://trello.com/c/Y5F3oQO2).
- **Implementation:** not started.
- **Dated verification:** the counts in Context come from one read-only Admin overview read on 2026-12-24; the important-People counts from a read-only D1 query of the published programme the same day; no evidence file.
- **Pilot, 2026-12-24:** 200 programme People, read-only D1 reads and Workers AI calls, aggregates only. First rule: 59 doubts; of 11 current names judged wrong or missing and 7 judged questionable, 5 were confirmed. Decision 2 as revised: 58 doubts (29%), all 18 among them, none confirmed. The judgement was made without reference sources by the agent that ran the pilot, and the rule was chosen among variants on the same sample, so the figures are optimistic for new names.
- **Uncertainty:** errors among confirmed names that the judgement missed, behaviour on names outside the pilot sample, the lifetime of the dated first-voice model, the read cost of the duplicate query.

## Follow-ups

[AIR-1110](https://trello.com/c/x4cadnWG), [AIR-1111](https://trello.com/c/eAX6vL4V), [AIR-1112](https://trello.com/c/KZKCFOwU), [AIR-1113](https://trello.com/c/FGdRwo3Z), [AIR-1115](https://trello.com/c/JDcZ18mO) to [AIR-1120](https://trello.com/c/G38tr07w).

## Amendment 2026-12-25: the Films list covers the whole catalogue

**Accepted** 2026-12-25 by the Product Owner for [AIR-1144](https://trello.com/c/1zJsdcHj) (option: the whole catalogue), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2252#issuecomment-8062625215). Where the text above differs, this section applies.

- **Owner decision.** The one list of «Фильмы», "no Russian title", covers the whole catalogue, not only the programme. This replaces "problem lists over the programme only" of the context and decision 1 **for Films only**. The People lists stay over the programme (the list without a Russian name is narrowed differently by [ADR 0273 amendment 9](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-25-9-no-admin-read-of-the-programme-document)).
- **Engineering choices.** Order: Films in the published programme, then watched or watchlisted, then the rest, newest in the catalogue first. The list is read in pages of 25 candidates. No migration and no write ([route contract](../reference/api/admin.md#all-catalogue-queues)).
- **Dated verification.** A read-only production query on 2026-12-25 found 1,360 such Films of 16,190; 2 of them are in the programme.
- **Exception to the ADR 0273 section 7 row limit (owner decision).** **Accepted** 2026-12-25 by the Product Owner, [approval source](https://github.com/vladimino/iptv-watchlist/pull/2252#issuecomment-8063598796). The untitled Films list of «Фильмы» (`films?population=all&queue=localization-missing`) may exceed the limit of 20,000 rows read for a queue or list page of [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md) section 7. A read-only production read on 2026-12-25 gives 33,322 rows for the candidate statement. The order needs every candidate, and finding them probes every Film, so no way under 20,000 was found without a new index or a stored list. The same decision covers the possible-duplicate People list, which this amendment does not change.

## Amendment 2026-12-25 (2): a name or title is added, never overwritten in place

**Accepted** 2026-12-25 by the Product Owner (option: a read-only current value and an empty add field, the same on both cards), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2284#issuecomment-8067907061). Where the text above differs, this section applies.

- **Owner decision.** The prefilled field with «Сохранить» read as renaming, and the owner did not dare to use it. The Person card («Имя по-русски») and the Film card («Название по-русски») show the current value read-only; under it one empty field with «Добавить». Adding does not change what the site shows: it records a variant that search finds. The other variants are listed read-only with «Сделать главным», which switches the main one and keeps the previous one in the list. An imported value that arrives after the owner's main one does not replace it.
- **Changes to decisions 6 and 7.** One press still runs preview and confirm, now for «Добавить» and «Сделать главным». The Person card offers adding a name variant again; it still offers no key rejection or record detach. The second Film field «Другой вариант названия» is merged into the single «Добавить».
- **Engineering choices.** A Person or Film with no Russian value takes the added one as main, since there is nothing to keep. A name replaced by `prefer` is kept as an owner alias of source `previous`. The Film card lists the stored titles of the automatic sources. No migration and no new command.

## Amendment 2026-12-27 (3): a name DeepSeek wrote is checked by gemma, then qwen

**Accepted** 2026-12-27 by the Product Owner (option: «Да, поправить», amend this record so that for a name written by DeepSeek the check starts with gemma and the second voice is qwen), approval source: https://github.com/vladimino/iptv-watchlist/pull/2428#issuecomment-8117884852. Where the text above differs, this section applies.

**Problem.** Since the [ADR 0236 amendment of 2026-12-25](0236-canonical-person-lifecycle-and-person-enrichment.md#amendment-accepted-2026-12-25-a-stronger-model-after-one-refusal) DeepSeek, the first voice of the check, also writes names. Asking it first about its own name spends a call that can never confirm (no self-confirmation).

- **Owner decision.** For a current name written by DeepSeek the check starts with gemma and the second voice is qwen.
- **Engineering choices.** The writer is the `model` of the stored provenance of the displayed AI name, the dated id of decision 2. The other rules of decision 2 apply to this pair as to the ordinary one: an answer of gemma equal to the current name confirms alone; otherwise qwen is asked, also when gemma gave a usable different answer, and may confirm; a doubt carries gemma's proposal, else qwen's, else none. Names of every other writer, gemma included, keep their voices. An unfinished row records its opening voice and starts again if the writer of the unchanged name now calls for another one. No migration.
- **Not measured.** The pilot did not measure the order gemma then qwen on names DeepSeek wrote. The pair is the one of the rejected first rule, used here only where gemma did not write the name.

## Amendment 4 (Accepted, AIR-1310): one full name and one shared Film merge without the owner

**Accepted** 2026-12-30 by the Product Owner (option: «Принимаю»: one name and one shared Film merge by themselves, whatever the role; three cases stay with the owner: only a stored alias matched, the two original names differ, or more than 50 People hold the name), [approval source](https://github.com/vladimino/iptv-watchlist/pull/2620#issuecomment-8235498019). The acceptance does not authorize setting `PERSON_AUTO_MERGE`. Where the text above differs, this section applies.

**Problem.** «Возможные дубли» compared only directors and the first ten actors of each programme Film, so two records of one human billed lower were never paired, and every obvious duplicate waited for the owner. Direction from the card ([AIR-1310](https://trello.com/c/fHDlfFWf)): records with one name in one Film are merged without the owner's participation; the role is not a criterion; only less obvious cases stay manual.

- **Identity basis.** Two People with the same full normalized name (the Person term index; no fuzzy or cross-script matching) who are credited in one Film, in any role, are one human. The name sources that count are each side's current preferred name and original-alphabet name only; a stored alias, an unaccepted name fact and an owner-replaced name never merge, they only offer the pair to the owner. Nor do a name of more than 50 People, or a pair whose two original names differ (for example one machine-written Russian name over different originals): those are the owner's too. This widens the co-credit basis of [ADR 0236](0236-canonical-person-lifecycle-and-person-enrichment.md) decision 3 (same role, one Letterboxd and one TMDB record, unique partner) and is a named exception to «a name alone is never identity»: the shared Film is the second proof. It changes decision 5 above («nothing is merged automatically»).
- **Never merged this way.** Two values of one native or trusted bridge key (ADR 0242); a pair the owner declared different; a record that was ever split (undo or detach); a rejected key; a bridge key held by a third Person; People of a group who share no name; groups above the writer's cap. The group is followed over namesakes to a fixed point before it is judged. These stay in the manual queue.
- **Contract.** The existing merge writer proves the group itself and asserts the facts inside its batch; the ledger basis is `co_credit`, so no migration. Merges are reversible by the existing undo, and an undone one is not repeated.
- **Candidates.** The namesakes of every Person credited on a programme Film (any role and billing place) are searched across the whole catalogue.
- **Process and cost.** A resumable step of the hourly tick, after its other work, bounded by the platform's invocation limits and not by caps of its own, held by the pause of `people`, inert unless `PERSON_AUTO_MERGE=on` ([contract](../reference/api/admin.md#obvious-duplicates-merge-by-themselves)). The first run over the accumulated pairs waits until the owner has seen their count and examples.
- **Accepted risk.** Two different people of one name in one Film, in different sources or without a source key, are merged wrongly; the card's «Отменить» restores both. The row limit exception of [ADR 0273](0273-admin-reads-owning-d1-facts-live-and-by-bounded-reads.md#amendment-2026-12-25-8-the-duplicate-candidates-may-exceed-the-row-limit) covers the candidate read; its larger cost is not measured on production.
- **Rejected.** A new ledger basis (needs a migration for no behaviour); recording an owner `same` decision for each pair (it would attribute to the owner a decision they did not make); role-bound matching (the owner's direction).

**Correction (2026-12-30, AIR-1310).** «The two original names differ» compares TMDB's own `original_name` of a side's records where one is stored and is not Cyrillic, and otherwise the derived original of the search index without its Cyrillic values. The derived original prefers a Cyrillic credit name, so comparing it with a Latin one refused one human who holds both spellings, and it hid two People whose TMDB originals differ. Originals in different non-Cyrillic scripts are still different names and stay with the owner. This is a fix of the implementation of the accepted rule, not a new decision.

## Amendment 5 (Accepted, AIR-1312): the name check is withdrawn

**Accepted** 2026-12-30 by the Product Owner, [approval source](https://github.com/vladimino/iptv-watchlist/pull/2631#issuecomment-8237110534). The owner was asked whether to cancel «Сомнительные имена», move AIR-1118/1120 to rejected and remove the AIR-1117 code in a separate small task, and answered: «да, отменяем, переноси обе в «Отклонено» и создавай очистку. это был бы расход ИИ ресурсов без должной ценности». Where the text above differs, this section applies.

- **Owner decision.** The «Сомнительные имена» feature is cancelled and its code is removed ([AIR-1312](https://trello.com/c/fCsA6RH1)).
- **Withdrawn.** In decision 1: the "doubtful names" list, the progress "checked N of M" and the important-People limit that served them. Decision 2 (the check) and amendment 3 (its voices for names DeepSeek wrote). Decision 3 (verdicts) and, in decision 4, the verdict rows.
- **Unchanged.** The two sections, «no Russian name», duplicate candidates and the «different people» pairs of decision 4, decisions 5 to 8 as amended, and all other name enrichment.
- **Consequences (engineering).** The Person lane step, the `PERSON_NAME_CHECK` flag, its Workers AI calls, tests and docs are removed. The table `person_name_check` of migration 0108 stays, unused: no migration and no drop. The pilot [evidence](../evidence/film-person/air-1114-person-name-check-pilot-2026-12-24.md) is history.

## Amendment 6 (Accepted, AIR-1311): a contained name on one Film and role, and a Person with no Film, merge without the owner

**Accepted** 2026-12-31 by the Product Owner, who answered «да» to two rules proposed in one question ([approval source](https://github.com/vladimino/iptv-watchlist/pull/2653#issuecomment-8253131298)). The acceptance covers those two rules only; everything under «Engineering choices» is not the owner's. Where the text above differs, this section applies. It also amends [ADR 0276](0276-same-film-original-name-links-letterboxd-and-tmdb-person.md) (the name link, rule 1).

**Problem.** After the English-name run, real duplicates stayed with the owner: «Maggie Cheung» and «Maggie Cheung Man-Yuk», «Vicky Zhao Wei» and «Zhao Wei», «Leslie Cheung» and «Leslie Cheung Kwok-wing», whose names are not equal, and a second «Pablo Schreiber» record with no Film, which the shared-Film proof of amendment 4 cannot reach.

**Owner's decision.**

1. The same Film and role, one name wholly inside the other («Zhao Wei» in «Vicky Zhao Wei»), and no other candidate: merge.
2. The full name is equal and one record has no Film: it merges into the record that has Films, if there is exactly one such.

**Engineering choices.**

- «Inside» is by whole words, as spaces separate them: a hyphenated part is no word of its own («Min-ho» does not match «Lee Min-ho»). The shorter name has at least two words and all are words of the longer one.
- A name longer only by «Jr», «Sr», «II», «III» or «IV» is refused.
- Rule 1 lives only in the name link (ADR 0276: the Film drain's credits step and the backlog run), which compares the Letterboxd credit of one Film with the TMDB credits of that Film, one Film at a time. It compares the Letterboxd name with the TMDB `original_name`, and with the `en-US` name where the link already reads it, for a Letterboxd name that no TMDB name equals. The hourly merge does not apply rule 1: finding such pairs there needs the casts of every Film of the programme People, too much for D1 and for the Worker's memory. It applies only while `PERSON_AUTO_MERGE=on`, so one switch stops both rules. Where the TMDB Person does not exist yet, the link claims the id as it does for an equal name.
- «No other candidate» is judged in both directions over the two credit lists of that Film and role.
- Not reached by rule 1: a pair with no Letterboxd credit beside the TMDB credit of one Film, and names that are contained only in their Russian spellings.
- Rule 2 lives in the hourly merge. It waits while the record with Films is still to be joined with another record that has Films. «No Film» means no stored Film credit.
- Every earlier refusal stays: declared different, a split or undone merge, different values of one key, a rejected key, a key held elsewhere, more than 50 holders of a name, the writer's cap. For rule 2 the writer proves the group again and asserts the absence of Films and the single holder with Films in its batch. The ledger bases stay as they are: no migration.
- Both rules reach the stored data once after deploy: the states of the hourly merge and of the name link backlog carry a rule version, and a state of an older version is judged again.
- «Возможные дубли» shows rule 2 pairs under those that merge by themselves.

**Accepted risk.** Two different people of one Film and role whose names are contained, each known to only one source, are merged wrongly, and so is a record with no Film of a different person who shares the name. «Отменить» restores both, and an undone merge is never made again. The cost of rule 2's added read is not measured on production.

## Amendment 7 (Accepted, AIR-1311): an equal Russian name on one Film and role merges, however the Latin names differ

**Accepted** 2026-12-31 by the Product Owner, who answered «да» to one rule ([approval source](https://github.com/vladimino/iptv-watchlist/pull/2659#issuecomment-8255470147)). The acceptance covers that rule only; everything under «Engineering choices» is not the owner's. Where the text above differs, this section applies.

**Problem.** Pairs such as «Shido Nakamura» with a TMDB record, both shown as «Сидо Накамура» on one Film and role, stayed with the owner: their original or Latin names differ.

**Owner's decision.** The same Film and role, the Russian name matches (е, э and ё count as one letter), a TMDB id on at most one of the records, no other namesake on the Film: merge, however the Latin spellings differ. It overrides the refusal for differing originals (amendment 4) for such pairs.

**Engineering choices.**

- The Russian name of a side is the one the owner sees: the preferred name of the term index (whichever table holds it, a machine-written one included), else the original-alphabet one. A TMDB record also counts by TMDB's own Cyrillic spellings stored as its names. The shared spelling must be the shown name of at least one side. Other stored aliases never count.
- A third holder of the spelling on any Film the two share, in any role and by any stored name, leaves the pair to the owner. So does a second candidate of either side on any Film, and a name of more than 50 People.
- Engineering (after the first production tick under rule 3 failed): a failed claim or Russian-name read leaves the older rules running and does not mark the programme run done, so the next run judges again.
- Engineering (this replaces «a step of the hourly tick» of amendment 4): the merge runs in the `11-59/15` firing at :26, :41 and :56, under a lease, and not beside a name link backlog page of the same firing. At the end of the hourly tick D1 was overloaded and the step had one chance an hour.
- Every other refusal stays: declared different, a split or undone merge, different values of one key, a rejected key, a key held elsewhere. The merge writer proves the rule again and asserts it in its batch. Basis `co_credit`, no migration, reversible.
- The search starts from People of programme Films who hold no TMDB id. The index is asked for every е/э spelling of their names; a name with more than 12 such letters is looked up only as written and with «е», so it can only be missed.
- **One TMDB id on two People** is a fix of the card's rule «identifiers matched: the pair merges by itself», not a new decision. The name link claims an id on a Letterboxd record; a credit write may later admit the TMDB record as a Person of its own, and a claimed Person is not linked again. The hourly merge now joins People who hold one trusted `tmdb_person` id, whatever their names, with basis `external_bridge` and the same refusals. It does so for programme People on each run, and once per rule version for every claim of the catalogue.

**Accepted risk.** Two different people of one Film and role with one Russian spelling, each known to only one source, are merged wrongly. «Отменить» restores both, and an undone merge is never made again.


## Amendment 2026-12-31 (8, Accepted, AIR-1320): the owner edits or removes their own text

**Accepted** 2026-12-31 by the Product Owner, [approval source](https://github.com/vladimino/iptv-watchlist/pull/2677#issuecomment-8264699794).

Amendment 2 keeps the previous name when the main one is switched. It does not apply to editing a name or title the owner wrote: the old text is not kept. Such text can also be removed; a name or title of a source cannot.
